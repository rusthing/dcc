//! # 报警接入
//!
//! 检查中心不自己发通知：报警中心（alarm-svr）负责合并、级别、模板渲染，消息
//! 中心负责投递。这里只做两件事：
//!
//! 1. **启动登记**：事件来源 + 两条策略（数据不符合预期 / 执行失败），只补不改
//!    （模板与窗口是运营数据）。数据不符合预期只登记 **一条** 策略：四档严重
//!    程度不是四个事件，而是同一事件按级别路由——策略的级别与队列都留空，改由
//!    级别规则把每个级别接到对应队列，触发时再按检查项严重程度把级别带上去；
//! 2. **每轮上报**：异常持续期间，每轮用最新的扫描时刻重报一次——合并窗口内
//!    合并成一条报警，这是「续命」；数据恢复后不再上报，窗口到期由报警中心的
//!    恢复任务自动销警。**恢复没有独立接口，也不需要**。
//!
//! 为什么不主动调「恢复」：报警中心的 `alarm/alert/*` 动作是给人用的（确认/
//! 忽略/处理），机器侧只有「上报事件」这一个入口；靠窗口到期销警是这套架构
//! 里唯一不会制造假恢复语义的做法。

use crate::config::DccAlarmConfig;
use crate::dic::{CheckSeverity, CheckStatus};
use crate::mo::dcc_check_item::Model as ItemModel;
use crate::mo::dcc_datasource::Entity as DsEntity;
use crate::utils::expect_utils::describe_expectation;
use alarm_api::dto::{
    AlarmAlertLevelQueryDto, AlarmEventPolicyAddDto, AlarmEventPolicyAddWithRulesDto,
    AlarmEventPolicyQueryDto, AlarmEventSourceAddDto, AlarmEventSourceQueryDto,
    AlarmEventTriggerDto, AlarmMessageQueueQueryDto, AlarmPolicyLevelRuleOverrideDto,
};
use alarm_api_client::{
    AlarmAlertLevelApiClient, AlarmEventPolicyApiClient, AlarmEventSourceApiClient,
    AlarmMessageQueueApiClient, get_alarm_api_client,
};
use robotech::api::{RO_CODE_WARNING_DUPLICATE_KEY, U64};
use robotech::cst::user_id_cst::SYS_OPERATOR_USER_ID;
use robotech::db::get_db_conn;
use std::collections::HashMap;
use std::sync::OnceLock;
use tracing::{info, warn};
use wheel_rs::time_utils::now_ms;

/// 数据不符合预期的事件编码
///
/// 只有这一个：严重程度不再拼进事件编码，改由上报时 `alert_level_id` 带上，
/// 队列由该策略下的级别规则逐级路由。
pub const BREACH_EVENT_CODE: &str = "dcc.check.breach";
/// 检查项执行失败的事件编码
pub const ERROR_EVENT_CODE: &str = "dcc.check.error";

/// 严重程度 → 报警级别 ID
///
/// `setup` 时按共享级别解析一次并存下来：`send` 在扫描轮次里是热路径，不能每
/// 次都去报警中心查级别。级别是迁移脚本种好的静态配置，进程生命周期内不会变。
static LEVEL_IDS: OnceLock<HashMap<CheckSeverity, u64>> = OnceLock::new();

/// # 数据检查的报警工具
pub struct DccAlarmUtils;

