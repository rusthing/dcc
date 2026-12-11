use crate::dic::CheckStatus;
use robotech::macros::crud_dto;

/// # 检查项当前状态
///
/// 由扫描任务维护，只读不写（写入口在 svc 的扫描流程里）。字段与
/// `dcc_check_state` 一一对应，供界面做「一眼看现状」。
#[crud_dto]
pub struct DccCheckStateDto {
    /// 检查项 ID
    pub item_id: u64,
    /// 当前状态
    pub status: CheckStatus,
    /// 本轮异常起始时间（毫秒；正常时为空）
    /// @unit ms
    pub breach_since_ms: Option<u64>,
    /// 最近一次通过的时间（毫秒）
    /// @unit ms
    pub last_ok_ms: Option<u64>,
    /// 最近一次执行时间（毫秒）
    /// @unit ms
    pub last_run_ms: Option<u64>,
    /// 下次计划执行时间（毫秒），兼作执行租约
    /// @unit ms
    pub next_check_ms: u64,
    /// 连续异常轮次
    pub breach_count: i32,
    /// 最近一次上报报警成功的时间（毫秒，历史线索，收尾后仍保留）
    /// @unit ms
    pub last_alert_ms: Option<u64>,
    /// 已上报报警对应的检查状态：有值即表示报警中心还挂着一条该检查项的未收尾
    /// 报警，收尾成功后清空。由扫描流程维护，界面只读
    pub alerted_status: Option<i16>,
    /// 最近一次恢复时间（毫秒，本地记录，不等报警中心窗口）
    /// @unit ms
    pub recovered_ms: Option<u64>,
    /// 最近一次判据的实际值（JSON 文本）
    /// @len 0..=4000
    pub actual_json: Option<String>,
    /// 最近一次命中的样本（JSON 文本，按 `sample_limit` 截断）
    /// @len 0..=10000
    pub sample_json: Option<String>,
    /// 最近一次执行错误
    /// @len 0..=2000
    pub error_msg: Option<String>,
}
