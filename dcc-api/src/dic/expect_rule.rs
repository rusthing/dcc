//! # 判据的强类型定义
//!
//! `expect_kind` + `expect_json` 是「判据类型 + 参数」的经典组合，但参数一旦
//! 是自由文本，就会出现三类顽疾：键名写错、缺必填项、与类型不匹配。前两类让
//! 检查永远正常（配了等于没配），后一类让检查永远执行失败，排查成本都很高。
//!
//! 这里把参数收拢成一个**可解析、可校验、可规范化**的规则对象：
//!
//! - 保存前由服务端解析，解析不过直接 400，不允许落库；
//! - 解析通过后回写**规范 JSON**，历史里 camelCase / snake_case 的别名、缺省
//!   字段都在这一步统一；
//! - 扫描时只认已经校验过的规则对象，不再用「取不到就默认」的兜底值。
//!
//! 每条规则的 SQL 结果契约没有变（除 `exists_none` 外严格一行一列，值会按
//! 文本 / 整数 / 小数 / 布尔读取），但五个类型的参数各自有明确结构，`parse`
//! 会逐项校验。

use crate::dic::ExpectKind;
use serde_json::{Map, Value, json};
use std::cmp::Ordering;

/// 期望值的比较类型
///
/// `Text` 按去首尾空白后的字符串比较；`Number` 按十进制精确比较（不经过
/// `f64`，避免金额、长整数在阈值附近误判）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ValueType {
    /// 文本比较
    Text,
    /// 数字比较
    Number,
}

impl ValueType {
    /// 稳定编码（JSON 与报警文案共用）
    pub const fn code(self) -> &'static str {
        match self {
            Self::Text => "text",
            Self::Number => "number",
        }
    }

    /// 中文名
    pub const fn name_cn(self) -> &'static str {
        match self {
            Self::Text => "文本",
            Self::Number => "数字",
        }
    }
}

/// 单值比较的操作符
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CompareOp {
    /// 等于
    Eq,
    /// 不等于
    Ne,
    /// 大于
    Gt,
    /// 大于等于
    Gte,
    /// 小于
    Lt,
    /// 小于等于
    Lte,
    /// 区间（含端点）
    Between,
}

impl CompareOp {
    /// 稳定编码
    pub const fn code(self) -> &'static str {
        match self {
            Self::Eq => "eq",
            Self::Ne => "ne",
            Self::Gt => "gt",
            Self::Gte => "gte",
            Self::Lt => "lt",
            Self::Lte => "lte",
            Self::Between => "between",
        }
    }

    /// 中文名
    pub const fn name_cn(self) -> &'static str {
        match self {
            Self::Eq => "等于",
            Self::Ne => "不等于",
            Self::Gt => "大于",
            Self::Gte => "大于等于",
            Self::Lt => "小于",
            Self::Lte => "小于等于",
            Self::Between => "区间",
        }
    }

    /// 符号（报警文案用）
    pub const fn symbol(self) -> &'static str {
        match self {
            Self::Eq => "=",
            Self::Ne => "≠",
            Self::Gt => ">",
            Self::Gte => "≥",
            Self::Lt => "<",
            Self::Lte => "≤",
            Self::Between => "∈",
        }
    }

    /// 是否要求按数字比较
    pub const fn requires_number(self) -> bool {
        matches!(self, Self::Gt | Self::Gte | Self::Lt | Self::Lte)
    }

    fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "eq" | "=" | "==" => Ok(Self::Eq),
            "ne" | "!=" | "<>" => Ok(Self::Ne),
            "gt" | ">" => Ok(Self::Gt),
            "gte" | ">=" => Ok(Self::Gte),
            "lt" | "<" => Ok(Self::Lt),
            "lte" | "<=" => Ok(Self::Lte),
            "between" | "range" => Ok(Self::Between),
            other => Err(format!("未知比较操作 `{other}`")),
        }
    }
}

/// 新鲜度判据的时间单位
///
/// 只接受 epoch 时间，不接受 `YYYY-MM-DD HH:MM:SS` 这类文本：文本时间必须带
/// 时区才能算「距今」，而业务库里的时间列大多不带，服务端猜时区只会制造争议。
/// 数据库里的 `timestamp` 列请用 SQL 转成 epoch（图形生成会自动处理）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TimeFormat {
    /// 毫秒时间戳
    EpochMs,
    /// 秒时间戳
    EpochSec,
}