impl DccAlarmUtils {
    /// # 启动时把事件来源与策略登记到报警中心
    ///
    /// 必须在 web 启动之前完成：策略没登记，对应事件的报警就会被报警中心
    /// 以「未注册」拒收，且只有日志里能看出来。
    pub async fn setup(config: &DccAlarmConfig) -> anyhow::Result<()> {
        let client = get_alarm_api_client()
            .map_err(|e| anyhow::anyhow!("未配置 `[api.alarm]`，报警无法登记: {e}"))?;

        let event_source_id = register_event_source(&client.event_source, config).await?;

        // 数据不符合预期：一条事件策略 + 四条级别规则。四档严重程度共用同一套
        // 模板、同一个合并窗口，区别只在级别（进而决定队列），没有必要拆成四个
        // 事件编码——那样运营要在报警中心维护四份一模一样的配置。
        let mut level_ids = HashMap::with_capacity(CheckSeverity::ALL.len());
        let mut level_rules = Vec::with_capacity(CheckSeverity::ALL.len());
        let mut level_group_id = None;
        for severity in CheckSeverity::ALL {
            let level = query_alert_level(&client.alert_level, severity.alarm_level_code())
                .await?
                .ok_or_else(|| {
                    anyhow::anyhow!(
                        "报警中心缺少共享级别 `{}`（迁移脚本应当已经种好，先检查 alarm 的 init-data）",
                        severity.alarm_level_code()
                    )
                })?;
            match level_group_id {
                None => level_group_id = Some(level.alert_level_group_id.0),
                Some(group_id) if group_id == level.alert_level_group_id.0 => {}
                Some(group_id) => anyhow::bail!(
                    "四档严重程度映射到了不同的报警级别分组（{group_id} / {}），级别规则无法覆盖",
                    level.alert_level_group_id.0
                ),
            }
            let queue_code = format!("msg.publish.alarm.{}", level.value);
            let queue_id = query_message_queue(&client.message_queue, &queue_code)
                .await?
                .ok_or_else(|| anyhow::anyhow!("报警中心缺少消息队列 `{queue_code}`"))?;

            level_ids.insert(severity, level.id.0);
            level_rules.push(AlarmPolicyLevelRuleOverrideDto {
                level_id: level.id.0,
                message_queue_id: queue_id,
            });
        }
        let level_group_id =
            level_group_id.ok_or_else(|| anyhow::anyhow!("四档严重程度一个级别都没解析出来"))?;

        register_event_policy_with_rules(
            &client.event_policy,
            PolicySpec {
                event_code: BREACH_EVENT_CODE.to_string(),
                name: "数据检查异常".to_string(),
                title_template: "数据检查异常：{{checkName}}".to_string(),
                content_template: BREACH_CONTENT_TEMPLATE.to_string(),
                remark: Some(
                    "数据检查中心：同一事件按检查项严重程度分四档级别，队列按级别规则路由"
                        .to_string(),
                ),
            },
            config,
            event_source_id,
            level_group_id,
            level_rules,
        )
        .await?;

        // 存起来给 send 用；重复 setup（测试里重入）时保留第一次的结果即可
        let _ = LEVEL_IDS.set(level_ids);

        // 执行失败单独一条：级别固定「严重」，文案说明是巡检自身失效
        let severe = query_alert_level(
            &client.alert_level,
            CheckSeverity::Severe.alarm_level_code(),
        )
        .await?
        .ok_or_else(|| anyhow::anyhow!("报警中心缺少共享级别 default_severe"))?;
        let queue_code = format!("msg.publish.alarm.{}", severe.value);
        let queue_id = query_message_queue(&client.message_queue, &queue_code)
            .await?
            .ok_or_else(|| anyhow::anyhow!("报警中心缺少消息队列 `{queue_code}`"))?;
        register_event_policy(
            &client.event_policy,
            PolicySpec {
                event_code: ERROR_EVENT_CODE.to_string(),
                name: "数据检查执行失败".to_string(),
                title_template: "数据检查执行失败：{{checkName}}".to_string(),
                content_template: ERROR_CONTENT_TEMPLATE.to_string(),
                remark: Some(
                    "数据检查中心：检查项本身跑不起来（SQL 报错/连接失败/超时），巡检已失效，必须人工处理"
                        .to_string(),
                ),
            },
            config,
            event_source_id,
            severe.alert_level_group_id.0,
            severe.id.0,
            queue_id,
        )
        .await?;

        info!(
            "数据检查的报警事件已登记: source={}, 1 条异常事件（4 档级别规则）+ 1 条执行失败",
            config.event_source_code
        );
        Ok(())
    }

