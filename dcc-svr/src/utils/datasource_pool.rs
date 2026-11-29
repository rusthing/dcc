//! # 数据源连接池
//!
//! 检查中心要连的是**业务库**，不是自己的元数据库，所以不能复用
//! `robotech::db::get_db_conn()`。这里按数据源缓存 `sqlx::Any` 连接池：
//! 五种库共用一套 API，差异交给 sqlx 的 Any 驱动。
//!
//! 连接串是密文（见 [`crate::utils::secret_utils`]），解密只发生在建池时；池按
//! `updated_ms` 判断配置是否变化，变了就重建，删掉的连接池由 `HashMap` 覆盖后
//! 自然回收（`Pool` 的 Drop 会关闭空闲连接）。

use crate::mo::dcc_datasource::Model as DatasourceModel;
use crate::utils::secret_utils::decrypt;
use sqlx::any::AnyPoolOptions;
use sqlx::{Any, Pool};
use std::collections::HashMap;
use std::sync::OnceLock;
use std::time::Duration;
use tokio::sync::RwLock;

/// 连接池缓存项
struct Entry {
    /// `dcc_datasource.update_ms`：配置改过就重建
    updated_ms: i64,
    /// 密文快照：同一毫秒内改两次也能识别
    cipher: String,
    pool: Pool<Any>,
}

static POOLS: OnceLock<RwLock<HashMap<String, Entry>>> = OnceLock::new();

fn pools() -> &'static RwLock<HashMap<String, Entry>> {
    POOLS.get_or_init(|| RwLock::new(HashMap::new()))
}

/// # 注册 Any 驱动（启动时调用一次）
///
/// `sqlx::Any` 默认不注册任何后端，缺了这一步所有查询都会报
/// 「no drivers installed」。必须在建池之前调用。
pub fn init_drivers() {
    sqlx::any::install_default_drivers();
}

/// # 取（或重建）数据源连接池
///
/// ## 参数
/// * `ds` - 数据源行（含密文与 `update_ms`）
///
/// ## 返回值
/// 可 clone 的 `Pool<Any>`；连接失败/解密失败返回 `Err`，由调用方决定标记
/// 该检查项为「执行失败」而不是让整轮扫描失败。
pub async fn pool_for(ds: &DatasourceModel) -> anyhow::Result<Pool<Any>> {
    if let Some(entry) = pools().read().await.get(&ds.code)
        && entry.updated_ms == ds.update_ms
        && entry.cipher == ds.url
    {
        return Ok(entry.pool.clone());
    }

    let url = decrypt(&ds.url)?;
    let pool = AnyPoolOptions::new()
        .max_connections(u32::try_from(ds.max_conns.max(1)).unwrap_or(1))
        .acquire_timeout(Duration::from_millis(
            u64::try_from(ds.acquire_timeout_ms).unwrap_or(0).max(100),
        ))
        .connect(&url)
        .await
        .map_err(|e| anyhow::anyhow!("连接数据源 {} 失败: {e}", ds.code))?;

    pools().write().await.insert(
        ds.code.clone(),
        Entry {
            updated_ms: ds.update_ms,
            cipher: ds.url.clone(),
            pool: pool.clone(),
        },
    );
    Ok(pool)
}

/// # 丢弃某个数据源的连接池
///
/// 删除数据源或确认连接串换过时调用；正常改配置靠 `updated_ms` 自动重建，
/// 不需要调用它。
pub async fn evict(code: &str) {
    pools().write().await.remove(code);
}
