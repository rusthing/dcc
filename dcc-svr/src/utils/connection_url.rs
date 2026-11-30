//! # 数据源连接信息
//!
//! 界面默认按「类型 + 主机 + 端口 + 库名 + 账号 + 密码」填写，这里负责拼成
//! sqlx 认的连接串；高级方式直接贴完整 URL 时，反向解析成这些字段，供之后
//! 图形化编辑回填。
//!
//! 拼好的 URL 仍交给 `secret_utils` 加密落库，明文只在保存和建池时出现。

use anyhow::{anyhow, bail};
use percent_encoding::percent_decode_str;
use url::Url;

use crate::dic::DatasourceKind;

/// 图形化连接字段
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ConnectionParts {
    pub host: Option<String>,
    pub port: Option<i32>,
    pub database_name: Option<String>,
    pub username: Option<String>,
    pub password: Option<String>,
}

impl ConnectionParts {
    /// 用于报错和地址列展示，不含密码
    pub fn display_addr(&self, kind: DatasourceKind) -> String {
        if kind == DatasourceKind::Sqlite {
            return self
                .database_name
                .clone()
                .unwrap_or_else(|| "未填写文件".to_string());
        }
        let host = self.host.as_deref().unwrap_or("?");
        let port = self.port.map(|port| format!(":{port}")).unwrap_or_default();
        let database = self
            .database_name
            .as_deref()
            .map(|database| format!("/{database}"))
            .unwrap_or_default();
        format!("{host}{port}{database}")
    }
}

/// 按类型清掉无关字段：SQLite 只保留文件路径，避免把切换前的
/// 主机/端口/账号密码残留到新类型。
pub fn normalize_parts(kind: DatasourceKind, mut parts: ConnectionParts) -> ConnectionParts {
    if kind == DatasourceKind::Sqlite {
        parts.host = None;
        parts.port = None;
        parts.username = None;
        parts.password = None;
    }
    parts
}

/// 各类型默认端口，仅用于界面回填
pub const fn default_port(kind: DatasourceKind) -> Option<i32> {
    match kind {
        DatasourceKind::Postgres => Some(5432),
        DatasourceKind::Mysql | DatasourceKind::Mariadb => Some(3306),
        DatasourceKind::Sqlite => None,
    }
}

/// 拼 sqlx 连接串
///
/// SQLite 的 `database_name` 是文件路径，直接拼成 `sqlite://...`；其余类型用
/// `url::Url` 处理账号密码里的特殊字符，避免手拼时 `@`、`/` 把 URL 拆坏。
pub fn build_url(kind: DatasourceKind, parts: &ConnectionParts) -> anyhow::Result<String> {
    if kind == DatasourceKind::Sqlite {
        let path = required(&parts.database_name, "SQLite 文件路径")?;
        // SQLx 的 Any 驱动在缺省模式下不会创建新文件；运维填的若是新库路径，
        // 没有 mode=rwc 会直接报「unable to open database file」。
        return Ok(format!("sqlite://{path}?mode=rwc"));
    }

    let host = required(&parts.host, "主机")?;
    let database = required(&parts.database_name, "数据库名")?;
    let username = required(&parts.username, "用户名")?;
    let password = parts.password.as_deref().unwrap_or("");

    let scheme = match kind {
        DatasourceKind::Postgres => "postgres",
        // SQLx 的 Any 驱动只有 mysql 协议；MariaDB 也走 mysql://
        DatasourceKind::Mysql | DatasourceKind::Mariadb => "mysql",
        DatasourceKind::Sqlite => unreachable!(),
    };
    let mut url = Url::parse(&format!("{scheme}://localhost"))
        .map_err(|e| anyhow!("初始化 {scheme} 连接串失败: {e}"))?;
    url.set_host(Some(host))
        .map_err(|_| anyhow!("主机 `{host}` 不是合法地址"))?;
    if let Some(port) = parts.port {
        url.set_port(Some(
            u16::try_from(port).map_err(|_| anyhow!("端口 {port} 超出范围"))?,
        ))
        .map_err(|_| anyhow!("端口 {port} 不适用于 {scheme}"))?;
    }
    url.set_username(username)
        .map_err(|_| anyhow!("用户名无法写入连接串"))?;
    if !password.is_empty() {
        url.set_password(Some(password))
            .map_err(|_| anyhow!("密码无法写入连接串"))?;
    }
    url.set_path(database);
    Ok(url.to_string())
}

