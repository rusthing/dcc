//! # 数据源服务
//!
//! 连接串落库前在这里加密（`before_add` / `before_modify`），明文只出现在请求
//! 体里；查询接口返回的 VO 不带 `url`，要换连接串就整体重新保存一次。
//!
//! 连接池按 `updated_ms` 自动重建（见 [`crate::utils::datasource_pool`]），所以
//! 改完配置下一轮扫描就用新地址，不需要重启。

use std::collections::BTreeMap;

use anyhow::anyhow;
use robotech::dao::DaoError;
use robotech::db::get_db_conn;
use robotech::macros::svc;
use sqlx::Row;
use tracing::info;

use crate::dic::DatasourceKind;
use crate::mo::dcc_datasource::Entity as DsEntity;
use crate::utils::datasource_pool;
use crate::utils::secret_utils::encrypt;
use crate::vo::{DccColumnSchemaVo, DccDatasourceSchemaVo, DccTableSchemaVo};

#[svc(
    before_add = DccDatasourceSvc::before_add_hook,
    before_modify = DccDatasourceSvc::before_modify_hook
)]
pub struct DccDatasourceSvc;

// SvcError 体积较大且返回类型由宏约定，无法 Box，放行该 lint
#[allow(clippy::result_large_err)]
impl DccDatasourceSvc {
    /// # 新增前钩子：加密连接串
    async fn before_add_hook<C: ConnectionTrait>(
        mut add_dto: DccDatasourceAddDto,
        _db: &C,
    ) -> Result<DccDatasourceAddDto, SvcError> {
        if let Some(url) = add_dto.url.as_deref() {
            add_dto.url = Some(encrypt(url)?);
        }
        Ok(add_dto)
    }

    /// # 修改前钩子：换连接串时加密
    ///
    /// 只处理 `url` 真正给了值的情况；未传表示不动连接串。
    async fn before_modify_hook<C: ConnectionTrait>(
        mut modify_dto: DccDatasourceModifyDto,
        _db: &C,
    ) -> Result<DccDatasourceModifyDto, SvcError> {
        if let Some(url) = modify_dto.url.as_deref() {
            modify_dto.url = Some(encrypt(url)?);
        }
        Ok(modify_dto)
    }

    /// # 测试连接
    ///
    /// 用保存的连接串建一次池并跑 `select 1`。只验证「连得上、账号能查」，
    /// 不校验权限是否只读（那条靠账号本身约束）。
    pub async fn test_connection(id: U64) -> Result<Ro<String>, SvcError> {
        let db = get_db_conn()?;
        let ds = DsEntity::find_by_id(i64::try_from(id.0).unwrap_or(i64::MAX))
            .one(db.as_ref())
            .await
            .map_err(|e| SvcError::Dao(DaoError::Db(e)))?
            .ok_or_else(|| SvcError::NotFound(format!("数据源 {id} 不存在")))?;

        let pool = datasource_pool::pool_for(&ds)
            .await
            .map_err(|e| SvcError::Runtime(anyhow!("数据源<{}>连接失败: {e}", ds.code)))?;

        sqlx::query("select 1")
            .fetch_one(&pool)
            .await
            .map_err(|e| {
                SvcError::Runtime(anyhow!("数据源<{}>执行 select 1 失败: {e}", ds.code))
            })?;

        info!("数据源<{}>连接测试通过", ds.code);
        Ok(Ro::success(format!("数据源<{}>连接正常", ds.code)).extra(Some("OK".to_string())))
    }

