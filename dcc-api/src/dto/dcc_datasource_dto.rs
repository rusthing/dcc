use crate::dic::DatasourceKind;
use robotech::macros::crud_dto;

/// # 数据源
///
/// 连接串落库（界面维护），因此这里带 `@secret`：接口不回显、日志脱敏，
/// 库里存的是 AES-GCM 密文（明文只在保存那一刻出现）。
#[crud_dto]
pub struct DccDatasourceDto {
    /// 编码（唯一，检查项按它引用）
    /// @len 1..=50
    pub code: String,
    /// 名称
    /// @len 1..=50
    pub name: String,
    /// 类型
    pub kind: DatasourceKind,
    /// 连接串（sqlx URL，必须用只读账号）
    ///
    /// postgres:// / mysql:// / mariadb:// / sqlite://
    /// @len 1..=500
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
