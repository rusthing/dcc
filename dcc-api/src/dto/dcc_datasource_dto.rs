use crate::dic::DatasourceKind;
use robotech::macros::crud_dto;

/// # 数据源
///
/// 默认用图形化连接字段（`host` / `port` / `database_name` / `username` /
/// `password`）由服务端拼连接串；`url` 是高级兼容入口，直接提交完整
/// `postgres://` / `mysql://` / `mariadb://` / `sqlite://` 连接串。
///
/// 密码和连接串都带 `@secret`：接口不回显、日志脱敏，库里存 AES-GCM 密文。
/// 修改时密码留空表示沿用旧密码，只有换地址/库/账号才必须重新填写。
#[crud_dto]
pub struct DccDatasourceDto {
    /// 名称
    /// @len 1..=50
    pub name: String,
    /// 类型
    /// @values
    pub kind: DatasourceKind,
    /// 主机；SQLite 留空
    /// @len 0..=255
    pub host: Option<String>,
    /// 端口；SQLite 留空
    /// @range 1..=65535
    pub port: Option<i32>,
    /// 数据库名；SQLite 填文件路径
    /// @len 0..=200
    pub database_name: Option<String>,
    /// 只读账号用户名；SQLite 留空
    /// @len 0..=100
    pub username: Option<String>,
    /// 只读账号密码；编辑时留空表示沿用旧密码
    /// @len 0..=200
    /// @secret
    pub password: Option<String>,
    /// 完整连接串（高级方式，填了优先使用）
    ///
    /// postgres:// / mysql:// / mariadb:// / sqlite://；必须使用只读账号。
    /// 图形化方式提交空串，由服务端按连接字段生成；编辑时留空表示不改。
    /// @len 0..=500
    /// @secret
    pub url: String,
    /// 连接池上限
    /// @range 1..=50
    pub max_conns: i32,
    /// 获取连接的超时（毫秒）
    /// @unit ms
    /// @range 100..=60000
    pub acquire_timeout_ms: u64,
    /// 是否启用
    pub enabled: bool,
    /// 备注
    /// @len 0..=200
    pub remark: Option<String>,
}
