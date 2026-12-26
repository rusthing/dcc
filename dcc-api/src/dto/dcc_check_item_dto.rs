use crate::dic::{CheckSeverity, ExpectKind};
use robotech::macros::crud_dto;

/// # 检查项
///
/// 一条检查项 = 一条只读 SQL + 一种判据 + 一个周期。SQL 允许运营在线编辑，
/// 保存前由服务端做只读语句校验，并用目标库 `EXPLAIN` 做语法预检；执行时始终用数据源的只读账号。
#[crud_dto]
pub struct DccCheckItemDto {
    /// 编码（唯一，报警指纹用它）
    /// @len 1..=50
    pub code: String,
    /// 报警事件码（服务端按检查项主键生成，编辑时锁定）
    /// @len 1..=50
    pub event_code: String,
    /// 名称，同时就是报警中心与消息中心里的事件名称（全局唯一）
    /// @len 1..=50
    pub name: String,
    /// 所属分组ID（空或 0 表示未分组；0 是界面清空分组时显式提交的哨兵值）
    /// @values
    pub group_id: Option<u64>,
    /// 数据源ID（引用 `dcc_datasource.id`）
    pub datasource_id: u64,
    /// 检查 SQL（只允许单条 SELECT / WITH）
    /// @len 1..=20000
    pub check_sql: String,
    /// 判据类型
    pub expect_kind: ExpectKind,
    /// 判据参数（JSON，按 `expect_kind` 解析与校验；保存时服务端回写规范格式）
    /// @len 0..=4000
    pub expect_json: Option<String>,
    /// 可视化查询构建器版本化快照（JSON 对象，仅用于编辑恢复，不参与执行）
    /// @len 0..=20000
    pub query_builder_json: Option<String>,
    /// 样本行数上限
    /// @range 1..=200
    pub sample_limit: i32,
    /// 严重程度（决定报警级别与队列）
    pub severity: CheckSeverity,
    /// 检查周期（毫秒）
    /// @unit ms
    /// @range 1000..=86400000
    pub interval_ms: u64,
    /// 单次执行超时（毫秒）
    /// @unit ms
    /// @range 100..=60000
    pub timeout_ms: u64,
    /// 静默截止时间（毫秒；到点前报警只落库不通知）
    /// @unit ms
    pub silence_until_ms: Option<u64>,
    /// 是否启用
    pub enabled: bool,
    /// 备注
    /// @len 0..=200
    pub remark: Option<String>,
}
