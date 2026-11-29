//! # 检查中心的动作报文
//!
//! 不是实体 CRUD 的载体：立即执行、试跑、静默三个动作各一份。

use robotech::api::U64;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// # 立即执行
///
/// 不等周期，立刻跑一次并照常落库、照常报警。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccCheckRunDto {
    /// 检查项 ID 列表
    /// @len 1..
    pub ids: Vec<U64>,
}

/// # 试跑
///
/// 用已保存的检查项配置跑一次，**不落 run、不改状态、不报警**，结果直接返回，
/// 供在线编辑 SQL 后先看一眼。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccCheckTestDto {
    /// 检查项 ID
    pub id: U64,
}

/// # 测试数据源连接
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccDatasourceTestDto {
    /// 数据源 ID
    pub id: U64,
}

/// # 静默
///
/// 到点前该检查项的报警只落库不通知（`silent=true`），恢复语义不变。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccCheckSilenceDto {
    /// 检查项 ID
    pub id: U64,
    /// 静默截止时间（毫秒）
    /// @unit ms
    pub silence_until_ms: u64,
    /// 备注
    /// @len 0..=200
    pub remark: Option<String>,
}

/// # 读取数据源结构
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccDatasourceSchemaDto {
    /// 数据源 ID
    pub id: U64,
}
