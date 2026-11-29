use robotech::macros::dic;
use strum::{AsRefStr, Display, EnumString};

/// 数据源类型，对应 `dcc_datasource.kind`。
///
/// 统一走 `sqlx::Any` 驱动，所以这里只是「告诉运维填的是哪种库 + 给界面一个
/// 中文名」，不参与连接串解析：连接串由运维按 sqlx 的 URL 规则填写。
///
/// `sqlx 0.9` 的 `all-databases` 只覆盖 PostgreSQL / MySQL / SQLite（MariaDB
/// 走 MySQL 驱动）；SQL Server 驱动已从 sqlx 移除，所以暂不支持，枚举里也不
/// 留「看起来能用」的值。
#[dic(default = Postgres)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, AsRefStr, Display, EnumString)]
#[strum(serialize_all = "kebab-case")]
pub enum DatasourceKind {
    /// PostgreSQL
    Postgres = 0,
    /// MySQL
    Mysql = 1,
    /// MariaDB
    Mariadb = 2,
    /// SQLite
    Sqlite = 3,
}

impl DatasourceKind {
    /// 稳定编码（进 labels、进日志，不要跟着中文名改）
    pub const fn code(self) -> &'static str {
        match self {
            Self::Postgres => "postgres",
            Self::Mysql => "mysql",
            Self::Mariadb => "mariadb",
            Self::Sqlite => "sqlite",
        }
    }

    /// 界面与报警文案里的中文名
    pub const fn name_cn(self) -> &'static str {
        match self {
            Self::Postgres => "PostgreSQL",
            Self::Mysql => "MySQL",
            Self::Mariadb => "MariaDB",
            Self::Sqlite => "SQLite",
        }
    }
}