    /// # 读取表与字段
    ///
    /// 只读 `information_schema` / `sqlite_master`，不给业务表加锁。返回顺序按
    /// 「schema、表、字段序号」，界面下拉直接照搬，不做二次排序。
    ///
    /// 权限不足时返回空列表而不是报错：界面还能切回手写 SQL，不至于连弹窗都打不开。
    #[allow(clippy::result_large_err)]
    pub async fn schema(id: U64) -> Result<Ro<DccDatasourceSchemaVo>, SvcError> {
        let db = get_db_conn()?;
        let ds = DsEntity::find_by_id(i64::try_from(id.0).unwrap_or(i64::MAX))
            .one(db.as_ref())
            .await
            .map_err(|e| SvcError::Dao(DaoError::Db(e)))?
            .ok_or_else(|| SvcError::NotFound(format!("数据源 {id} 不存在")))?;

        let kind = DatasourceKind::from_i16(ds.kind).ok_or_else(|| {
            SvcError::Runtime(anyhow!("数据源<{}>类型未知: {}", ds.code, ds.kind))
        })?;
        let pool = datasource_pool::pool_for(&ds)
            .await
            .map_err(|e| SvcError::Runtime(anyhow!("数据源<{}>连接失败: {e}", ds.code)))?;

        // key = (schema, table)，value = 字段；BTreeMap 让返回顺序稳定
        let mut tables: BTreeMap<(String, String), Vec<DccColumnSchemaVo>> = BTreeMap::new();

        match kind {
            DatasourceKind::Postgres => {
                let rows = sqlx::query(
                    "select table_schema::text, table_name::text, column_name::text, data_type::text \
                     from information_schema.columns \
                     where table_schema not in ('pg_catalog', 'information_schema') \
                     order by table_schema, table_name, ordinal_position",
                )
                .fetch_all(&pool)
                .await
                .map_err(|e| SvcError::Runtime(anyhow!("数据源<{}>读取表结构失败: {e}", ds.code)))?;
                for row in rows {
                    let schema: String = row.try_get("table_schema").unwrap_or_default();
                    let table: String = row.try_get("table_name").unwrap_or_default();
                    let column: String = row.try_get("column_name").unwrap_or_default();
                    let data_type: String = row.try_get("data_type").unwrap_or_default();
                    tables
                        .entry((schema, table))
                        .or_default()
                        .push(DccColumnSchemaVo {
                            name: column,
                            data_type,
                        });
                }
            }
            DatasourceKind::Mysql | DatasourceKind::Mariadb => {
                let rows = sqlx::query(
                    "select table_schema as `table_schema`, table_name as `table_name`, \
                     column_name as `column_name`, data_type as `data_type` \
                     from information_schema.columns \
                     where table_schema = database() \
                     order by table_name, ordinal_position",
                )
                .fetch_all(&pool)
                .await
                .map_err(|e| {
                    SvcError::Runtime(anyhow!("数据源<{}>读取表结构失败: {e}", ds.code))
                })?;
                for row in rows {
                    let schema: String = row.try_get("table_schema").unwrap_or_default();
                    let table: String = row.try_get("table_name").unwrap_or_default();
                    let column: String = row.try_get("column_name").unwrap_or_default();
                    let data_type: String = row.try_get("data_type").unwrap_or_default();
                    tables
                        .entry((schema, table))
                        .or_default()
                        .push(DccColumnSchemaVo {
                            name: column,
                            data_type,
                        });
                }
            }
            DatasourceKind::Sqlite => {
                let rows = sqlx::query(
                    "select name from sqlite_master \
                     where type in ('table', 'view') and name not like 'sqlite_%' \
                     order by name",
                )
                .fetch_all(&pool)
                .await
                .map_err(|e| {
                    SvcError::Runtime(anyhow!("数据源<{}>读取表列表失败: {e}", ds.code))
                })?;
                for row in rows {
                    let table: String = row.try_get("name").unwrap_or_default();
                    // pragma_table_info 的表名不能绑参，只做单引号转义；表名来自
                    // sqlite_master，不是用户输入
                    let escaped = table.replace('\'', "''");
                    let columns = sqlx::query(sqlx::AssertSqlSafe(format!(
                        "select name, type from pragma_table_info('{escaped}') order by cid"
                    )))
                    .fetch_all(&pool)
                    .await
                    .map_err(|e| {
                        SvcError::Runtime(anyhow!(
                            "数据源<{}>读取表 {table} 字段失败: {e}",
                            ds.code
                        ))
                    })?;
                    let mut cols = Vec::with_capacity(columns.len());
                    for col in columns {
                        let name: String = col.try_get("name").unwrap_or_default();
                        let data_type: String = col.try_get("type").unwrap_or_default();
                        cols.push(DccColumnSchemaVo { name, data_type });
                    }
                    tables.insert((String::new(), table), cols);
                }
            }
        }

        let tables: Vec<DccTableSchemaVo> = tables
            .into_iter()
            .map(|((schema, name), columns)| DccTableSchemaVo {
                schema,
                name,
                columns,
            })
            .collect();
        Ok(
            Ro::success(format!("数据源<{}>共 {} 张表", ds.code, tables.len()))
                .extra(Some(DccDatasourceSchemaVo { tables })),
        )
    }
}