    /// # 上报一次检查结果
    ///
    /// 只有 `Breached` / `Error` 会走到这里；`Normal` 不调用（停止上报就是恢复）。
    ///
    /// ## 参数
    /// * `item` - 检查项（取 id/code/name/severity/silence_until_ms）
    /// * `status` - 本次状态
    /// * `actual` - 实际值 JSON 文本
    /// * `sample` - 样本 JSON 文本
    /// * `row_count` - 结果行数
    /// * `error` - 执行失败时的错误信息
    pub async fn send(
        item: &ItemModel,
        status: CheckStatus,
        actual: &str,
        sample: Option<&str>,
        row_count: i64,
        error: Option<&str>,
    ) -> anyhow::Result<()> {
        let Ok(client) = get_alarm_api_client() else {
            return Ok(());
        };
        let severity = CheckSeverity::from_i16(item.severity).unwrap_or_default();
        let (event_code, alert_level_id) = match status {
            CheckStatus::Breached => {
                // 级别随检查项严重程度走：策略本身不固定级别，队列由级别规则决定
                let Some(level_id) = LEVEL_IDS.get().and_then(|ids| ids.get(&severity)).copied()
                else {
                    warn!(
                        item = item.code.as_str(),
                        "报警级别缓存缺失（setup 未成功？），跳过本轮异常上报"
                    );
                    return Ok(());
                };
                (BREACH_EVENT_CODE.to_string(), Some(level_id))
            }
            // 执行失败的策略固定「严重」级别，不需要覆盖
            CheckStatus::Error => (ERROR_EVENT_CODE.to_string(), None),
            CheckStatus::Normal => return Ok(()),
        };
        let now = now_ms();
        let silenced = item
            .silence_until_ms
            .is_some_and(|until| i64::try_from(now).unwrap_or(i64::MAX) < until);
        let datasource_name = match get_db_conn() {
            Ok(db) => DsEntity::find_by_id(item.datasource_id)
                .one(db.as_ref())
                .await
                .ok()
                .flatten()
                .map(|ds| ds.name),
            Err(_) => None,
        };

        let dto = AlarmEventTriggerDto {
            event_code,
            business_id: u64::try_from(item.id).unwrap_or(0),
            // 每轮新值：同一轮的重投才会被幂等键吞掉；持续异常靠合并窗口合并成一条
            trigger_ms: now,
            labels: labels_of(
                item,
                datasource_name.as_deref(),
                severity,
                status,
                actual,
                sample,
                row_count,
                error,
            ),
            annotations: HashMap::new(),
            title: None,
            content: None,
            alert_level_id,
            notify: Some(true),
            silent: Some(silenced),
            ..Default::default()
        };

        let ro = client.alert.trigger(&dto, SYS_OPERATOR_USER_ID).await?;
        if ro.is_ok() {
            info!(
                "数据检查报警已上报: item={}, status={}, silent={silenced}, alert_id={:?}",
                item.code,
                status.code(),
                ro.extra.as_ref().map(|vo| vo.id.0)
            );
        } else {
            warn!("数据检查报警被报警中心拒绝（策略未登记？先看启动日志里的 setup 结果）: {ro:?}");
        }
        Ok(())
    }
}

/// 数据不符合预期的内容模板
const BREACH_CONTENT_TEMPLATE: &str = "检查项 {{checkName}}（{{checkCode}}）在数据源 {{datasourceName}} 上不符合预期：\
期望 {{expected}}，实际 {{actual}}，结果行数 {{rowCount}}；样本 {{sample}}。\
恢复后本期报警自动结束（合并窗口到期销警）。";

/// 执行失败的内容模板
const ERROR_CONTENT_TEMPLATE: &str = "检查项 {{checkName}}（{{checkCode}}）在数据源 {{datasourceName}} 上执行失败：\
{{errorMsg}}。检查本身已失效，期间的数据状态未知。";

/// 一条事件策略的静态部分
struct PolicySpec {
    event_code: String,
    name: String,
    title_template: String,
    content_template: String,
    remark: Option<String>,
}

