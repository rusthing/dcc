//! # 判据求值
//!
//! 判据参数先由 [`crate::dic::ExpectRule`] 解析成强类型对象，再对 SQL 结果行
//! 求值。这里不再使用「取不到参数就用默认值」的兜底：缺参、类型不匹配、字段
//! 拼错都应在保存时被拒绝；运行期遇到历史脏配置会明确落为「执行失败」，而不是
//! 静默判成正常。
//!
//! 各判据的 SQL 结果契约：
//!
//! - `exists_none`：返回异常明细行，0 行正常；不要求第一列是文本
//! - `count_range`：严格一行一列整数计数
//! - `scalar`：严格一行一列值；比较时再按文本 / 十进制数字解释
//! - `freshness`：严格一行一列 epoch 时间；0 行或结果为 NULL 都按「数据断流」判异常
//! - `rowset_match`：两条 SQL 各返回一列 key，按集合比较
//!
//! 除 `exists_none` 外，多行或多列都直接判执行失败并给出行/列数，避免「悄悄
//! 只看第一行」造成一条永远正常的假规则。

use crate::dic::{CheckStatus, ExpectKind, ExpectRule, TimeFormat};
use crate::mo::dcc_check_item::Model as ItemModel;
use crate::utils::datasource_pool::DsRow;
use serde_json::json;
use std::collections::HashSet;

/// 一次判据求值的结果
pub struct EvalOutcome {
    /// 正常 / 不符合预期
    pub status: CheckStatus,
    /// 实际值（JSON 文本，进状态表与报警 labels）
    pub actual_json: String,
    /// 命中样本（JSON 文本，最多 `sample_limit` 行）
    pub sample_json: Option<String>,
    /// 结果行数
    pub row_count: i64,
    /// 执行失败原因（仅 `Error` 状态有值）
    pub error: Option<String>,
}

impl EvalOutcome {
    /// 错误文本（没有错误时给一句兜底，避免模板里出现空值）
    pub fn error_text(&self) -> String {
        self.error
            .clone()
            .unwrap_or_else(|| "未知执行错误".to_string())
    }
}

/// # 从检查项行解析判据
pub fn rule_of_item(item: &ItemModel) -> anyhow::Result<ExpectRule> {
    let kind = ExpectKind::from_i16(item.expect_kind)
        .ok_or_else(|| anyhow::anyhow!("未知判据类型: {}", item.expect_kind))?;
    ExpectRule::parse(kind, item.expect_json.as_deref())
        .map_err(|error| anyhow::anyhow!("判据参数无效：{error}"))
}

