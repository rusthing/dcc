//! # 检查中心的动作报文
//!
//! 不是实体 CRUD 的载体：立即执行、试跑、静默三个动作各一份。

use crate::dic::{DatasourceKind, ExpectKind};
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

/// # 试跑未保存的草稿
///
/// 界面上的「试跑当前配置」用这份报文：SQL / 判据 / 超时都可以是正在编辑的值，
/// 不落库、不改状态、不报警。保存前先看到判据结果，避免「先存一条坏规则，
/// 等扫描报错再回来改」。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccCheckTestDraftDto {
    /// 数据源 ID
    pub datasource_id: U64,
    /// 检查 SQL（只允许单条 SELECT / WITH）
    /// @len 1..=20000
    pub check_sql: String,
    /// 判据类型
    pub expect_kind: ExpectKind,
    /// 判据参数（JSON，按判据类型校验；exists-none 可留空）
    /// @len 0..=4000
    pub expect_json: Option<String>,
    /// 样本行数上限
    /// @range 1..=200
    pub sample_limit: i32,
    /// 单次执行超时（毫秒）
    /// @unit ms
    /// @range 100..=60000
    pub timeout_ms: u64,
}

/// # 测试数据源连接
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccDatasourceTestDto {
    /// 数据源 ID
    pub id: U64,
}

/// # 试连未保存的数据源草稿
///
/// 新增/编辑弹窗里点「测试连接」用：连接信息还没落库，不能按 ID 试连。
/// 编辑态传 `id`，密码留空时服务端沿用旧密码；连接串留空表示不改。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccDatasourceTestDraftDto {
    /// 编辑中的数据源 ID；新增时不传
    pub id: Option<U64>,
    /// 名称（只用于错误信息定位）
    pub name: String,
    /// 类型
    pub kind: DatasourceKind,
    pub host: Option<String>,
    pub port: Option<i32>,
    pub database_name: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
    /// 完整连接串；填了优先使用
    pub url: String,
    pub max_conns: i32,
    pub acquire_timeout_ms: U64,
}

/// # 静默
///
/// 到点前该检查项的报警只落库不通知（`silent=true`），恢复语义不变。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccCheckSilenceDto {
    /// 检查项 ID
    pub id: U64,
    /// 静默截止时间（毫秒）；`cancel=true` 时忽略
    /// @unit ms
    #[serde(default)]
    pub silence_until_ms: u64,
    /// 取消静默：把截止时间明确写回 NULL
    #[serde(default)]
    pub cancel: bool,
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

/// # 按分组树编码查询
///
/// `treeCode` 是分组路径编码（如 001002），不是分组 ID；用于取子树计数与面包屑。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccCheckGroupTreeQueryDto {
    /// 分组树编码
    /// @len 3..=30
    pub tree_code: String,
}

/// # 按分组树分页查询检查项
///
/// `treeCode` 为空表示全部；传 `__ungrouped` 表示未分组；其它值按整棵子树筛选。
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccCheckGroupPageDto {
    /// 分组树编码；空=全部，__ungrouped=未分组
    pub tree_code: Option<String>,
    /// 数据源 ID；不传=全部数据源
    pub datasource_id: Option<U64>,
    /// 编码/名称关键字
    pub keyword: Option<String>,
    /// 页码（从 1 开始）
    pub page_num: Option<u64>,
    /// 页大小（1..=200）
    pub page_size: Option<u64>,
}