/// # 拼 labels（模板变量 + 指纹）
fn labels_of(
    item: &ItemModel,
    datasource_name: Option<&str>,
    severity: CheckSeverity,
    status: CheckStatus,
    actual: &str,
    sample: Option<&str>,
    row_count: i64,
    error: Option<&str>,
) -> HashMap<String, String> {
    let mut labels = HashMap::with_capacity(16);
    labels.insert("checkCode".to_string(), item.code.clone());
    labels.insert("checkName".to_string(), item.name.clone());
    labels.insert("checkId".to_string(), item.id.to_string());
    labels.insert(
        "datasourceName".to_string(),
        datasource_name
            .map(str::to_string)
            .unwrap_or_else(|| format!("数据源 #{}", item.datasource_id)),
    );
    labels.insert("severity".to_string(), severity.code().to_string());
    labels.insert("severityName".to_string(), severity.name_cn().to_string());
    labels.insert("status".to_string(), status.code().to_string());
    labels.insert("statusName".to_string(), status.name_cn().to_string());
    labels.insert("expected".to_string(), describe_expectation(item));
    labels.insert("actual".to_string(), truncate(actual, 500));
    labels.insert("rowCount".to_string(), row_count.to_string());
    labels.insert(
        "sample".to_string(),
        truncate(sample.unwrap_or("<无样本>"), 500),
    );
    labels.insert("errorMsg".to_string(), truncate(error.unwrap_or(""), 500));
    labels.insert("lastRunMs".to_string(), now_ms().to_string());
    labels
}

/// 按字符截断，避免把报警载荷撑爆
fn truncate(raw: &str, max_chars: usize) -> String {
    if raw.chars().count() <= max_chars {
        return raw.to_string();
    }
    let mut out: String = raw.chars().take(max_chars).collect();
    out.push('…');
    out
}

/// # 登记事件来源（存在即复用）
async fn register_event_source(
    api_client: &AlarmEventSourceApiClient,
    config: &DccAlarmConfig,
) -> anyhow::Result<u64> {
    if let Some(id) = find_event_source(
        api_client,
        &config.event_source_code,
        &config.event_source_name,
    )
    .await?
    {
        info!("事件来源已登记，复用: {}", config.event_source_code);
        return Ok(id);
    }

    let add_dto = AlarmEventSourceAddDto {
        code: Some(config.event_source_code.clone()),
        name: Some(config.event_source_name.clone()),
        remark: Some(config.event_source_remark.clone()),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };

    match api_client.add(&add_dto).await {
        Ok(ro) if ro.is_ok() => ro.extra.map(|vo| vo.id.0).ok_or_else(|| {
            anyhow::anyhow!("事件来源 {} 登记后未返回记录", config.event_source_code)
        }),
        Ok(ro) if ro.is_warn_code(RO_CODE_WARNING_DUPLICATE_KEY) => find_event_source(
            api_client,
            &config.event_source_code,
            &config.event_source_name,
        )
        .await?
        .ok_or_else(|| {
            anyhow::anyhow!(
                "事件来源 {} 已登记但按编码和名称都查不到记录",
                config.event_source_code
            )
        }),
        Ok(ro) => anyhow::bail!("事件来源 {} 登记失败: {ro:?}", config.event_source_code),
        Err(e) => anyhow::bail!("事件来源 {} 登记失败: {e:?}", config.event_source_code),
    }
}

/// # 按编码查报警级别（共享级别，迁移脚本已种好，只读）
async fn query_alert_level(
    api_client: &AlarmAlertLevelApiClient,
    code: &str,
) -> anyhow::Result<Option<alarm_api::vo::AlarmAlertLevelVo>> {
    let ro = api_client
        .get_by_query_dto(
            &AlarmAlertLevelQueryDto {
                code: Some(code.to_string()),
                ..Default::default()
            },
            SYS_OPERATOR_USER_ID,
        )
        .await
        .map_err(|e| anyhow::anyhow!("查询报警级别 {code} 失败: {e:?}"))?;
    Ok(ro.extra)
}

