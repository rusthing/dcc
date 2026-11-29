use robotech::macros::dic;
use strum::{AsRefStr, Display, EnumString};

/// 检查项严重程度，对应 `dcc_check_item.severity`。
///
/// 它决定两件事：报警走哪条事件策略（每档一条，级别/队列固定绑定），以及界面
/// 的排序与筛选。值越大越严重，与报警中心 `alarm_alert_level.value` 的方向
/// **相反**（那边 1 最严重），映射集中在 [`Self::alarm_level_code`] 一处。
#[dic(default = Severe)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, AsRefStr, Display, EnumString)]
#[strum(serialize_all = "kebab-case")]
pub enum CheckSeverity {
    /// 一般：可延后处理
    General = 0,
    /// 较重：当天处理
    Major = 1,
    /// 严重：尽快处理
    Severe = 2,
    /// 紧急：立即处理
    Urgent = 3,
}

impl CheckSeverity {
    /// 稳定编码（事件编码后缀、labels、日志）
    pub const fn code(self) -> &'static str {
        match self {
            Self::General => "general",
            Self::Major => "major",
            Self::Severe => "severe",
            Self::Urgent => "urgent",
        }
    }

    /// 界面与报警文案里的中文名
    pub const fn name_cn(self) -> &'static str {
        match self {
            Self::General => "一般",
            Self::Major => "较重",
            Self::Severe => "严重",
            Self::Urgent => "紧急",
        }
    }

    /// 报警中心里对应的共享级别编码（`default_alarm_level` 组，迁移脚本已种好）
    pub const fn alarm_level_code(self) -> &'static str {
        match self {
            Self::General => "default_general",
            Self::Major => "default_major",
            Self::Severe => "default_severe",
            Self::Urgent => "default_urgent",
        }
    }

    /// 全部档位，注册报警策略时按这个顺序遍历
    pub const ALL: [Self; 4] = [Self::General, Self::Major, Self::Severe, Self::Urgent];
}