impl TimeFormat {
    /// 稳定编码
    pub const fn code(self) -> &'static str {
        match self {
            Self::EpochMs => "epochMs",
            Self::EpochSec => "epochSec",
        }
    }

    /// 中文名
    pub const fn name_cn(self) -> &'static str {
        match self {
            Self::EpochMs => "毫秒时间戳",
            Self::EpochSec => "秒时间戳",
        }
    }

    fn parse(raw: &str) -> Result<Self, String> {
        match raw.trim() {
            "" => Ok(Self::EpochMs),
            "epochMs" | "epoch_ms" | "ms" => Ok(Self::EpochMs),
            "epochSec" | "epoch_sec" | "s" => Ok(Self::EpochSec),
            other => Err(format!(
                "未知时间单位 `{other}`（只支持 epochMs / epochSec）"
            )),
        }
    }
}

/// # 一条检查项的判据
///
/// 判据只描述「SQL 的结果要满足什么」，不负责执行 SQL；SQL 的返回形态由各
/// 变体上的文档说明固定，保存与试跑时会按它校验。
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExpectRule {
    /// 不应存在：SQL 返回异常明细，0 行正常，有行即异常
    ExistsNone,
    /// 计数区间：SQL 返回一行一列的整数计数
    CountRange {
        /// 下限（含），空表示不限
        min: Option<i64>,
        /// 上限（含），空表示不限
        max: Option<i64>,
    },
    /// 单值比较：SQL 返回一行一列的值
    Scalar {
        /// 比较操作
        op: CompareOp,
        /// 比较类型
        value_type: ValueType,
        /// 等于/不等于/大小比较的期望值
        value: Option<String>,
        /// 区间下限（含）
        min: Option<String>,
        /// 区间上限（含）
        max: Option<String>,
    },
    /// 数据新鲜度：SQL 返回一行一列的 epoch 时间，按「距今不超过」判定
    Freshness {
        /// 最大允许年龄（毫秒）
        max_age_ms: i64,
        /// 时间单位
        time_format: TimeFormat,
    },
    /// 结果集一致：两条 SQL 各返回一列 key，按集合比较
    RowsetMatch {
        /// 对比 SQL（只读）
        expect_sql: String,
    },
}

impl ExpectRule {
    /// # 从库里存的 `expect_kind` + `expect_json` 解析并校验
    ///
    /// 兼容历史参数写法（`maxAgeMs` / `expectSql` / 旧版 scalar 区间），但输出
    /// 一律是规范结构。任何一项不合法都返回可直接展示给用户的中文原因。
    pub fn parse(kind: ExpectKind, raw: Option<&str>) -> Result<Self, String> {
        let text = raw.unwrap_or("").trim();
        let value: Value = if text.is_empty() || text == "null" {
            json!({})
        } else {
            serde_json::from_str(text).map_err(|e| format!("判据参数不是合法 JSON：{e}"))?
        };
        let map = value
            .as_object()
            .ok_or_else(|| format!("「{}」的判据参数必须是 JSON 对象", kind.name_cn()))?;

        match kind {
            ExpectKind::ExistsNone => {
                ensure_unknown(map, &[], kind)?;
                Ok(Self::ExistsNone)
            }
            ExpectKind::CountRange => {
                ensure_unknown(map, &["min", "max"], kind)?;
                let min = optional_i64(map, &["min"], "min")?;
                let max = optional_i64(map, &["max"], "max")?;
                if min.is_none() && max.is_none() {
                    return Err(
                        "计数区间至少填一个边界（min 或 max），否则检查永远为正常".to_string()
                    );
                }
                if let (Some(min), Some(max)) = (min, max)
                    && min > max
                {
                    return Err(format!("计数区间下限 {min} 大于上限 {max}"));
                }
                Ok(Self::CountRange { min, max })
            }
            ExpectKind::Scalar => parse_scalar(map),
            ExpectKind::Freshness => {
                ensure_unknown(
                    map,
                    &["maxAgeMs", "max_age_ms", "timeFormat", "time_format"],
                    kind,
                )?;
                let max_age_ms = optional_i64(map, &["maxAgeMs", "max_age_ms"], "maxAgeMs")?
                    .ok_or_else(|| "数据新鲜度必须填写 maxAgeMs".to_string())?;
                if max_age_ms <= 0 {
                    return Err("maxAgeMs 必须大于 0".to_string());
                }
                let time_format = optional_str(map, &["timeFormat", "time_format"], "timeFormat")?
                    .as_deref()
                    .map(TimeFormat::parse)
                    .transpose()?
                    .unwrap_or(TimeFormat::EpochMs);
                Ok(Self::Freshness {
                    max_age_ms,
                    time_format,
                })
            }
            ExpectKind::RowsetMatch => {
                ensure_unknown(map, &["expectSql", "expect_sql"], kind)?;
                let expect_sql = optional_str(map, &["expectSql", "expect_sql"], "expectSql")?
                    .map(|sql| sql.trim().to_string())
                    .filter(|sql| !sql.is_empty())
                    .ok_or_else(|| "结果集一致必须填写对比 SQL（expectSql）".to_string())?;
                Ok(Self::RowsetMatch { expect_sql })
            }
        }
    }