/// # 按编码查报警消息队列（迁移脚本已种好，只读）
async fn query_message_queue(
    api_client: &AlarmMessageQueueApiClient,
    code: &str,
) -> anyhow::Result<Option<u64>> {
    let ro = api_client
        .get_by_query_dto(
            &AlarmMessageQueueQueryDto {
                code: Some(code.to_string()),
                ..Default::default()
            },
            SYS_OPERATOR_USER_ID,
        )
        .await
        .map_err(|e| anyhow::anyhow!("查询报警消息队列 {code} 失败: {e:?}"))?;
    Ok(ro.extra.map(|vo| vo.id.0))
}

/// # 登记一条事件策略（已存在则跳过）
///
/// **只补不改**：模板、窗口、提醒间隔、启用状态都是运营在报警中心维护的数据，
/// 服务重启不应该把它们覆盖回默认值。
async fn register_event_policy(
    api_client: &AlarmEventPolicyApiClient,
    spec: PolicySpec,
    config: &DccAlarmConfig,
    event_source_id: u64,
    level_group_id: u64,
    alert_level_id: u64,
    message_queue_id: u64,
) -> anyhow::Result<()> {
    if find_policy(api_client, &spec.event_code, &spec.name)
        .await?
        .is_some()
    {
        info!("事件策略已登记，跳过: {}", spec.event_code);
        return Ok(());
    }

    let add_dto = AlarmEventPolicyAddDto {
        event_code: Some(spec.event_code.clone()),
        name: Some(spec.name.clone()),
        finger_print_labels: Some(Some("checkCode".to_string())),
        title_template: Some(Some(spec.title_template)),
        content_template: Some(Some(spec.content_template)),
        event_source_id: Some(U64(event_source_id)),
        level_group_id: Some(U64(level_group_id)),
        alert_level_id: Some(Some(U64(alert_level_id))),
        message_queue_id: Some(Some(U64(message_queue_id))),
        repeat_interval_ms: Some(Some(U64(config.repeat_interval_ms))),
        merge_window_ms: Some(Some(U64(config.merge_window_ms))),
        debounce_count: Some(Some(U64(0))),
        debounce_window_ms: Some(None),
        // 恢复靠窗口到期，必须开启自动恢复
        auto_recover: Some(true),
        remark: Some(spec.remark.clone()),
        enabled: Some(true),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };

    match api_client.add(&add_dto).await {
        Ok(ro) if ro.is_ok() => Ok(()),
        Ok(ro) if ro.is_warn_code(RO_CODE_WARNING_DUPLICATE_KEY) => {
            warn!(
                "事件策略 {} 并发登记撞唯一键，按已存在处理",
                spec.event_code
            );
            Ok(())
        }
        Ok(ro) => anyhow::bail!("事件策略 {} 登记失败: {ro:?}", spec.event_code),
        Err(e) => anyhow::bail!("事件策略 {} 登记失败: {e:?}", spec.event_code),
    }
}

