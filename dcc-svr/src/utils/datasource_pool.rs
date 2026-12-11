//! # 数据源连接池
//!
//! 检查中心要连的是**业务库**，不是自己的元数据库，所以不能复用
//! `robotech::db::get_db_conn()`。这里按数据源缓存连接池：PostgreSQL/SQLite
//! 走 `sqlx::Any`，MySQL/MariaDB（含 Doris 的 MySQL 协议）走 `MySqlPool`。
//!
//! MySQL 单独建池不是因为查询方言不同，而是因为 `sqlx-mysql` 建连时默认会发
//! `SET sql_mode=(SELECT CONCAT(@@sql_mode, ...))`，Doris/StarRocks 只接受常量
//! SET 表达式，会直接报 `Set statement doesn't support non-constant expr`。用
//! `MySqlConnectOptions` 关掉这几项后，建连请求里不再带任何 `SET`，两种库都能连。
//!
//! 连接串是密文（见 [`crate::utils::secret_utils`]），解密只发生在建池时；池按
//! `updated_ms` 判断配置是否变化，变了就重建，删掉的连接池由 `HashMap` 覆盖后
//! 自然回收（`Pool` 的 Drop 会关闭空闲连接）。

use crate::dic::DatasourceKind;
use crate::mo::dcc_datasource::Model as DatasourceModel;
use crate::utils::secret_utils::decrypt;
use serde_json::{Number, Value};
use sqlx::any::{AnyPoolOptions, AnyRow};
use sqlx::mysql::{MySqlConnectOptions, MySqlPoolOptions, MySqlRow};
use sqlx::{Acquire, Any, Column, Executor, MySql, Pool, Row};
use std::collections::HashMap;
use std::str::FromStr;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::RwLock;

/// # 跨驱动统一的结果行
///
/// `AnyRow` 与 `MySqlRow` 类型不同，但检查/试跑/判据求值只关心「列名 + 标量
/// 值」。建池层就把两种行归一成这个结构，上层不再区分驱动。
#[derive(Clone, Debug)]
pub struct DsRow {
    /// 列名，顺序与查询结果一致
    pub columns: Vec<String>,
    /// 每列的值；SQL NULL 记为 `Null`
    pub cells: Vec<Value>,
    /// 与 `cells` 等长：true 表示列值无法按常见标量解码（区别于 SQL NULL）
    pub unsupported: Vec<bool>,
}

impl DsRow {
    /// # 列数
    pub fn column_count(&self) -> usize {
        self.columns.len()
    }

    /// # 按位置取值
    pub fn cell_value(&self, idx: usize) -> Value {
        self.cells.get(idx).cloned().unwrap_or(Value::Null)
    }

    /// # 按位置读文本
    ///
    /// 字符串、数字、布尔都转成文本；NULL/复杂类型返回 `None`，由调用方决定
    /// 是当空值还是报错。
    pub fn cell_text(&self, idx: usize) -> Option<String> {
        match self.cells.get(idx)? {
            Value::String(value) => Some(value.clone()),
            Value::Number(value) => Some(value.to_string()),
            Value::Bool(value) => Some(value.to_string()),
            _ => None,
        }
    }

    /// # 按列名读文本
    pub fn text_by_name(&self, name: &str) -> Option<String> {
        self.columns
            .iter()
            .position(|column| column == name)
            .and_then(|idx| self.cell_text(idx))
    }

    /// # 该列是否无法解码
    pub fn is_unsupported(&self, idx: usize) -> bool {
        self.unsupported.get(idx).copied().unwrap_or(true)
    }
}

/// 把 sqlx 行里的常见标量按「文本 → 整数 → 浮点 → 布尔」顺序解成 JSON。
///
/// 保持原 `expect_utils::cell_value` 的口径：`Any` 不做跨库类型推断，数值列
/// 只试 `String` 会解不出来，所以每种类型都要试一遍。
macro_rules! ds_row_from_sqlx {
    ($row:expr) => {{
        let row = &$row;
        let columns = row
            .columns()
            .iter()
            .map(|column| column.name().to_string())
            .collect::<Vec<_>>();
        let mut cells = Vec::with_capacity(columns.len());
        let mut unsupported = Vec::with_capacity(columns.len());
        for idx in 0..columns.len() {
            if let Ok(Some(value)) = row.try_get::<Option<String>, _>(idx) {
                cells.push(Value::String(value));
                unsupported.push(false);
            } else if let Ok(Some(value)) = row.try_get::<Option<i64>, _>(idx) {
                cells.push(Value::Number(value.into()));
                unsupported.push(false);
            } else if let Ok(Some(value)) = row.try_get::<Option<f64>, _>(idx) {
                cells.push(
                    Number::from_f64(value)
                        .map(Value::Number)
                        .unwrap_or(Value::Null),
                );
                unsupported.push(false);
            } else if let Ok(Some(value)) = row.try_get::<Option<bool>, _>(idx) {
                cells.push(Value::Bool(value));
                unsupported.push(false);
            } else if row.try_get::<Option<String>, _>(idx).is_ok()
                || row.try_get::<Option<i64>, _>(idx).is_ok()
                || row.try_get::<Option<f64>, _>(idx).is_ok()
                || row.try_get::<Option<bool>, _>(idx).is_ok()
            {
                // SQL NULL：解码成功但值为空，区别于类型不支持
                cells.push(Value::Null);
                unsupported.push(false);
            } else {
                cells.push(Value::Null);
                unsupported.push(true);
            }
        }
        DsRow {
            columns,
            cells,
            unsupported,
        }
    }};
}

