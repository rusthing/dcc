use crate::dic::CheckStatus;
use robotech::macros::vo;

/// # 检查项运行记录
#[vo]
pub struct DccCheckRunVo {
    /// ID
    pub id: u64,
    /// 检查项 ID
    pub item_id: u64,
    /// 执行时刻（毫秒）
    pub check_ms: u64,
    /// 本次结果
    pub status: CheckStatus,
    /// 实际值（JSON 文本）
    pub actual_json: Option<String>,
    /// 命中样本（JSON 文本）
    pub sample_json: Option<String>,
    /// 结果行数
    pub row_count: i64,
    /// 执行耗时（毫秒）
    pub duration_ms: i32,
    /// 执行错误
    pub error_msg: Option<String>,
    /// 创建者ID
    pub creater_id: u64,
    /// 创建时间
    pub create_ms: u64,
    /// 更新者ID
    pub updater_id: u64,
    /// 更新时间
    pub update_ms: u64,
}
