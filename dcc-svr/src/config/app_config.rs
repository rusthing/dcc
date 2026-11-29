use crate::config::DccConfig;
use arc_swap::ArcSwapOption;
use config::Value;
use idworker::IdWorkerConfig;
use robotech::api_client::ApiClientConfig;
use robotech::cfg::CfgError;
use robotech::db::DbConnConfig;
use robotech::redis::RedisConfig;
use robotech::web::WebServerConfig;
use serde::Deserialize;
use std::collections::HashMap;
use std::sync::Arc;
use tracing::info;

/// # 全局应用配置
static APP_CONFIG: ArcSwapOption<AppConfig> = ArcSwapOption::const_empty();

/// # 获取全局应用配置
pub fn get_app_config() -> Result<Arc<AppConfig>, CfgError> {
    APP_CONFIG
        .load_full()
        .ok_or(CfgError::NotInit("AppConfig not initialized".to_string()))
}

/// # 初始化全局应用配置
pub fn setup_app_config(app_config: AppConfig, _changed: &Option<HashMap<String, Value>>) {
    info!("setup app config...");
    APP_CONFIG.store(Some(Arc::new(app_config)));
}

/// # 配置文件结构
#[derive(Debug, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct AppConfig {
    /// 元数据库（检查中心自身的库，不是被检查的业务库）
    pub db: DbConnConfig,
    /// Web 服务器
    #[serde(default = "WebServerConfig::default")]
    pub web: WebServerConfig,
    /// id_worker
    #[serde(default = "IdWorkerConfig::default")]
    pub id_worker: IdWorkerConfig,
    /// redis（jobx 执行器消费 Stream 用）
    pub redis: RedisConfig,
    /// 检查中心自身配置
    #[serde(default = "DccConfig::default")]
    pub dcc: DccConfig,
    /// API 客户端设置（`jobx` / `alarm` 两个编码）
    #[serde(default = "HashMap::default")]
    pub api: HashMap<String, ApiClientConfig>,
}