impl From<AnyRow> for DsRow {
    fn from(row: AnyRow) -> Self {
        ds_row_from_sqlx!(row)
    }
}

impl From<MySqlRow> for DsRow {
    fn from(row: MySqlRow) -> Self {
        ds_row_from_sqlx!(row)
    }
}

/// # 数据源连接池（按驱动分流）
#[derive(Clone)]
pub enum DatasourcePool {
    /// PostgreSQL / SQLite 走 Any 驱动
    Any(Pool<Any>),
    /// MySQL / MariaDB / Doris 走原生 MySQL 驱动
    MySql(Pool<MySql>),
}

impl DatasourcePool {
    /// # 普通查询（不带只读事务）
    ///
    /// 只用于连接测试和元数据读取；业务查询请走 [`Self::fetch_readonly_rows`]。
    pub async fn fetch_all(&self, sql: &str) -> anyhow::Result<Vec<DsRow>> {
        let sql = sqlx::AssertSqlSafe(sql.to_string());
        match self {
            Self::Any(pool) => {
                let rows = sqlx::query(sql).fetch_all(pool).await?;
                Ok(rows.into_iter().map(DsRow::from).collect())
            }
            Self::MySql(pool) => {
                // Doris 的 COM_STMT_PREPARE_OK 比 MySQL 少 2 字节（无 warnings），
                // sqlx 按 MySQL 协议硬编码 12 字节会报 PrepareOk expected 12 bytes。
                // DCC 的 SQL 全部无绑定参数，用 raw_sql 走 COM_QUERY 文本协议即可。
                let rows = sqlx::raw_sql(sql).fetch_all(pool).await?;
                Ok(rows.into_iter().map(DsRow::from).collect())
            }
        }
    }

    /// # 取单行（连接测试用）
    pub async fn fetch_one(&self, sql: &str) -> anyhow::Result<DsRow> {
        let sql = sqlx::AssertSqlSafe(sql.to_string());
        match self {
            Self::Any(pool) => Ok(sqlx::query(sql).fetch_one(pool).await?.into()),
            Self::MySql(pool) => Ok(sqlx::raw_sql(sql).fetch_one(pool).await?.into()),
        }
    }