    /// # 规范 JSON
    ///
    /// 保存前写回 `expect_json`，让同一条规则只有一种线上写法。`exists-none`
    /// 不需要参数，返回 `None`。
    pub fn to_json(&self) -> Option<String> {
        match self {
            Self::ExistsNone => None,
            Self::CountRange { min, max } => {
                let mut map = Map::new();
                if let Some(min) = min {
                    map.insert("min".to_string(), json!(min));
                }
                if let Some(max) = max {
                    map.insert("max".to_string(), json!(max));
                }
                Some(Value::Object(map).to_string())
            }
            Self::Scalar {
                op,
                value_type,
                value,
                min,
                max,
            } => {
                let mut map = Map::new();
                map.insert("op".to_string(), json!(op.code()));
                map.insert("valueType".to_string(), json!(value_type.code()));
                if let Some(value) = value {
                    map.insert("value".to_string(), json!(value));
                }
                if let Some(min) = min {
                    map.insert("min".to_string(), json!(min));
                }
                if let Some(max) = max {
                    map.insert("max".to_string(), json!(max));
                }
                Some(Value::Object(map).to_string())
            }
            Self::Freshness {
                max_age_ms,
                time_format,
            } => Some(
                json!({
                    "maxAgeMs": max_age_ms,
                    "timeFormat": time_format.code(),
                })
                .to_string(),
            ),
            Self::RowsetMatch { expect_sql } => {
                Some(json!({ "expectSql": expect_sql }).to_string())
            }
        }
    }

    /// # 报警文案里的「期望」
    ///
    /// 报警内容模板直接引用它，避免把原始 JSON 丢进报警标题。
    pub fn describe(&self) -> String {
        match self {
            Self::ExistsNone => "结果应为 0 行".to_string(),
            Self::CountRange { min, max } => match (min, max) {
                (Some(min), Some(max)) => format!("结果计数在 {min} ~ {max} 之间"),
                (Some(min), None) => format!("结果计数 ≥ {min}"),
                (None, Some(max)) => format!("结果计数 ≤ {max}"),
                (None, None) => "结果计数不限".to_string(),
            },
            Self::Scalar {
                op,
                value_type,
                value,
                min,
                max,
            } => {
                if *op == CompareOp::Between {
                    let min = min.as_deref().unwrap_or("-∞");
                    let max = max.as_deref().unwrap_or("+∞");
                    format!("值在 [{min}, {max}] 内（{}比较）", value_type.name_cn())
                } else {
                    format!(
                        "值 {} {}（{}比较）",
                        op.symbol(),
                        value.as_deref().unwrap_or("<空>"),
                        value_type.name_cn()
                    )
                }
            }
            Self::Freshness {
                max_age_ms,
                time_format,
            } => format!("最新时间距今 ≤ {max_age_ms}ms（{}）", time_format.name_cn()),
            Self::RowsetMatch { .. } => "结果集与对比 SQL 完全一致".to_string(),
        }
    }

