use crate::dic::{CheckSeverity, ExpectKind};
use robotech::macros::vo;

/// # 检查项
#[vo]
pub struct DccCheckItemVo {
    /// ID
    pub id: u64,
    /// 编码
    pub code: String,
    /// 报警事件码
    pub event_code: String,
    /// 名称
    pub name: String,
    /// 所属分组ID（空表示未分组）
    pub group_id: Option<u64>,
    /// 数据源ID
    pub datasource_id: u64,
    /// 检查 SQL
    pub check_sql: String,
    /// 判据类型
    pub expect_kind: ExpectKind,
    /// 判据参数（JSON）
    pub expect_json: Option<String>,
    /// 可视化查询构建器版本化快照（仅用于编辑恢复，不参与执行）
    pub query_builder_json: Option<String>,
    /// 样本行数上限
    pub sample_limit: i32,
    /// 严重程度
    pub severity: CheckSeverity,
    /// 检查周期（毫秒）
    pub interval_ms: u64,
    /// 单次执行超时（毫秒）
    pub timeout_ms: u64,
    /// 静默截止时间（毫秒）
    pub silence_until_ms: Option<u64>,
    /// 是否启用
    pub enabled: bool,
    /// 备注
    pub remark: Option<String>,
    /// 创建者ID
    pub creater_id: u64,
    /// 创建时间
    pub create_ms: u64,
    /// 更新者ID
    pub updater_id: u64,
    /// 更新时间
    pub update_ms: u64,
}
