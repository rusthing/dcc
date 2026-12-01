use robotech::macros::dic;
use strum::{AsRefStr, Display, EnumString};

/// 判据类型，对应 `dcc_check_item.expect_kind`。
///
/// 所有判据都只吃**一条只读 SQL 的结果**，但每种类型对结果形态有固定契约，
/// 参数由 [`crate::dic::ExpectRule`] 强类型解析与校验：
///
/// | 类型 | SQL 结果契约 | 参数 |
/// |------|--------------|------|
/// | `exists_none` | 返回异常明细行；0 行正常 | 无 |
/// | `count_range` | 一行一列整数计数 | `{"min":0,"max":5}`（至少一个边界） |
/// | `scalar` | 一行一列值 | `{"op":"eq","value":"1","valueType":"text"}` |
/// | `freshness` | 一行一列 epoch 时间；无行或 NULL 判数据断流 | `{"maxAgeMs":300000,"timeFormat":"epochMs"}` |
/// | `rowset_match` | 一行一列 key 集合 | `{"expectSql":"SELECT ..."}` |
///
/// 约定：需要取值的判据（除 `exists_none` 外）第一列会被自动读取为文本、整数、
/// 小数或布尔；金额等高精度值仍建议显式转文本（PG 用 `::text`、MySQL 用
/// `CAST(... AS CHAR)`）。`exists_none` 只看「有没有返回行」，第一列不是文本也能
/// 正常判定。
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