    /// # 单值判据是否满足
    ///
    /// `raw` 是 SQL 第一列的文本值。文本按 trim 后比较；数字按十进制精确比较。
    /// 判据类型为其他变体时返回错误，避免调用方传错。
    pub fn scalar_satisfied(&self, raw: &str) -> Result<bool, String> {
        let Self::Scalar {
            op,
            value_type,
            value,
            min,
            max,
        } = self
        else {
            return Err("当前判据不是单值比较".to_string());
        };
        let actual = raw.trim();
        match op {
            CompareOp::Between => {
                if *value_type != ValueType::Number {
                    return Err("区间比较只支持数字".to_string());
                }
                let low_ok = match min {
                    Some(min) => compare_decimal(actual, min)? != Ordering::Less,
                    None => true,
                };
                let high_ok = match max {
                    Some(max) => compare_decimal(actual, max)? != Ordering::Greater,
                    None => true,
                };
                Ok(low_ok && high_ok)
            }
            CompareOp::Eq | CompareOp::Ne if *value_type == ValueType::Text => {
                let expected = value.as_deref().unwrap_or_default().trim();
                let equal = actual == expected;
                Ok(if *op == CompareOp::Eq { equal } else { !equal })
            }
            _ => {
                if *value_type != ValueType::Number {
                    return Err(format!(
                        "{}比较只支持数字，请把判据值的比较类型改成「数字」",
                        op.name_cn()
                    ));
                }
                let expected = value.as_deref().ok_or_else(|| "缺少比较值".to_string())?;
                let ordering = compare_decimal(actual, expected)?;
                Ok(match op {
                    CompareOp::Eq => ordering == Ordering::Equal,
                    CompareOp::Ne => ordering != Ordering::Equal,
                    CompareOp::Gt => ordering == Ordering::Greater,
                    CompareOp::Gte => ordering != Ordering::Less,
                    CompareOp::Lt => ordering == Ordering::Less,
                    CompareOp::Lte => ordering != Ordering::Greater,
                    CompareOp::Between => unreachable!(),
                })
            }
        }
    }
}

/// # 十进制文本比较
///
/// 不经过浮点数：按符号、整数位、小数位逐位比较，支持任意长度的十进制小数
/// （只受数据库返回值长度限制）。空串、非法字符、指数形式都返回错误。
pub fn compare_decimal(left: &str, right: &str) -> Result<Ordering, String> {
    let left = DecimalText::parse(left)?;
    let right = DecimalText::parse(right)?;
    Ok(left.cmp(&right))
}

/// # 校验一个值能否按十进制解析
pub fn ensure_decimal(value: &str, field: &str) -> Result<(), String> {
    DecimalText::parse(value)
        .map(|_| ())
        .map_err(|e| format!("{field} 不是合法数字：{e}"))
}

/// 规范化后的十进制数
#[derive(Debug, Clone, PartialEq, Eq)]
struct DecimalText {
    negative: bool,
    /// 去掉前导零的整数部分，至少是 "0"
    int: String,
    /// 去掉尾随零的小数部分
    frac: String,
}

impl DecimalText {
    fn parse(raw: &str) -> Result<Self, String> {
        let text = raw.trim();
        if text.is_empty() {
            return Err("值为空".to_string());
        }
        let (negative, body) = match text.strip_prefix('-') {
            Some(rest) => (true, rest),
            None => (false, text.strip_prefix('+').unwrap_or(text)),
        };
        if body.is_empty() {
            return Err("只有符号".to_string());
        }
        let mut parts = body.split('.');
        let int_raw = parts.next().unwrap_or_default();
        let frac_raw = parts.next().unwrap_or_default();
        if parts.next().is_some() {
            return Err("包含多个小数点".to_string());
        }
        if int_raw.is_empty() && frac_raw.is_empty() {
            return Err("没有数字".to_string());
        }
        if !int_raw.chars().all(|ch| ch.is_ascii_digit())
            || !frac_raw.chars().all(|ch| ch.is_ascii_digit())
        {
            return Err("只能包含数字、小数点和正负号".to_string());
        }
        let int = int_raw.trim_start_matches('0');
        let int = if int.is_empty() {
            "0".to_string()
        } else {
            int.to_string()
        };
        let frac = frac_raw.trim_end_matches('0').to_string();
        let negative = negative && !(int == "0" && frac.is_empty());
        Ok(Self {
            negative,
            int,
            frac,
        })
    }

    fn cmp(&self, other: &Self) -> Ordering {
        if self.negative != other.negative {
            return if self.negative {
                Ordering::Less
            } else {
                Ordering::Greater
            };
        }
        let magnitude = self.cmp_abs(other);
        if self.negative {
            magnitude.reverse()
        } else {
            magnitude
        }
    }