/// # 登记一条「级别规则路由」事件策略（已存在则跳过）
///
/// 与 [`register_event_policy`] 的差别只在级别配置方式：这里策略的级别与队列
/// 都留空，级别由上报方给、队列由 `level_rules` 逐级决定。策略与规则必须一次
/// 提交——报警中心要求规则恰好覆盖分组下的全部级别，分两步写会在这中间被
/// 校验拦下（「级别与队列都为空时必须至少有一条级别规则」）。
async fn register_event_policy_with_rules(
    api_client: &AlarmEventPolicyApiClient,
    spec: PolicySpec,
    config: &DccAlarmConfig,
    event_source_id: u64,
    level_group_id: u64,
    level_rules: Vec<AlarmPolicyLevelRuleOverrideDto>,
) -> anyhow::Result<()> {
    if find_policy(api_client, &spec.event_code, &spec.name)
        .await?
        .is_some()
    {
        info!("事件策略已登记，跳过: {}", spec.event_code);
        return Ok(());
    }

    let add_dto = AlarmEventPolicyAddDto {
        event_code: Some(spec.event_code.clone()),
        name: Some(spec.name.clone()),
        finger_print_labels: Some(Some("checkCode".to_string())),
        title_template: Some(Some(spec.title_template)),
        content_template: Some(Some(spec.content_template)),
        event_source_id: Some(U64(event_source_id)),
        level_group_id: Some(U64(level_group_id)),
        // 级别与队列都留空 = 级别规则路由
        alert_level_id: Some(None),
        message_queue_id: Some(None),
        repeat_interval_ms: Some(Some(U64(config.repeat_interval_ms))),
        merge_window_ms: Some(Some(U64(config.merge_window_ms))),
        debounce_count: Some(Some(U64(0))),
        debounce_window_ms: Some(None),
        // 恢复靠窗口到期，必须开启自动恢复
        auto_recover: Some(true),
        remark: Some(spec.remark.clone()),
        enabled: Some(true),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };
    let with_rules = AlarmEventPolicyAddWithRulesDto {
        policy: add_dto,
        level_rules,
    };

    match api_client.add_with_rules(&with_rules).await {
        Ok(ro) if ro.is_ok() => Ok(()),
        Ok(ro) if ro.is_warn_code(RO_CODE_WARNING_DUPLICATE_KEY) => {
            warn!(
                "事件策略 {} 并发登记撞唯一键，按已存在处理",
                spec.event_code
            );
            Ok(())
        }
        Ok(ro) => anyhow::bail!("事件策略 {} 登记失败: {ro:?}", spec.event_code),
        Err(e) => anyhow::bail!("事件策略 {} 登记失败: {e:?}", spec.event_code),
    }
}

/// # 按编码查事件来源，查不到再按名称查
///
/// `code` 与 `name` 都是唯一键：按名称查到说明运营手工建过同名记录，沿用即可。
async fn find_event_source(
    api_client: &AlarmEventSourceApiClient,
    code: &str,
    name: &str,
) -> anyhow::Result<Option<u64>> {
    let ro = api_client
        .get_by_query_dto(
            &AlarmEventSourceQueryDto {
                code: Some(code.to_string()),
                ..Default::default()
            },
            SYS_OPERATOR_USER_ID,
        )
        .await
        .map_err(|e| anyhow::anyhow!("查询事件来源 {code} 失败: {e:?}"))?;
    if let Some(vo) = ro.extra {
        return Ok(Some(vo.id.0));
    }

    let ro = api_client
        .get_by_query_dto(
            &AlarmEventSourceQueryDto {
                name: Some(name.to_string()),
                ..Default::default()
            },
            SYS_OPERATOR_USER_ID,
        )
        .await
        .map_err(|e| anyhow::anyhow!("按名称查询事件来源 {name} 失败: {e:?}"))?;
    Ok(ro.extra.map(|vo| vo.id.0))
}

/// # 按事件编码查策略，查不到再按名称查
async fn find_policy(
    api_client: &AlarmEventPolicyApiClient,
    event_code: &str,
    name: &str,
) -> anyhow::Result<Option<u64>> {
    let ro = api_client
        .get_by_query_dto(
            &AlarmEventPolicyQueryDto {
                event_code: Some(event_code.to_string()),
                ..Default::default()
            },
            SYS_OPERATOR_USER_ID,
        )
        .await
        .map_err(|e| anyhow::anyhow!("查询事件策略 {event_code} 失败: {e:?}"))?;
    if let Some(vo) = ro.extra {
        return Ok(Some(vo.id.0));
    }

    let ro = api_client
        .get_by_query_dto(
            &AlarmEventPolicyQueryDto {
                name: Some(name.to_string()),
                ..Default::default()
            },
            SYS_OPERATOR_USER_ID,
        )
        .await
        .map_err(|e| anyhow::anyhow!("按名称查询事件策略 {name} 失败: {e:?}"))?;
    Ok(ro.extra.map(|vo| vo.id.0))
}
