use crate::dic::DatasourceKind;
use robotech::macros::vo;

/// # 数据源
///
/// **不返回连接串**：里面有口令，`@secret` 的约定是「不回显原值」。界面需要
/// 展示时只看编码/名称/类型；要换连接串就整体重新保存一次（服务端加密落库）。
#[vo]
pub struct DccDatasourceVo {
    /// ID
    pub id: u64,
    /// 编码
    pub code: String,
    /// 名称
    pub name: String,
    /// 类型
    pub kind: DatasourceKind,
    /// 连接池上限
    pub max_conns: i32,
    /// 获取连接的超时（毫秒）
    pub acquire_timeout_ms: u64,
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
