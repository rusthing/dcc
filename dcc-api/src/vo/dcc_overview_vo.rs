//! # 检查中心总览
//!
//! 聚合结构，没有 mo 实体，所以不套 `#[vo]`；计数按仓库约定以字符串出 JSON。

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use wheel_rs::serde::u64_serde;

/// # 总览计数
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccOverviewVo {
    /// 检查项总数
    #[serde(with = "u64_serde")]
    pub item_total: u64,
    /// 已启用检查项数
    #[serde(with = "u64_serde")]
    pub item_enabled: u64,
    /// 数据源总数
    #[serde(with = "u64_serde")]
    pub datasource_total: u64,
    /// 正常
    #[serde(with = "u64_serde")]
    pub normal_count: u64,
    /// 不符合预期
    #[serde(with = "u64_serde")]
    pub breached_count: u64,
    /// 执行失败
    #[serde(with = "u64_serde")]
    pub error_count: u64,
    /// 静默中的检查项
    #[serde(with = "u64_serde")]
    pub silenced_count: u64,
}
