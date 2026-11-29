//! # 数据检查中心的业务配置
//!
//! 对应配置文件里的 `[dcc]` 段：计划分组名、扫描任务、报警策略默认参数、
//! 数据源连接串的主密钥。检查规则本身在库里（`dcc_check_item`），这里只放
//! **部署参数**，改它要重启（或走配置中心热更新）。

use jobx_wkr::{JobxExecutorConfig, JobxJobConfig, resolve_job_group_name};
use serde::{Deserialize, Serialize};
use std::time::Duration;

/// 计划分组名称的默认值
pub const DCC_JOB_GROUP_NAME: &str = "数据检查中心";
/// 计划分组备注
pub const DCC_JOB_GROUP_REMARK: &str = "数据检查中心的扫描计划（按检查项周期执行 SQL 判据）";

/// 默认执行器编码（与计划里的 `executor-code` 必须一致）
const SCAN_EXECUTOR_CODE_DEFAULT: &str = "dcc.scan";
/// 默认计划名称
const SCAN_JOB_NAME_DEFAULT: &str = "数据检查扫描";
/// 默认扫描间隔（秒）
///
/// 它只是「多久看一次有没有到点的检查项」，不是检查项自身的周期；30 秒足够
/// 细，也避免把元数据库扫热。
const SCAN_INTERVAL_DEFAULT: Duration = Duration::from_secs(30);
/// 默认计划的 Stream 长度上限（地板的 100，理由同 dbz 健康检查）
const SCAN_STREAM_MAX_LEN_DEFAULT: u32 = 100;
/// 默认单次接收消息的最大数量
const SCAN_MAX_MESSAGES_DEFAULT: usize = 100000;
/// 默认只处理最新一条（积压压缩成一次执行）
const SCAN_LAST_ONLY_DEFAULT: bool = true;
/// 默认单轮并发执行的检查项数
const SCAN_CONCURRENCY_DEFAULT: u32 = 4;
/// 默认运行记录保留天数
const SCAN_RETENTION_DAYS_DEFAULT: u32 = 7;

/// 报警合并窗口默认值（毫秒）
///
/// 必须大于扫描间隔：异常持续时每轮都会上报一次，窗口内合并成一条报警；恢复
/// 后停止上报，窗口到期由报警中心的恢复任务自动销警。90s = 3 个扫描周期，
/// 恢复时延上限 ≈ 90s + 60s（恢复任务粒度）。
const ALARM_MERGE_WINDOW_MS_DEFAULT: u64 = 90_000;
/// 报警重复提醒间隔默认值（毫秒）
const ALARM_REPEAT_INTERVAL_MS_DEFAULT: u64 = 600_000;
/// 事件来源编码默认值
const ALARM_EVENT_SOURCE_CODE_DEFAULT: &str = "dcc";
/// 事件来源名称默认值
const ALARM_EVENT_SOURCE_NAME_DEFAULT: &str = "数据检查";
/// 事件来源备注默认值
const ALARM_EVENT_SOURCE_REMARK_DEFAULT: &str = "数据检查中心的检查项巡检结果";

/// # 数据检查中心业务配置
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct DccConfig {
    /// jobx 计划分组名称；未配置或留空时使用 [`DCC_JOB_GROUP_NAME`]
    #[serde(default = "dcc_job_group_name_default")]
    pub group_name: String,
    /// 扫描任务
    #[serde(default)]
    pub scan: ScanConfig,
    /// 报警默认参数与事件来源
    #[serde(default)]
    pub alarm: DccAlarmConfig,
    /// 安全配置（数据源连接串的主密钥）
    #[serde(default)]
    pub security: SecurityConfig,
}

impl Default for DccConfig {
    fn default() -> Self {
        Self {
            group_name: dcc_job_group_name_default(),
            scan: ScanConfig::default(),
            alarm: DccAlarmConfig::default(),
            security: SecurityConfig::default(),
        }
    }
}

impl DccConfig {
    /// 实际使用的 jobx 计划分组名称
    pub fn job_group_name(&self) -> String {
        resolve_job_group_name(&self.group_name, DCC_JOB_GROUP_NAME)
    }
}

fn dcc_job_group_name_default() -> String {
    DCC_JOB_GROUP_NAME.to_string()
}

/// # 扫描任务配置
///
/// 对应 `[dcc.scan]`。扫描只负责「挑出到点的检查项并发执行」，每个检查项自己
/// 的周期在 `dcc_check_item.interval_ms` 里，所以这里只有计划粒度与并发度。
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct ScanConfig {
    /// 执行器编码
    #[serde(default = "scan_executor_code_default")]
    pub executor_code: String,
    /// 计划配置
    #[serde(default = "scan_job_default")]
    pub job: JobxJobConfig,
    /// 执行器配置
    #[serde(default = "scan_executor_default")]
    pub executor: JobxExecutorConfig,
    /// 单轮并发执行上限
    #[serde(default = "scan_concurrency_default")]
    pub concurrency: u32,
    /// 运行记录保留天数
    #[serde(default = "scan_retention_days_default")]
    pub history_retention_days: u32,
}