    fn cmp_abs(&self, other: &Self) -> Ordering {
        match self.int.len().cmp(&other.int.len()) {
            Ordering::Equal => {}
            ordering => return ordering,
        }
        match self.int.cmp(&other.int) {
            Ordering::Equal => {}
            ordering => return ordering,
        }
        let max_frac = self.frac.len().max(other.frac.len());
        for index in 0..max_frac {
            let left = self.frac.as_bytes().get(index).copied().unwrap_or(b'0');
            let right = other.frac.as_bytes().get(index).copied().unwrap_or(b'0');
            match left.cmp(&right) {
                Ordering::Equal => {}
                ordering => return ordering,
            }
        }
        Ordering::Equal
    }
}

/// 只允许已知字段，拼错的键直接报错，避免「多写一个字段就被忽略」
fn ensure_unknown(
    map: &Map<String, Value>,
    allowed: &[&str],
    kind: ExpectKind,
) -> Result<(), String> {
    for key in map.keys() {
        if !allowed.contains(&key.as_str()) {
            return Err(format!(
                "「{}」的判据参数不支持字段 `{key}`（可用字段：{}）",
                kind.name_cn(),
                if allowed.is_empty() {
                    "无".to_string()
                } else {
                    allowed.join(" / ")
                }
            ));
        }
    }
    Ok(())
}

fn first_value<'a>(map: &'a Map<String, Value>, names: &[&str]) -> Option<&'a Value> {
    names.iter().find_map(|name| map.get(*name))
}

fn optional_str(
    map: &Map<String, Value>,
    names: &[&str],
    field: &str,
) -> Result<Option<String>, String> {
    match first_value(map, names) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(value)) => Ok(Some(value.clone())),
        Some(Value::Number(value)) => Ok(Some(value.to_string())),
        Some(_) => Err(format!("{field} 必须是字符串或数字")),
    }
}

fn optional_i64(
    map: &Map<String, Value>,
    names: &[&str],
    field: &str,
) -> Result<Option<i64>, String> {
    match first_value(map, names) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::Number(value)) => value
            .as_i64()
            .map(Some)
            .ok_or_else(|| format!("{field} 必须是整数")),
        Some(Value::String(value)) => value
            .trim()
            .parse::<i64>()
            .map(Some)
            .map_err(|e| format!("{field} 必须是整数: {e}")),
        Some(_) => Err(format!("{field} 必须是整数")),
    }
}

fn parse_scalar(map: &Map<String, Value>) -> Result<ExpectRule, String> {
    ensure_unknown(
        map,
        &["op", "value", "min", "max", "valueType", "value_type"],
        ExpectKind::Scalar,
    )?;

    let has_bounds = map.contains_key("min") || map.contains_key("max");
    let op = match optional_str(map, &["op"], "op")? {
        Some(raw) => CompareOp::parse(&raw)?,
        None if has_bounds => CompareOp::Between,
        None => return Err("单值比较必须填写 op（等于/不等于/大于/…/区间）".to_string()),
    };
    let value_type = match optional_str(map, &["valueType", "value_type"], "valueType")? {
        Some(raw) => parse_value_type(&raw)?,
        // 旧版只有 min/max 的区间写法没有类型字段，按数字处理
        None if op == CompareOp::Between => ValueType::Number,
        None => ValueType::Text,
    };

    if op == CompareOp::Between {
        if value_type != ValueType::Number {
            return Err("区间比较只支持数字".to_string());
        }
        if map.contains_key("value") {
            return Err("区间比较请填 min / max，不要填 value".to_string());
        }
        let min = optional_str(map, &["min"], "min")?
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        let max = optional_str(map, &["max"], "max")?
            .map(|value| value.trim().to_string())
            .filter(|value| !value.is_empty());
        if min.is_none() && max.is_none() {
            return Err("区间至少填一个边界（min 或 max）".to_string());
        }
        if let Some(min) = min.as_deref() {
            ensure_decimal(min, "区间下限")?;
        }
        if let Some(max) = max.as_deref() {
            ensure_decimal(max, "区间上限")?;
        }
        if let (Some(min), Some(max)) = (min.as_deref(), max.as_deref())
            && compare_decimal(min, max)? == Ordering::Greater
        {
            return Err(format!("区间下限 {min} 大于上限 {max}"));
        }
        return Ok(ExpectRule::Scalar {
            op,
            value_type,
            value: None,
            min,
            max,
        });
    }

    if map.contains_key("min") || map.contains_key("max") {
        return Err(format!(
            "{}比较不能填 min / max；区间请把 op 设为 between",
            op.name_cn()
        ));
    }
    let value = optional_str(map, &["value"], "value")?
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| format!("{}比较必须填写 value", op.name_cn()))?;
    if op.requires_number() && value_type != ValueType::Number {
        return Err(format!(
            "{}比较只支持数字，请把比较类型改成「数字」",
            op.name_cn()
        ));
    }
    if value_type == ValueType::Number {
        ensure_decimal(&value, "期望值")?;
    }

    Ok(ExpectRule::Scalar {
        op,
        value_type,
        value: Some(value),
        min: None,
        max: None,
    })
}

