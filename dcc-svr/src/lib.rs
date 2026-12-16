//! # 数据检查中心服务端
//!
//! 「定时扫业务库 → 不符合预期就报警 → 本服务显式上报恢复/终止」的后端。分层与
//! 其它 robotech 业务服务一致：`config / dao / svc / web / wkr / utils`。

pub mod config;
pub mod dao;
pub mod svc;
pub mod utils;
pub mod web;
pub mod wkr;

pub use dcc_api::*;