/// # 按已解析的规则求值
///
/// 扫描与试跑共用这一份判定逻辑，避免「试跑正常、定时扫描却判错」的漂移。
pub fn eval_rule(
    rule: &ExpectRule,
    rows: &[DsRow],
    now_ms: u64,
    sample_limit: usize,
) -> anyhow::Result<EvalOutcome> {
    let row_count = i64::try_from(rows.len()).unwrap_or(i64::MAX);

    match rule {
        ExpectRule::ExistsNone => {
            let status = if rows.is_empty() {
                CheckStatus::Normal
            } else {
                CheckStatus::Breached
            };
            Ok(EvalOutcome {
                status,
                actual_json: json!({ "rowCount": row_count }).to_string(),
                sample_json: sample(rows, sample_limit),
                row_count,
                error: None,
            })
        }
        ExpectRule::CountRange { min, max } => {
            let value = first_i64(rows, "计数区间")?;
            let breached = min.is_some_and(|min| value < min) || max.is_some_and(|max| value > max);
            Ok(EvalOutcome {
                status: if breached {
                    CheckStatus::Breached
                } else {
                    CheckStatus::Normal
                },
                actual_json: json!({
                    "value": value,
                    "min": min,
                    "max": max,
                    // 报警模板用 rowCount 展示「实际数量」；count-range 的实际数量
                    // 是 SQL 返回的计数，不是结果集行数（结果集永远只有 1 行）
                    "rowCount": value,
                })
                .to_string(),
                sample_json: None,
                row_count,
                error: None,
            })
        }
        ExpectRule::Scalar { .. } => {
            let raw = first_text(rows, "单值比较")?;
            let satisfied = rule
                .scalar_satisfied(&raw)
                .map_err(|error| anyhow::anyhow!("判据无法比较：{error}"))?;
            Ok(EvalOutcome {
                status: if satisfied {
                    CheckStatus::Normal
                } else {
                    CheckStatus::Breached
                },
                actual_json: json!({
                    "value": raw,
                    "expected": rule.describe(),
                    "rowCount": row_count,
                })
                .to_string(),
                sample_json: None,
                row_count,
                error: None,
            })
        }
        ExpectRule::Freshness {
            max_age_ms,
            time_format,
        } => {
            // 一行都没有 = 没有任何新鲜数据，直接判异常；当成执行失败会把「数据
            // 断流」误报成「巡检故障」，排查方向完全不同。聚合 SQL 在空表上通常
            // 返回一行 NULL（max() 的结果），同样按「没有数据」处理。
            if rows.is_empty() {
                return Ok(freshness_no_data(*max_age_ms, *time_format, row_count));
            }
            let value = first_i64_optional(rows, "数据新鲜度")?;
            let Some(value) = value else {
                return Ok(freshness_no_data(*max_age_ms, *time_format, row_count));
            };
            let last_ms = normalize_epoch_ms(value, *time_format)?;
            let age_ms = i64::try_from(now_ms)
                .unwrap_or(i64::MAX)
                .saturating_sub(last_ms);
            let breached = age_ms > *max_age_ms;
            Ok(EvalOutcome {
                status: if breached {
                    CheckStatus::Breached
                } else {
                    CheckStatus::Normal
                },
                actual_json: json!({
                    "lastMs": last_ms,
                    "ageMs": age_ms,
                    "maxAgeMs": max_age_ms,
                    "timeFormat": time_format.code(),
                    "rowCount": row_count,
                })
                .to_string(),
                sample_json: None,
                row_count,
                error: None,
            })
        }
        ExpectRule::RowsetMatch { .. } => Err(anyhow::anyhow!(
            "rowset-match 判据需要两条 SQL，请走 eval_rowset"
        )),
    }
}

/// # 求值「结果集一致」判据
///
/// 两条 SQL 各返回一列 key，按集合比较：缺失、多余都算不符合预期，差集进样本。
/// 不用顺序比较——主键集合的语义是「谁在谁不在」，`ORDER BY` 不是判据的一部分。
pub fn eval_rowset(
    actual_rows: &[DsRow],
    expect_rows: &[DsRow],
    sample_limit: usize,
) -> anyhow::Result<EvalOutcome> {
    let actual = collect_keys(actual_rows)?;
    let expected = collect_keys(expect_rows)?;
    let actual_set: HashSet<&String> = actual.iter().collect();
    let expected_set: HashSet<&String> = expected.iter().collect();

    let missing: Vec<&String> = expected_set.difference(&actual_set).copied().collect();
    let extra: Vec<&String> = actual_set.difference(&expected_set).copied().collect();

    let status = if missing.is_empty() && extra.is_empty() {
        CheckStatus::Normal
    } else {
        CheckStatus::Breached
    };

    let take = sample_limit.max(1);
    let sample_json = Some(
        json!({
            "missing": missing.iter().take(take).collect::<Vec<_>>(),
            "extra": extra.iter().take(take).collect::<Vec<_>>(),
        })
        .to_string(),
    );

    Ok(EvalOutcome {
        status,
        actual_json: json!({
            "actualCount": actual.len(),
            "expectedCount": expected.len(),
            "missingCount": missing.len(),
            "extraCount": extra.len(),
            "rowCount": actual.len(),
        })
        .to_string(),
        sample_json,
        row_count: i64::try_from(actual.len()).unwrap_or(i64::MAX),
        error: None,
    })
}

fn freshness_no_data(max_age_ms: i64, time_format: TimeFormat, row_count: i64) -> EvalOutcome {
    EvalOutcome {
        status: CheckStatus::Breached,
        actual_json: json!({
            "lastMs": null,
            "ageMs": null,
            "maxAgeMs": max_age_ms,
            "timeFormat": time_format.code(),
            "rowCount": 0,
        })
        .to_string(),
        sample_json: None,
        row_count,
        error: None,
    }
}

