//! # 判据求值
//!
//! 五种判据都只吃**只读 SQL 的结果行**。约定第一列能按文本读取：
//! PG 用 `::text`、MySQL 用 `CAST(x AS CHAR)`、SQLite 天然文本。`Any` 驱动不做
//! 跨库类型推断，这条约定让五类判据共用一套取值逻辑。
//!
//! 判据参数在 `dcc_check_item.expect_json` 里：
//!
//! ```json
//! {"min": 0, "max": 5}                    // count-range
//! {"op": "eq", "value": "1"}              // scalar 相等
//! {"min": 10, "max": 20}                  // scalar 区间
//! {"maxAgeMs": 300000}                    // freshness
//! {"expectSql": "SELECT code FROM ..."}   // rowset-match 的另一条 SQL
//! ```

use crate::dic::CheckStatus;
use crate::mo::dcc_check_item::Model as ItemModel;
use serde_json::{Value, json};
use sqlx::{Any, Column, Row};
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

/// # 求值 4 类「单结果集」判据
///
/// `rowset_match` 需要第二条 SQL，走 [`eval_rowset`]，这里会返回错误提示。
///
/// ## 参数
/// * `item` - 检查项行（读 `expect_kind` / `expect_json` / `sample_limit`）
/// * `rows` - 检查 SQL 的结果行
/// * `now_ms` - 当前时间，只给 freshness 用（服务器时钟，不用客户端）
pub fn eval(item: &ItemModel, rows: &[sqlx::any::AnyRow], now_ms: u64) -> anyhow::Result<EvalOutcome> {
    let kind = crate::dic::ExpectKind::from_i16(item.expect_kind)
        .ok_or_else(|| anyhow::anyhow!("未知判据类型: {}", item.expect_kind))?;
    let sample_limit = usize::try_from(item.sample_limit.max(1)).unwrap_or(20);
    let row_count = i64::try_from(rows.len()).unwrap_or(i64::MAX);

    match kind {
        crate::dic::ExpectKind::ExistsNone => {
            let status = if rows.is_empty() {
                CheckStatus::Normal
            } else {
                CheckStatus::Breached
            };
            Ok(EvalOutcome {
                status,
                actual_json: json!({"rowCount": row_count}).to_string(),
                sample_json: sample(rows, sample_limit),
                row_count,
                error: None,
            })
        }
        crate::dic::ExpectKind::CountRange => {
            let value = first_i64(rows)?;
            let params = params_of(item)?;
            let min = params.get("min").and_then(Value::as_i64);
            let max = params.get("max").and_then(Value::as_i64);
            let breached = min.is_some_and(|m| value < m) || max.is_some_and(|m| value > m);
            Ok(EvalOutcome {
                status: if breached {
                    CheckStatus::Breached
                } else {
                    CheckStatus::Normal
                },
                actual_json: json!({"value": value, "min": min, "max": max}).to_string(),
                sample_json: None,
                row_count,
                error: None,
            })
        }
        crate::dic::ExpectKind::Scalar => {
            let raw = first_text(rows)?;
            let params = params_of(item)?;
            let op = params.get("op").and_then(Value::as_str).unwrap_or("eq");
            let expected = params.get("value").and_then(Value::as_str).unwrap_or_default();
            // 区间形态：{"min":..,"max":..}，与相等/不等形态互斥；给了 min/max 就以
            // 区间为准（数值按 i64 比较，非数值参数直接报错，避免静默判成正常）
            let min = params.get("min").and_then(Value::as_i64);
            let max = params.get("max").and_then(Value::as_i64);
            let breached = if min.is_some() || max.is_some() {
                let value = raw
                    .trim()
                    .parse::<i64>()
                    .map_err(|_| anyhow::anyhow!("scalar 区间判据要求 SQL 返回整数，实际为 {raw:?}"))?;
                min.is_some_and(|m| value < m) || max.is_some_and(|m| value > m)
            } else {
                match op {
                    "ne" => raw == expected,
                    _ => raw != expected,
                }
            };
            Ok(EvalOutcome {
                status: if breached {
                    CheckStatus::Breached
                } else {
                    CheckStatus::Normal
                },
                actual_json: json!({"value": raw, "op": op, "expected": expected, "min": min, "max": max})
                    .to_string(),
                sample_json: None,
                row_count,
                error: None,
            })
        }
        crate::dic::ExpectKind::Freshness => {
            // 一行都没有 = 没有任何新鲜数据，直接判异常；当成执行失败会把「数据
            // 断流」误报成「巡检故障」，排查方向完全不同
            if rows.is_empty() {
                let params = params_of(item)?;
                let max_age_ms = params.get("maxAgeMs").and_then(Value::as_i64).unwrap_or(0);
                return Ok(EvalOutcome {
                    status: CheckStatus::Breached,
                    actual_json: json!({"lastMs": null, "ageMs": null, "maxAgeMs": max_age_ms})
                        .to_string(),
                    sample_json: None,
                    row_count,
                    error: None,
                });
            }
            let last_ms = first_i64(rows)?;
            let age_ms = i64::try_from(now_ms).unwrap_or(i64::MAX).saturating_sub(last_ms);
            let params = params_of(item)?;
            let max_age_ms = params.get("maxAgeMs").and_then(Value::as_i64).unwrap_or(0);
            let breached = age_ms > max_age_ms;
            Ok(EvalOutcome {
                status: if breached {
                    CheckStatus::Breached
                } else {
                    CheckStatus::Normal
                },
                actual_json: json!({"lastMs": last_ms, "ageMs": age_ms, "maxAgeMs": max_age_ms})
                    .to_string(),
                sample_json: None,
                row_count,
                error: None,
            })
        }
        crate::dic::ExpectKind::RowsetMatch => Err(anyhow::anyhow!(
            "rowset-match 判据需要两条 SQL，请走 eval_rowset"
        )),
    }
}

