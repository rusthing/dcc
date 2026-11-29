use crate::dic::CheckStatus;
use robotech::macros::crud_dto;

/// # 检查项运行记录
///
/// 每次真正执行 SQL 落一条，按配置的保留天数清理。只读表，写入口在扫描
/// 流程里（不经过通用 CRUD）。
#[crud_dto]
pub struct DccCheckRunDto {
    /// 检查项 ID
    pub item_id: u64,
    /// 执行时刻（毫秒）
    /// @unit ms
    pub check_ms: u64,
    /// 本次结果
    pub status: CheckStatus,
    /// 实际值（JSON 文本）
    /// @len 0..=4000
    pub actual_json: Option<String>,
    /// 命中样本（JSON 文本）
    /// @len 0..=10000
    pub sample_json: Option<String>,
    /// 结果行数
    pub row_count: i64,
    /// 执行耗时（毫秒）
    /// @unit ms
    pub duration_ms: i32,
    /// 执行错误（SQL / 连接 / 超时）
    /// @len 0..=2000
    pub error_msg: Option<String>,
}
