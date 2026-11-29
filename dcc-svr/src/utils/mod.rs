//! # 工具
//!
//! - [`secret_utils`]：数据源连接串的 AES-GCM 加解密，主密钥只在配置文件里；
//! - [`sql_guard`]：检查 SQL 的只读白名单与语法预检（保存前拦下写语句）；
//! - [`datasource_pool`]：按数据源缓存 `sqlx::Any` 连接池（配置变更自动重建）；
//! - [`expect_utils`]：判据求值（5 类判据 → 状态 + 实际值 + 样本）；
//! - [`alarm_utils`]：报警中心的事件登记与上报（只报异常，恢复靠窗口到期）。

pub mod alarm_utils;
pub mod datasource_pool;
pub mod expect_utils;
pub mod secret_utils;
pub mod sql_guard;

pub use alarm_utils::*;
pub use datasource_pool::*;
pub use expect_utils::*;
pub use secret_utils::*;
pub use sql_guard::*;
