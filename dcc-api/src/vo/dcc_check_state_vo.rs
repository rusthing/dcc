use crate::dic::CheckStatus;
use robotech::macros::vo;

/// # 检查项当前状态
#[vo]
pub struct DccCheckStateVo {
    /// ID
    pub id: u64,
    /// 检查项 ID
    pub item_id: u64,
    /// 当前状态
    pub status: CheckStatus,
    /// 本轮异常起始时间（毫秒）
    pub breach_since_ms: Option<u64>,
    /// 最近一次通过时间（毫秒）
    pub last_ok_ms: Option<u64>,
    /// 最近一次执行时间（毫秒）
    pub last_run_ms: Option<u64>,
    /// 下次计划执行时间（毫秒）
    pub next_check_ms: u64,
    /// 连续异常轮次
    pub breach_count: i32,
    /// 最近一次上报报警成功的时间（毫秒，历史线索，收尾后仍保留）
    pub last_alert_ms: Option<u64>,
    /// 已上报报警对应的检查状态：有值即表示报警中心还挂着一条未收尾的报警
    pub alerted_status: Option<i16>,
    /// 最近一次恢复时间（毫秒）
    pub recovered_ms: Option<u64>,
    /// 最近一次实际值（JSON 文本）
    pub actual_json: Option<String>,
    /// 最近一次命中样本（JSON 文本）
    pub sample_json: Option<String>,
    /// 最近一次执行错误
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