    /// # 带超时与只读约束的查询
    ///
    /// 查询放进独立任务里跑，超时就 abort：查询 future 借用了 SQL 字符串，
    /// 不能直接塞进 `timeout`；用 `spawn` + 拥有所有权的 `String` 解决，同时
    /// 保证超时的那一刻连接真的被掐断，而不是在后台慢慢跑。
    ///
    /// 方言差异只在「怎么把事务切成只读」这一步：PG/MySQL 用事务，SQLite 用
    /// `query_only`。Doris 可能不支持事务级只读，此时降级为直连查询——SQL
    /// 本身已由 `sql_guard` 校验为只读，事务只读只是第二道防线。
    pub async fn fetch_readonly_rows(
        &self,
        sql: &str,
        timeout_ms: i64,
    ) -> anyhow::Result<Vec<DsRow>> {
        let timeout = Duration::from_millis(u64::try_from(timeout_ms).unwrap_or(100).max(100));
        let sql = sql.to_string();
        let pool = self.clone();
        let mut handle = tokio::spawn(async move {
            match pool {
                DatasourcePool::Any(pool) => {
                    let scheme = pool.connect_options().database_url.scheme().to_string();
                    let mut conn = pool.acquire().await?;
                    match scheme.as_str() {
                        "postgres" | "postgresql" => {
                            let mut tx = conn.begin().await?;
                            tx.execute("SET TRANSACTION READ ONLY").await?;
                            let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                                .fetch_all(&mut *tx)
                                .await?;
                            tx.commit().await?;
                            Ok(rows.into_iter().map(DsRow::from).collect())
                        }
                        "sqlite" => {
                            let mut tx = conn.begin().await?;
                            tx.execute("PRAGMA query_only = ON").await?;
                            let rows = sqlx::query(sqlx::AssertSqlSafe(sql))
                                .fetch_all(&mut *tx)
                                .await?;
                            tx.execute("PRAGMA query_only = OFF").await?;
                            tx.commit().await?;
                            Ok(rows.into_iter().map(DsRow::from).collect())
                        }
                        other => anyhow::bail!("不支持的数据源协议 `{other}`"),
                    }
                }
                DatasourcePool::MySql(pool) => {
                    let mut conn = pool.acquire().await?;
                    let _ = conn.execute("SET TRANSACTION READ ONLY").await;
                    let begin_result = conn.begin().await;
                    let mut tx = match begin_result {
                        Ok(tx) => tx,
                        Err(_) => {
                            // Doris 等库可能不支持显式事务；换一条连接直接查询，
                            // SQL 只读已由 sql_guard 保证
                            let mut fallback = pool.acquire().await?;
                            let rows = sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
                                .fetch_all(&mut *fallback)
                                .await?;
                            return Ok(rows.into_iter().map(DsRow::from).collect());
                        }
                    };
                    let rows = sqlx::raw_sql(sqlx::AssertSqlSafe(sql))
                        .fetch_all(&mut *tx)
                        .await?;
                    tx.commit().await?;
                    Ok(rows.into_iter().map(DsRow::from).collect())
                }
            }
        });
        match tokio::time::timeout(timeout, &mut handle).await {
            Ok(Ok(Ok(rows))) => Ok(rows),
            Ok(Ok(Err(e))) => Err(anyhow::anyhow!("SQL 执行失败: {e}")),
            Ok(Err(e)) => Err(anyhow::anyhow!("SQL 执行任务异常: {e}")),
            Err(_) => {
                handle.abort();
                Err(anyhow::anyhow!("SQL 执行超时（>{timeout_ms}ms）"))
            }
        }
    }
}

/// 连接池缓存项
struct Entry {
    /// `dcc_datasource.update_ms`：配置改过就重建
    updated_ms: i64,
    /// 密文快照：同一毫秒内改两次也能识别
    cipher: String,
    pool: DatasourcePool,
}

static POOLS: OnceLock<RwLock<HashMap<i64, Entry>>> = OnceLock::new();

fn pools() -> &'static RwLock<HashMap<i64, Entry>> {
    POOLS.get_or_init(|| RwLock::new(HashMap::new()))
}

/// # 注册 Any 驱动（启动时调用一次）
///
/// `sqlx::Any` 默认不注册任何后端，缺了这一步所有查询都会报
/// 「no drivers installed」。必须在建池之前调用。
pub fn init_drivers() {
    sqlx::any::install_default_drivers();
}

/// # 按明文连接串建池（不缓存）
///
/// 保存前试连走这里：表单里的连接信息还没落库，不能进缓存，也不需要解密。
/// `pool_for` 解密后复用同一份建池逻辑，避免两处协议兼容代码漂移。
pub async fn connect_url(
    kind: DatasourceKind,
    url: &str,
    max_conns: i32,
    acquire_timeout_ms: u64,
    name: &str,
    id: Option<i64>,
) -> anyhow::Result<DatasourcePool> {
    let url = read_only_url(url)?;
    let conn_error = |e: sqlx::Error| match id {
        Some(id) => anyhow::anyhow!("连接数据源<{}>(id={}) 失败: {e}", name, id),
        None => anyhow::anyhow!("连接数据源<{}> 失败: {e}", name),
    };
    let pool = match kind {
        DatasourceKind::Mysql | DatasourceKind::Mariadb => {
            // sqlx-mysql 默认建连时会执行
            // `SET sql_mode=(SELECT CONCAT(@@sql_mode, ...)),time_zone=...,NAMES ...`；
            // Doris/StarRocks 的 SET 只接受常量表达式，会直接拒绝。握手阶段已带
            // utf8mb4 字符集，关掉这些 SET 对只读检查没有副作用。
            let mut options = MySqlConnectOptions::from_str(&url)
                .map_err(|e| anyhow::anyhow!("MySQL 连接串无效: {e}"))?;
            options = options
                .pipes_as_concat(false)
                .no_engine_substitution(false)
                .timezone(None)
                .set_names(false);
            let pool = MySqlPoolOptions::new()
                .max_connections(u32::try_from(max_conns.max(1)).unwrap_or(1))
                .acquire_timeout(Duration::from_millis(
                    u64::try_from(acquire_timeout_ms).unwrap_or(0).max(100),
                ))
                .connect_with(options)
                .await
                .map_err(conn_error)?;
            DatasourcePool::MySql(pool)
        }
        DatasourceKind::Postgres | DatasourceKind::Sqlite => {
            let pool = AnyPoolOptions::new()
                .max_connections(u32::try_from(max_conns.max(1)).unwrap_or(1))
                .acquire_timeout(Duration::from_millis(
                    u64::try_from(acquire_timeout_ms).unwrap_or(0).max(100),
                ))
                .connect(&url)
                .await
                .map_err(conn_error)?;
            DatasourcePool::Any(pool)
        }
    };
    Ok(pool)
}

