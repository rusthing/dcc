use robotech::macros::dic;
use strum::{AsRefStr, Display, EnumString};

/// 判据类型，对应 `dcc_check_item.expect_kind`。
///
/// 所有判据都只吃**一条只读 SQL 的结果**，具体参数在 `expect_json` 里：
///
/// | 类型 | SQL 形态 | expect_json |
/// |------|----------|-------------|
/// | `exists_none` | 返回「坏行」 | 无（空行 = 正常） |
/// | `count_range` | 返回一行一列计数 | `{"min":0,"max":5}` |
/// | `scalar` | 返回一行一列文本 | `{"op":"eq","value":"1"}` 或 `{"min":..,"max":..}` |
/// | `freshness` | 返回一行一列毫秒时间戳 | `{"maxAgeMs":300000}` |
/// | `rowset_match` | 返回一行一列 key 集合 | `{"expectSql":"SELECT ..."}`，差集即样本 |
///
/// 约定：SQL 的第一列必须能按文本读取（PG 用 `::text`、MySQL 用 `CAST(... AS CHAR)`）。
/// `Any` 驱动不做跨库类型推断，复杂类型一律要求显式转换，这条会写进编写规范。
#[dic(default = ExistsNone)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, AsRefStr, Display, EnumString)]
#[strum(serialize_all = "kebab-case")]
pub enum ExpectKind {
    /// 期望 0 行；有行即异常（孤儿、重复、越界数据）
    ExistsNone = 0,
    /// 计数落在区间内
    CountRange = 1,
    /// 单值相等 / 区间
    Scalar = 2,
    /// 数据新鲜度（最新时间戳距今不超过阈值）
    Freshness = 3,
    /// 两条 SQL 的 key 集合必须一致
    RowsetMatch = 4,
}

impl ExpectKind {
    /// 稳定编码
    pub const fn code(self) -> &'static str {
        match self {
            Self::ExistsNone => "exists-none",
            Self::CountRange => "count-range",
            Self::Scalar => "scalar",
            Self::Freshness => "freshness",
            Self::RowsetMatch => "rowset-match",
        }
    }

    /// 界面与报警文案里的中文名
    pub const fn name_cn(self) -> &'static str {
        match self {
            Self::ExistsNone => "不应存在",
            Self::CountRange => "计数区间",
            Self::Scalar => "单值比对",
            Self::Freshness => "数据新鲜度",
            Self::RowsetMatch => "结果集一致",
        }
    }
}
