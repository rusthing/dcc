//! # 工具
//!
//! - [`secret_utils`]：数据源连接串的 AES-GCM 加解密，主密钥只在配置文件里；
//! - [`connection_url`]：图形化连接字段与 sqlx 连接串互转；
//! - [`sql_guard`]：检查 SQL 的只读白名单与语法预检（保存前拦下写语句）；
//! - [`datasource_pool`]：按数据源缓存连接池（MySQL/Doris 走原生驱动，其余走 Any，配置变更自动重建）；
//! - [`expect_utils`]：判据求值（5 类判据 → 状态 + 实际值 + 样本）；
//! - [`alarm_utils`]：报警中心的事件登记与上报（异常/恢复都只在状态迁移时上报）。

pub mod alarm_utils;
pub mod connection_url;
pub mod datasource_pool;
pub mod expect_utils;
pub mod secret_utils;
pub mod sql_guard;

pub use alarm_utils::*;
pub use connection_url::*;
pub use datasource_pool::*;
pub use expect_utils::*;
pub use secret_utils::*;
pub use sql_guard::*;