/// # 取（或重建）数据源连接池
///
/// ## 参数
/// * `ds` - 数据源行（含密文与 `update_ms`）
///
/// ## 返回值
/// 可 clone 的 [`DatasourcePool`]；连接失败/解密失败返回 `Err`，由调用方决定
/// 标记该检查项为「执行失败」而不是让整轮扫描失败。
pub async fn pool_for(ds: &DatasourceModel) -> anyhow::Result<DatasourcePool> {
    if let Some(entry) = pools().read().await.get(&ds.id)
        && entry.updated_ms == ds.update_ms
        && entry.cipher == ds.url
    {
        return Ok(entry.pool.clone());
    }

    let kind = DatasourceKind::from_i16(ds.kind)
        .ok_or_else(|| anyhow::anyhow!("数据源<{}>类型未知: {}", ds.name, ds.kind))?;
    let url = decrypt(&ds.url)?;
    let pool = connect_url(
        kind,
        &url,
        ds.max_conns,
        u64::try_from(ds.acquire_timeout_ms).unwrap_or(0),
        &ds.name,
        Some(ds.id),
    )
    .await?;

    pools().write().await.insert(
        ds.id,
        Entry {
            updated_ms: ds.update_ms,
            cipher: ds.url.clone(),
            pool: pool.clone(),
        },
    );
    Ok(pool)
}

/// # 把连接串收敛成只读连接
///
/// PostgreSQL / MySQL 的只读靠执行时的事务语句兜底；SQLite 没有事务级只读，
/// 只能在打开文件时用 `mode=ro`。图形编辑保存的 `mode=rwc` 允许建新文件，但
/// 扫描池绝不能借这个权限写业务库。
fn read_only_url(url: &str) -> anyhow::Result<String> {
    if !url.starts_with("sqlite:") {
        return Ok(url.to_string());
    }
    let mut parsed =
        url::Url::parse(url).map_err(|e| anyhow::anyhow!("SQLite 连接串格式不正确: {e}"))?;
    if parsed.scheme() != "sqlite" {
        anyhow::bail!("SQLite 数据源必须使用 sqlite:// 连接串");
    }
    let mut query: Vec<(String, String)> = parsed
        .query_pairs()
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .filter(|(key, _)| key != "mode")
        .collect();
    query.push(("mode".to_string(), "ro".to_string()));
    parsed.set_query(None);
    for (key, value) in query {
        parsed.query_pairs_mut().append_pair(&key, &value);
    }
    Ok(parsed.to_string())
}

/// # 丢弃某个数据源的连接池
///
/// 删除数据源或确认连接串换过时调用；正常改配置靠 `updated_ms` 自动重建，
/// 不需要调用它。
pub async fn evict(id: i64) {
    pools().write().await.remove(&id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sqlite_scan_pool_is_read_only() {
        let url = read_only_url("sqlite:///data/check.db?mode=rwc").unwrap();
        assert_eq!(url, "sqlite:///data/check.db?mode=ro");
    }

    #[test]
    fn other_dialects_are_untouched() {
        let url = "postgres://readonly:secret@localhost/dcc";
        assert_eq!(read_only_url(url).unwrap(), url);
    }

    #[test]
    fn mysql_options_disable_connect_time_set() {
        // sqlx-mysql 的 Debug 输出包含这些开关；必须为 false，否则 Doris 会在
        // 建连阶段因 `SET sql_mode=(SELECT CONCAT(...))` 直接拒绝连接。
        let mut options = MySqlConnectOptions::from_str("mysql://ro:pwd@doris:9030/bi").unwrap();
        options = options
            .pipes_as_concat(false)
            .no_engine_substitution(false)
            .timezone(None)
            .set_names(false);
        let debug = format!("{options:?}");
        assert!(debug.contains("pipes_as_concat: false"), "{debug}");
        assert!(debug.contains("no_engine_substitution: false"), "{debug}");
        assert!(debug.contains("timezone: None"), "{debug}");
        assert!(debug.contains("set_names: false"), "{debug}");
    }
}
