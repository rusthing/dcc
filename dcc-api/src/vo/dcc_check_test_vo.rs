//! # 试跑结果
//!
//! 试跑不落库、不改状态、不报警，只把「这条 SQL 现在判成什么」当场返回，
//! 供在线编辑 SQL 后先看一眼。没有 mo 实体，不套 `#[vo]`。

use crate::dic::CheckStatus;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;
use wheel_rs::serde::u64_serde;

/// # 试跑结果
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccCheckTestVo {
    /// 判成什么（正常/不符合预期/执行失败）
    pub status: CheckStatus,
    /// 实际值（JSON 文本）
    pub actual_json: String,
    /// 样本（JSON 文本）
    pub sample_json: Option<String>,
    /// 结果行数
    pub row_count: i64,
    /// 执行耗时（毫秒）
    pub duration_ms: i32,
    /// 执行错误（SQL/连接/超时）
    pub error_msg: Option<String>,
    /// 试跑时刻（毫秒）
    #[serde(with = "u64_serde")]
    pub test_ms: u64,
}