fn first_text(rows: &[DsRow], what: &str) -> anyhow::Result<String> {
    first_text_optional(rows, what)?.ok_or_else(|| anyhow::anyhow!("{what}判据的第一列为空"))
}

fn first_text_optional(rows: &[DsRow], what: &str) -> anyhow::Result<Option<String>> {
    if rows.len() != 1 {
        return Err(anyhow::anyhow!(
            "{what}判据要求 SQL 返回一行一列，实际返回 {} 行",
            rows.len()
        ));
    }
    let row = &rows[0];
    if row.column_count() != 1 {
        return Err(anyhow::anyhow!(
            "{what}判据要求 SQL 返回一行一列，实际返回 {} 列",
            row.column_count()
        ));
    }
    cell_text(row, 0, what)
}

/// 把结果列读成文本：建池时已按「文本 → 整数 → 浮点 → 布尔」归一化，这里
/// 只负责转成字符串；NULL/复杂类型返回错误，避免悄悄判成正常。
fn cell_text(row: &DsRow, idx: usize, what: &str) -> anyhow::Result<Option<String>> {
    if row.is_unsupported(idx) {
        return Err(anyhow::anyhow!(
            "{what}判据的第一列无法按文本或数值读取；复杂类型请显式转换（PG ::text / MySQL CAST）"
        ));
    }
    Ok(row.cell_text(idx))
}

fn first_i64(rows: &[DsRow], what: &str) -> anyhow::Result<i64> {
    first_i64_optional(rows, what)?.ok_or_else(|| anyhow::anyhow!("{what}判据的第一列为空"))
}

fn first_i64_optional(rows: &[DsRow], what: &str) -> anyhow::Result<Option<i64>> {
    match first_text_optional(rows, what)? {
        None => Ok(None),
        Some(raw) => raw
            .trim()
            .parse::<i64>()
            .map(Some)
            .map_err(|e| anyhow::anyhow!("{what}判据要求第一列是整数: `{raw}` ({e})")),
    }
}

fn normalize_epoch_ms(value: i64, format: TimeFormat) -> anyhow::Result<i64> {
    match format {
        TimeFormat::EpochMs => Ok(value),
        TimeFormat::EpochSec => value
            .checked_mul(1000)
            .ok_or_else(|| anyhow::anyhow!("秒时间戳 {value} 换算成毫秒时溢出")),
    }
}

fn collect_keys(rows: &[DsRow]) -> anyhow::Result<Vec<String>> {
    let mut keys = Vec::with_capacity(rows.len());
    for row in rows {
        if row.column_count() != 1 {
            return Err(anyhow::anyhow!(
                "结果集一致判据要求每条 SQL 只返回一列 key，实际返回 {} 列",
                row.column_count()
            ));
        }
        let key = cell_text(row, 0, "结果集一致")?;
        if let Some(key) = key {
            keys.push(key);
        }
    }
    Ok(keys)
}

/// 取前 N 行做样本：优先按文本显示，其次按整数 / 浮点 / 布尔显示。
///
/// `sqlx::Any` 不会把整数列自动转成文本；如果只尝试 `String`，`select *` 的
/// 样本会全变成 null，运营看不出哪条数据异常。这里按常见标量类型逐个尝试，
/// 仅当所有类型都解不开时才记 null。
fn sample(rows: &[DsRow], limit: usize) -> Option<String> {
    if rows.is_empty() {
        return None;
    }
    let rows: Vec<serde_json::Value> = rows
        .iter()
        .take(limit)
        .map(|row| {
            let mut map = serde_json::Map::new();
            for (idx, column) in row.columns.iter().enumerate() {
                map.insert(column.clone(), row.cell_value(idx));
            }
            serde_json::Value::Object(map)
        })
        .collect();
    Some(serde_json::Value::Array(rows).to_string())
}

