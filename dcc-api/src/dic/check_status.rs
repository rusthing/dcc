use robotech::macros::dic;
use strum::{AsRefStr, Display, EnumString};

/// 检查项的运行状态，对应 `dcc_check_state.status`。
///
/// 只有 `Breached` 与 `Error` 会触发报警；回到 `Normal` 时由本服务向报警中心
/// 上报「条件已恢复」。报警策略是 `auto_recover = false`，窗口到期不会替它销警。
#[dic(default = Normal)]
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, AsRefStr, Display, EnumString)]
#[strum(serialize_all = "kebab-case")]
pub enum CheckStatus {
    /// 符合预期
    Normal = 0,
    /// 数据不符合预期
    Breached = 1,
    /// 检查项执行失败（SQL 报错、连接失败、超时）——巡检本身失效
    Error = 2,
}

impl CheckStatus {
    /// 稳定编码（进 labels、进日志）
    pub const fn code(self) -> &'static str {
        match self {
            Self::Normal => "normal",
            Self::Breached => "breached",
            Self::Error => "error",
        }
    }

    /// 界面与报警文案里的中文名
    pub const fn name_cn(self) -> &'static str {
        match self {
            Self::Normal => "正常",
            Self::Breached => "不符合预期",
            Self::Error => "执行失败",
        }
    }

    /// 是否是需要报警的状态
    pub const fn is_alarming(self) -> bool {
        matches!(self, Self::Breached | Self::Error)
    }
}