fn parse_value_type(raw: &str) -> Result<ValueType, String> {
    match raw.trim() {
        "text" | "string" | "文本" => Ok(ValueType::Text),
        "number" | "numeric" | "数字" => Ok(ValueType::Number),
        other => Err(format!("未知比较类型 `{other}`（只支持 text / number）")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn count_range_requires_a_bound() {
        assert!(ExpectRule::parse(ExpectKind::CountRange, Some("{}")).is_err());
        assert!(ExpectRule::parse(ExpectKind::CountRange, Some(r#"{"min":5,"max":1}"#)).is_err());
        assert!(ExpectRule::parse(ExpectKind::CountRange, Some(r#"{"min":0}"#)).is_ok());
    }

    #[test]
    fn scalar_supports_comparisons_and_legacy_range() {
        let rule = ExpectRule::parse(
            ExpectKind::Scalar,
            Some(r#"{"op":"gte","value":"0.05","valueType":"number"}"#),
        )
        .unwrap();
        assert!(rule.scalar_satisfied("0.050").unwrap());
        assert!(!rule.scalar_satisfied("0.049").unwrap());

        let legacy = ExpectRule::parse(ExpectKind::Scalar, Some(r#"{"min":10,"max":20}"#)).unwrap();
        assert!(legacy.scalar_satisfied("10").unwrap());
        assert!(!legacy.scalar_satisfied("21").unwrap());
    }

    #[test]
    fn scalar_ordering_requires_number() {
        assert!(
            ExpectRule::parse(
                ExpectKind::Scalar,
                Some(r#"{"op":"gt","value":"10","valueType":"text"}"#)
            )
            .is_err()
        );
    }

    #[test]
    fn text_compare_trims_and_supports_ne() {
        let rule = ExpectRule::parse(
            ExpectKind::Scalar,
            Some(r#"{"op":"ne","value":"OK","valueType":"text"}"#),
        )
        .unwrap();
        assert!(!rule.scalar_satisfied(" OK ").unwrap());
        assert!(rule.scalar_satisfied("BAD").unwrap());
    }

    #[test]
    fn decimal_compare_is_exact() {
        assert_eq!(compare_decimal("0.10", "0.1").unwrap(), Ordering::Equal);
        assert_eq!(compare_decimal("-2", "-1").unwrap(), Ordering::Less);
        assert_eq!(
            compare_decimal("999999999999999999999999", "999999999999999999999998").unwrap(),
            Ordering::Greater
        );
        assert_eq!(compare_decimal("0.000", "-0").unwrap(), Ordering::Equal);
    }

    #[test]
    fn freshness_accepts_legacy_and_new_keys() {
        let legacy =
            ExpectRule::parse(ExpectKind::Freshness, Some(r#"{"maxAgeMs":300000}"#)).unwrap();
        assert_eq!(legacy.describe(), "最新时间距今 ≤ 300000ms（毫秒时间戳）");

        let seconds = ExpectRule::parse(
            ExpectKind::Freshness,
            Some(r#"{"max_age_ms":300000,"time_format":"epochSec"}"#),
        )
        .unwrap();
        assert!(matches!(
            seconds,
            ExpectRule::Freshness {
                time_format: TimeFormat::EpochSec,
                ..
            }
        ));
    }

    #[test]
    fn unknown_keys_are_rejected() {
        assert!(ExpectRule::parse(ExpectKind::CountRange, Some(r#"{"mni":1}"#)).is_err());
        assert!(ExpectRule::parse(ExpectKind::ExistsNone, Some(r#"{"min":0}"#)).is_err());
    }

    #[test]
    fn canonical_json_round_trips() {
        let rule = ExpectRule::parse(
            ExpectKind::Scalar,
            Some(r#"{"op":"between","min":"1","max":"2.5","valueType":"number"}"#),
        )
        .unwrap();
        let json = rule.to_json().unwrap();
        let again = ExpectRule::parse(ExpectKind::Scalar, Some(&json)).unwrap();
        assert_eq!(rule, again);
    }
}