/// 解析完整连接串，回填图形化字段
///
/// 只接受与数据源类型匹配的 scheme；SQLite 把 `sqlite://` 后面的整段当路径。
pub fn parse_url(kind: DatasourceKind, raw: &str) -> anyhow::Result<ConnectionParts> {
    let raw = raw.trim();
    if raw.is_empty() {
        bail!("连接串不能为空");
    }
    if kind == DatasourceKind::Sqlite {
        let path = raw
            .strip_prefix("sqlite://")
            .or_else(|| raw.strip_prefix("sqlite:"))
            .ok_or_else(|| anyhow!("SQLite 连接串必须以 sqlite:// 开头"))?;
        // `?mode=rwc` 是连接选项，不是文件路径的一部分
        let path = path.split('?').next().unwrap_or_default();
        if path.is_empty() {
            bail!("SQLite 文件路径不能为空");
        }
        return Ok(ConnectionParts {
            database_name: Some(path.to_string()),
            ..Default::default()
        });
    }

    let url = Url::parse(raw).map_err(|e| anyhow!("连接串格式不正确: {e}"))?;
    let (expected, accepted): (&str, &[&str]) = match kind {
        DatasourceKind::Postgres => ("postgres", &["postgres", "postgresql"]),
        // 兼容旧数据里手写的 mariadb://；SQLx 的 Any 驱动统一走 mysql://
        DatasourceKind::Mysql => ("mysql", &["mysql"]),
        DatasourceKind::Mariadb => ("mysql", &["mysql", "mariadb"]),
        DatasourceKind::Sqlite => unreachable!(),
    };
    if !accepted.contains(&url.scheme()) {
        bail!(
            "连接串协议 `{}` 与数据源类型 {} 不匹配，应为 {expected}://",
            url.scheme(),
            kind.name_cn()
        );
    }
    let host = url
        .host_str()
        .filter(|host| !host.is_empty())
        .ok_or_else(|| anyhow!("连接串缺少主机"))?
        .to_string();
    let database = decode(url.path().trim_start_matches('/'));
    if database.is_empty() {
        bail!("连接串缺少数据库名");
    }
    let username = decode(url.username());
    if username.is_empty() {
        bail!("连接串缺少用户名（必须使用只读账号）");
    }
    let password = url.password().map(decode).filter(|value| !value.is_empty());

    Ok(ConnectionParts {
        host: Some(host),
        port: Some(
            url.port()
                .map(i32::from)
                .or_else(|| default_port(kind))
                .unwrap_or_default(),
        ),
        database_name: Some(database),
        username: Some(username),
        password,
    })
}

fn required<'a>(value: &'a Option<String>, label: &str) -> anyhow::Result<&'a str> {
    value
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| anyhow!("请填写{label}"))
}

fn decode(raw: &str) -> String {
    percent_decode_str(raw).decode_utf8_lossy().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dic::DatasourceKind;

    #[test]
    fn postgres_round_trip_escapes_password() {
        let parts = ConnectionParts {
            host: Some("db.example.com".into()),
            port: Some(5432),
            database_name: Some("dcc".into()),
            username: Some("readonly".into()),
            password: Some("p@ss/word".into()),
        };
        let url = build_url(DatasourceKind::Postgres, &parts).unwrap();
        assert!(
            url.contains("p%40ss%2Fword"),
            "密码中的特殊字符必须转义: {url}"
        );
        assert_eq!(parse_url(DatasourceKind::Postgres, &url).unwrap(), parts);
    }

    #[test]
    fn postgres_url_without_port_uses_default() {
        let parts = parse_url(
            DatasourceKind::Postgres,
            "postgres://readonly:secret@localhost/dcc",
        )
        .unwrap();
        assert_eq!(parts.port, Some(5432));
        assert_eq!(parts.database_name.as_deref(), Some("dcc"));
    }

    #[test]
    fn postgres_accepts_postgresql_alias() {
        let parts = parse_url(
            DatasourceKind::Postgres,
            "postgresql://readonly:secret@localhost/dcc",
        )
        .unwrap();
        assert_eq!(parts.port, Some(5432));
        assert_eq!(parts.username.as_deref(), Some("readonly"));
    }

    #[test]
    fn mariadb_builds_mysql_scheme() {
        let parts = ConnectionParts {
            host: Some("db".into()),
            port: Some(3306),
            database_name: Some("dcc".into()),
            username: Some("readonly".into()),
            password: Some("secret".into()),
        };
        let url = build_url(DatasourceKind::Mariadb, &parts).unwrap();
        assert!(
            url.starts_with("mysql://"),
            "MariaDB 必须用 mysql 协议: {url}"
        );
        assert_eq!(parse_url(DatasourceKind::Mariadb, &url).unwrap(), parts);
    }

    #[test]
    fn sqlite_round_trip_keeps_path() {
        let parts = ConnectionParts {
            database_name: Some("/data/check.db".into()),
            ..ConnectionParts::default()
        };
        let url = build_url(DatasourceKind::Sqlite, &parts).unwrap();
        assert_eq!(url, "sqlite:///data/check.db?mode=rwc");
        assert_eq!(parse_url(DatasourceKind::Sqlite, &url).unwrap(), parts);
    }
}