/// # 求值「结果集一致」判据
///
/// 两条 SQL 各返回一列 key，按集合比较：缺失、多余都算不符合预期，差集进样本。
/// 不用顺序比较——主键集合的语义是「谁在谁不在」，`ORDER BY` 不是判据的一部分。
pub fn eval_rowset(
    actual_rows: &[sqlx::any::AnyRow],
    expect_rows: &[sqlx::any::AnyRow],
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
        })
        .to_string(),
        sample_json,
        row_count: i64::try_from(actual.len()).unwrap_or(i64::MAX),
        error: None,
    })
}

/// 把 `expect_json` 解析成对象；空/非法 JSON 返回空对象（判据各自用默认值）
pub fn params_of(item: &ItemModel) -> anyhow::Result<Value> {
    let raw = item.expect_json.as_deref().unwrap_or("{}").trim();
    if raw.is_empty() {
        return Ok(json!({}));
    }
    serde_json::from_str(raw).map_err(|e| anyhow::anyhow!("expect_json 不是合法 JSON: {e}"))
}

fn first_text(rows: &[sqlx::any::AnyRow]) -> anyhow::Result<String> {
    let row = rows
        .first()
        .ok_or_else(|| anyhow::anyhow!("检查 SQL 没有返回任何行（判据要求一行一列）"))?;
    row.try_get::<Option<String>, _>(0)
        .map_err(|e| anyhow::anyhow!("第一列不是文本（PG 用 ::text、MySQL 用 CAST(x AS CHAR)）: {e}"))?
        .ok_or_else(|| anyhow::anyhow!("第一列为空"))
}

fn first_i64(rows: &[sqlx::any::AnyRow]) -> anyhow::Result<i64> {
    let raw = first_text(rows)?;
    raw.trim()
        .parse::<i64>()
        .map_err(|e| anyhow::anyhow!("第一列不是整数: `{raw}` ({e})"))
}

fn collect_keys(rows: &[sqlx::any::AnyRow]) -> anyhow::Result<Vec<String>> {
    let mut keys = Vec::with_capacity(rows.len());
    for row in rows {
        let key = row
            .try_get::<Option<String>, _>(0)
            .map_err(|e| anyhow::anyhow!("结果集第一列不是文本: {e}"))?;
        if let Some(key) = key {
            keys.push(key);
        }
    }
    Ok(keys)
}

/// 取前 N 行做样本：每行按列名取「能按文本解码」的值，非文本列记 null。
///
/// 提示：检查 SQL 选可读列（`id::text`、`code`），样本才有意义。
fn sample(rows: &[sqlx::any::AnyRow], limit: usize) -> Option<String> {
    if rows.is_empty() {
        return None;
    }
    let rows: Vec<Value> = rows
        .iter()
        .take(limit)
        .map(|row| {
            let mut map = serde_json::Map::new();
            for (idx, column) in row.columns().iter().enumerate() {
                let value = row
                    .try_get::<Option<String>, _>(idx)
                    .ok()
                    .flatten()
                    .map(Value::String)
                    .unwrap_or(Value::Null);
                map.insert(column.name().to_string(), value);
            }
            Value::Object(map)
        })
        .collect();
    Some(Value::Array(rows).to_string())
}

/// 期望值的可读摘要（进报警 labels 的 `expected`）
pub fn describe_expectation(item: &ItemModel) -> String {
    let kind = crate::dic::ExpectKind::from_i16(item.expect_kind);
    let kind_name = kind.map(|k| k.name_cn()).unwrap_or("未知判据");
    match params_of(item) {
        Ok(params) if params.as_object().is_some_and(|m| !m.is_empty()) => {
            format!("{kind_name} {}", params)
        }
        _ => kind_name.to_string(),
    }
}

/// 结果类型断言用：避免调用方误传 `Vec<AnyRow>` 的别名
pub type AnyRows = Vec<sqlx::any::AnyRow>;

/// 校验第一列可解码为文本；保存/试跑时提前给出可读错误
pub fn ensure_text_column(rows: &[sqlx::any::AnyRow]) -> Result<(), String> {
    if rows.is_empty() {
        return Ok(());
    }
    rows[0]
        .try_get::<Option<String>, _>(0)
        .map(|_| ())
        .map_err(|e| format!("结果第一列不是文本，复杂类型请显式转换（PG ::text / MySQL CAST）: {e}"))
}

/// 断言池类型一致，避免误传 `Any` 之外的 Pool
#[allow(dead_code)]
fn _assert_pool(_: &sqlx::Pool<Any>) {}
