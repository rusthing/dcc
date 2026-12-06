//! # 检查 SQL 的只读守卫
//!
//! 检查项 SQL 允许运营在线编辑，所以「只读」不能只靠数据源账号：保存前先做
//! 第一道输入拦截，执行时再用方言对应的只读事务兜底（双保险）。
//!
//! 规则保持克制——不做完整的 SQL 解析（没有方言感知的解析器，误判比漏判更
//! 影响运营）。这里拦的是最常见、也最危险的四类：
//!
//! 1. 必须以单条 `SELECT` / `WITH` 开头；
//! 2. 不允许分号（末尾一个可容忍），避免多语句；
//! 3. 不允许写/DDL 关键字出现在**非引号区域**，包括 `SELECT ... INTO` 建表；
//! 4. 不允许 `INTO OUTFILE` / `LOAD DATA` 这类导出/导入。
//!
//! 字符串不按反斜杠转义处理：PostgreSQL 标准字符串里反斜杠只是普通字符，
//! 按转义跳过会把 `'; drop table ...` 吞进字符串里。MySQL 下可能因此误拒几条
//! 合法 SQL，但守卫宁可误拒，也不能把写操作放过去。

/// # 校验检查 SQL 是否只读
///
/// ## 返回值
/// - `Ok(())`：看起来是单条只读查询；
/// - `Err(msg)`：具体原因，直接给到保存接口的 400。
pub fn ensure_read_only(sql: &str) -> Result<(), String> {
    let trimmed = strip_leading_comments(sql).trim();
    if trimmed.is_empty() {
        return Err("检查 SQL 不能为空".to_string());
    }

    // 去掉末尾一个分号后再检查是否还有分号（多语句）。先抹掉字符串与注释，
    // 保证「分号在引号里」与「关键字在引号里」用的是同一套解析结果。
    let body = trimmed.strip_suffix(';').unwrap_or(trimmed).trim_end();
    let lower = strip_strings_and_comments(body).to_lowercase();
    if lower.contains(';') {
        return Err("检查 SQL 只允许单条语句，不允许分号分隔的多语句".to_string());
    }
    let first = lower
        .split_whitespace()
        .next()
        .unwrap_or_default()
        .trim_start_matches('(');
    if first != "select" && first != "with" {
        return Err(format!(
            "检查 SQL 只允许 SELECT / WITH 开头的只读查询，当前以 `{first}` 开头"
        ));
    }

    const FORBIDDEN: &[&str] = &[
        " insert ", " update ", " delete ", " merge ", " drop ", " create ", " alter ", " truncate ",
        " grant ", " revoke ", " copy ", " call ", " execute ", " into ", " load data ",
    ];
    let padded = format!(" {lower} ");
    for keyword in FORBIDDEN {
        if padded.contains(keyword) {
            return Err(format!(
                "检查 SQL 含写操作/DDL 关键字 `{}`，检查项只允许只读查询",
                keyword.trim()
            ));
        }
    }

    Ok(())
}

/// 跳过开头的空白与 `--` / `/* */` 注释
fn strip_leading_comments(sql: &str) -> &str {
    let mut rest = sql.trim_start();
    loop {
        if let Some(after) = rest.strip_prefix("--") {
            rest = after
                .split_once('\n')
                .map(|(_, tail)| tail)
                .unwrap_or_default()
                .trim_start();
            continue;
        }
        if let Some(after) = rest.strip_prefix("/*") {
            rest = after
                .split_once("*/")
                .map(|(_, tail)| tail)
                .unwrap_or_default()
                .trim_start();
            continue;
        }
        return rest;
    }
}

/// 把字符串字面量与注释抹成空格，避免关键字误判（`where note = 'please delete'`）
fn strip_strings_and_comments(sql: &str) -> String {
    let mut out = String::with_capacity(sql.len());
    let mut chars = sql.chars().peekable();
    let mut quote: Option<char> = None;
    while let Some(ch) = chars.next() {
        match quote {
            Some(q) => {
                // 反斜杠不转义：按 PostgreSQL 标准字符串解释，MySQL 下宁可误拒
                if ch == q {
                    quote = None;
                }
                out.push(' ');
            }
            None => {
                if ch == '\'' || ch == '"' || ch == '`' {
                    quote = Some(ch);
                    out.push(' ');
                } else if ch == '-' && chars.peek() == Some(&'-') {
                    for c in chars.by_ref() {
                        if c == '\n' {
                            out.push('\n');
                            break;
                        }
                    }
                } else if ch == '/' && chars.peek() == Some(&'*') {
                    chars.next();
                    while let Some(c) = chars.next() {
                        if c == '*' && chars.peek() == Some(&'/') {
                            chars.next();
                            break;
                        }
                    }
                    out.push(' ');
                } else {
                    out.push(ch);
                }
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_plain_select() {
        assert!(ensure_read_only("select count(*) from t").is_ok());
        assert!(ensure_read_only("WITH x AS (SELECT 1) SELECT * FROM x;").is_ok());
    }

    #[test]
    fn rejects_write_statements() {
        assert!(ensure_read_only("update t set a=1").is_err());
        assert!(ensure_read_only("select 1; delete from t").is_err());
        // 行锁子句会占住业务库的行，不是只读语义，必须拒绝
        assert!(ensure_read_only("select * from t for update").is_err());
    }

    #[test]
    fn keywords_in_literals_do_not_false_positive() {
        assert!(ensure_read_only("select * from t where note = 'please delete it'").is_ok());
        assert!(ensure_read_only("-- drop table\nselect 1").is_ok());
    }

    #[test]
    fn rejects_outfile_and_load_data() {
        assert!(ensure_read_only("select * from t into outfile '/tmp/a'").is_err());
        assert!(ensure_read_only("load data infile '/tmp/a' into table t").is_err());
    }

    #[test]
    fn rejects_select_into_table() {
        assert!(ensure_read_only("select * into t from x").is_err());
        assert!(ensure_read_only("select 1 into @v").is_err());
    }

    #[test]
    fn backslash_is_not_an_escape_in_guard() {
        // PostgreSQL 标准字符串里反斜杠是普通字符；不能把它当转义吞掉后面的分号
        assert!(ensure_read_only("select 'a\\'; drop table t; --' as x").is_err());
    }
}