impl Default for ScanConfig {
    fn default() -> Self {
        Self {
            executor_code: scan_executor_code_default(),
            job: scan_job_default(),
            executor: scan_executor_default(),
            concurrency: scan_concurrency_default(),
            history_retention_days: scan_retention_days_default(),
        }
    }
}

fn scan_executor_code_default() -> String {
    SCAN_EXECUTOR_CODE_DEFAULT.to_string()
}

fn scan_job_default() -> JobxJobConfig {
    JobxJobConfig::builder()
        .name(SCAN_JOB_NAME_DEFAULT.to_string())
        .executor_code(scan_executor_code_default())
        .interval_duration(Some(SCAN_INTERVAL_DEFAULT))
        .stream_max_len(Some(SCAN_STREAM_MAX_LEN_DEFAULT))
        .build()
}

fn scan_executor_default() -> JobxExecutorConfig {
    JobxExecutorConfig::builder()
        .executor_code(scan_executor_code_default())
        .max_messages(SCAN_MAX_MESSAGES_DEFAULT)
        .last_only(SCAN_LAST_ONLY_DEFAULT)
        .build()
}

fn scan_concurrency_default() -> u32 {
    SCAN_CONCURRENCY_DEFAULT
}

fn scan_retention_days_default() -> u32 {
    SCAN_RETENTION_DAYS_DEFAULT
}

/// # 报警配置
///
/// 事件来源与两档模板默认值在这里；每档严重程度对应一条事件策略，首次启动
/// 时自动登记到报警中心（只补不改）。
#[derive(Debug, Serialize, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct DccAlarmConfig {
    /// 事件来源编码
    #[serde(default = "alarm_event_source_code_default")]
    pub event_source_code: String,
    /// 事件来源名称
    #[serde(default = "alarm_event_source_name_default")]
    pub event_source_name: String,
    /// 事件来源备注
    #[serde(default = "alarm_event_source_remark_default")]
    pub event_source_remark: Option<String>,
    /// 合并窗口（毫秒）
    #[serde(default = "alarm_merge_window_ms_default")]
    pub merge_window_ms: u64,
    /// 重复提醒间隔（毫秒）
    #[serde(default = "alarm_repeat_interval_ms_default")]
    pub repeat_interval_ms: u64,
}

impl Default for DccAlarmConfig {
    fn default() -> Self {
        Self {
            event_source_code: alarm_event_source_code_default(),
            event_source_name: alarm_event_source_name_default(),
            event_source_remark: alarm_event_source_remark_default(),
            merge_window_ms: alarm_merge_window_ms_default(),
            repeat_interval_ms: alarm_repeat_interval_ms_default(),
        }
    }
}

fn alarm_event_source_code_default() -> String {
    ALARM_EVENT_SOURCE_CODE_DEFAULT.to_string()
}

fn alarm_event_source_name_default() -> String {
    ALARM_EVENT_SOURCE_NAME_DEFAULT.to_string()
}

fn alarm_event_source_remark_default() -> Option<String> {
    Some(ALARM_EVENT_SOURCE_REMARK_DEFAULT.to_string())
}

fn alarm_merge_window_ms_default() -> u64 {
    ALARM_MERGE_WINDOW_MS_DEFAULT
}

fn alarm_repeat_interval_ms_default() -> u64 {
    ALARM_REPEAT_INTERVAL_MS_DEFAULT
}

/// # 安全配置
///
/// `datasource-key` 是 AES-256-GCM 的主密钥，32 字节的 base64（44 字符）。
/// 它**只放配置文件**，不进数据库：库被拖走时连接串仍是密文。
#[derive(Debug, Default, Serialize, Deserialize, Clone)]
#[serde(rename_all = "kebab-case")]
pub struct SecurityConfig {
    /// 数据源连接串加密密钥（base64，32 字节）
    #[serde(default)]
    pub datasource_key: String,
}

impl SecurityConfig {
    /// 解析成 32 字节密钥；长度不对直接报错，不静默降级成明文
    pub fn decode_key(&self) -> anyhow::Result<[u8; 32]> {
        use base64::{Engine, engine::general_purpose::STANDARD};
        let bytes = STANDARD
            .decode(self.datasource_key.trim())
            .map_err(|e| anyhow::anyhow!("[dcc.security] datasource-key 不是合法 base64: {e}"))?;
        let len = bytes.len();
        let key: [u8; 32] = bytes.try_into().map_err(|_| {
            anyhow::anyhow!(
                "[dcc.security] datasource-key 必须是 32 字节（base64 后 44 字符），当前 {len} 字节"
            )
        })?;
        Ok(key)
    }
}