/// 期望值的可读摘要（进报警 labels 的 `expected`）
pub fn describe_expectation(item: &ItemModel) -> String {
    match rule_of_item(item) {
        Ok(rule) => rule.describe(),
        Err(error) => format!("判据参数无效（{error}）"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    async fn sqlite_pool() -> sqlx::AnyPool {
        sqlx::any::install_default_drivers();
        sqlx::any::AnyPoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .expect("sqlite 内存库")
    }

    async fn rows(pool: &sqlx::AnyPool, sql: &str) -> Vec<DsRow> {
        sqlx::query(sqlx::AssertSqlSafe(sql.to_string()))
            .fetch_all(pool)
            .await
            .unwrap_or_else(|e| panic!("执行 `{sql}` 失败: {e}"))
            .into_iter()
            .map(DsRow::from)
            .collect()
    }

    /// 回归：`exists-none` 的 SQL 可以只返回整数列（例如 `select 1`）。
    /// 旧实现要求第一列可解码为文本，有异常行时反而会落成「执行失败」。
    #[tokio::test]
    async fn exists_none_accepts_non_text_first_column() {
        let pool = sqlite_pool().await;
        let rows = rows(&pool, "select 1 as flag").await;
        let outcome = eval_rule(&ExpectRule::ExistsNone, &rows, 0, 20).unwrap();
        assert!(matches!(outcome.status, CheckStatus::Breached));
        assert!(outcome.error.is_none());
        let sample = outcome.sample_json.unwrap();
        assert!(sample.contains("flag"), "样本应包含列名: {sample}");
        assert_ne!(sample, r#"[{"flag":null}]"#, "整数样本不能全变成 null");
    }

    #[tokio::test]
    async fn exists_none_empty_result_is_normal() {
        let pool = sqlite_pool().await;
        let rows = rows(&pool, "select 1 as flag where 1 = 0").await;
        let outcome = eval_rule(&ExpectRule::ExistsNone, &rows, 0, 20).unwrap();
        assert!(matches!(outcome.status, CheckStatus::Normal));
    }

    #[tokio::test]
    async fn single_value_rules_require_exactly_one_column() {
        let pool = sqlite_pool().await;
        let rows = rows(&pool, "select 1 as a, 2 as b").await;
        let rule = ExpectRule::parse(
            ExpectKind::Scalar,
            Some(r#"{"op":"eq","value":"1","valueType":"text"}"#),
        )
        .unwrap();
        let error = eval_rule(&rule, &rows, 0, 20)
            .err()
            .expect("应当报错")
            .to_string();
        assert!(error.contains("2 列"), "错误应指出多列: {error}");
    }

    #[tokio::test]
    async fn single_value_rules_require_exactly_one_row() {
        let pool = sqlite_pool().await;
        let rows = rows(&pool, "select 1 union all select 2").await;
        let rule = ExpectRule::parse(
            ExpectKind::Scalar,
            Some(r#"{"op":"eq","value":"1","valueType":"text"}"#),
        )
        .unwrap();
        let error = eval_rule(&rule, &rows, 0, 20)
            .err()
            .expect("应当报错")
            .to_string();
        assert!(error.contains("2 行"), "错误应指出多行: {error}");
    }

    #[tokio::test]
    async fn freshness_null_is_data_break_not_error() {
        let pool = sqlite_pool().await;
        let rows = rows(&pool, "select null").await;
        let rule = ExpectRule::parse(ExpectKind::Freshness, Some(r#"{"maxAgeMs":1000}"#)).unwrap();
        let outcome = eval_rule(&rule, &rows, 1_700_000_000_000, 20).unwrap();
        assert!(matches!(outcome.status, CheckStatus::Breached));
        assert!(outcome.error.is_none());
    }

    #[tokio::test]
    async fn freshness_epoch_seconds_are_normalized() {
        let pool = sqlite_pool().await;
        let rows = rows(&pool, "select 1700000000").await;
        let rule = ExpectRule::parse(
            ExpectKind::Freshness,
            Some(r#"{"maxAgeMs":1000,"timeFormat":"epochSec"}"#),
        )
        .unwrap();
        let outcome = eval_rule(&rule, &rows, 1_700_000_000_000, 20).unwrap();
        assert!(matches!(outcome.status, CheckStatus::Normal));
        assert!(outcome.actual_json.contains("\"lastMs\":1700000000000"));
    }
}
