use crate::dic::DatasourceKind;
use robotech::macros::vo;

/// # 数据源
///
/// **不返回连接串和密码**：里面有口令，`@secret` 的约定是「不回显原值」。
/// 图形化编辑所需的主机/端口/库/账号照常返回，密码留空表示沿用旧值。
#[vo]
pub struct DccDatasourceVo {
    /// ID
    pub id: u64,
    /// 名称
    pub name: String,
    /// 类型
    pub kind: DatasourceKind,
    /// 主机；SQLite 为空
    pub host: Option<String>,
    /// 端口；SQLite 为空
    pub port: Option<i32>,
    /// 数据库名；SQLite 存文件路径
    pub database_name: Option<String>,
    /// 只读账号用户名；SQLite 为空
    pub username: Option<String>,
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
