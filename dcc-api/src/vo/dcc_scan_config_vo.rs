//! # 扫描计划配置
//!
//! 聚合结构，没有 mo 实体，不套 `#[vo]`；`tick_ms` 按仓库约定以字符串出 JSON。

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use wheel_rs::serde::u64_serde;

/// # 扫描计划配置（只读）
///
/// 检查项的 `interval_ms` 以 jobx 的全局 tick 为触发精度：tick 是多少，周期就
/// 只能是它的整数倍，否则实际执行会被推到下一个 tick。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccScanConfigVo {
    /// jobx 计划名称
    pub job_name: String,
    /// 执行器编码
    pub executor_code: String,
    /// 全局扫描 tick（毫秒）
    #[serde(with = "u64_serde")]
    pub tick_ms: u64,
    /// 单轮并发执行上限
    pub concurrency: u32,
}
