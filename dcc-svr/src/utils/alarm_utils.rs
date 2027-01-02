//! # 报警接入
//!
//! 检查中心不自己发通知：报警中心（alarm-svr）负责合并、级别、模板渲染，消息
//! 中心负责投递。这里只做三件事：
//!
//! 1. **启动/写后登记**：事件来源 + **每条检查项一条事件策略**，策略名就是检查项
//!    名称（报警中心里看到的事件就是人认得出的检查项）。模板、提醒间隔等展示与
//!    调度参数是运营在报警中心维护的数据，登记只补不改；但**名称、分组、收尾方式
//!    （`auto_recover`/`allow_manual_close`/`hold_ms`）、防抖三项由检查中心拥有**
//!    （见 [`sync_policy_contract`]），因为它们决定报警叫什么、发到哪、谁能收尾、
//!    以及能否成立——检查项改名、换组后必须同步。
//!    策略的级别与队列都留空，改由级别规则把每个级别接到对应队列；通知路由
//!    也留空，用本策略事件码对应的消息；
//! 2. **异常成立上报**（[`DccAlarmUtils::send`]）：只在异常**首次出现或状态
//!    改变**时上报一次。持续异常不重复上报——策略的 `auto_recover = false`，
//!    报警中心的窗口到期不会替它销警，报告自然一直挂着；
//! 3. **结束上报**（[`DccAlarmUtils::close`]）：数据恢复 → `Recovered`；检查项
//!    停用/删除、数据源停用 → `Stopped`。**这是唯一能让 dcc 报警结束的路径**，
//!    没有「窗口到期」这条兜底——窗口只能说明没人再报了，不能说明数据正常。
//!    策略的 `allow_manual_close = false` 同时关掉报警中心的「处理完成 / 忽略」，
//!    杜绝两个系统同时认定「报警还活着」。人工终止只能到 DCC 停用检查项/数据源。
//!
//! 这条约束的代价是**宁可多挂一条报警**：扫描停了、进程挂了、网络断了，报警都
//! 会一直挂着，直到链路恢复后由本服务收尾。这是有意的取舍——假恢复比迟恢复更难被发现。

use crate::config::{DccAlarmConfig, get_app_config};
use crate::dic::{CheckSeverity, CheckStatus};
use crate::mo::dcc_check_group::{Column as GroupColumn, Entity as GroupEntity, Model as GroupModel};
use crate::mo::dcc_check_item::{Entity as ItemEntity, Model as ItemModel};
use crate::utils::expect_utils::describe_expectation;
use alarm_api::dic::AlarmCloseKind;
use alarm_api::dto::{
    AlarmAlertCloseDto, AlarmAlertLevelQueryDto, AlarmEventGroupAddDto,
    AlarmEventGroupModifyDto, AlarmEventGroupQueryDto, AlarmEventPolicyAddDto,
    AlarmEventPolicyAddWithRulesDto, AlarmEventPolicyModifyDto, AlarmEventPolicyQueryDto,
    AlarmEventSourceAddDto, AlarmEventSourceQueryDto, AlarmEventTriggerDto,
    AlarmMessageQueueQueryDto, AlarmPolicyLevelRuleOverrideDto,
};
use alarm_api::vo::{AlarmEventGroupVo, AlarmEventPolicyVo};
use alarm_api_client::{
    AlarmAlertLevelApiClient, AlarmEventGroupApiClient, AlarmEventPolicyApiClient,
    AlarmEventSourceApiClient, AlarmMessageQueueApiClient, get_alarm_api_client,
};
use robotech::api::{RO_CODE_WARNING_DUPLICATE_KEY, U64};
use robotech::cst::user_id_cst::SYS_OPERATOR_USER_ID;
use robotech::db::get_db_conn;
use robotech::micro_svc::FeignApiClient;
use sea_orm::{EntityTrait, QueryOrder};
use std::collections::HashMap;
use std::sync::OnceLock;
use tracing::{info, warn};
use wheel_rs::time_utils::now_ms;

/// 数据检查异常在**消息中心**不使用共享事件编码
///
/// 报警侧逐检查项一个事件码（`dcc_check_item.event_code`），消息中心也同样逐项
/// 一条消息记录：报警中心按策略的 `event_code` 登记消息、名称取策略名称（即
/// 检查项名称），策略再把通知直接发到这条消息上（`msg_event_code` 留空 =
/// 用自身的事件码查消息）。这样「报警中心的事件名」和「消息中心的消息名」是
/// 同一个字符串，配置目标也落到具体检查项上，不再需要靠生效条件从一个共享
/// 事件里分流，更不会出现列表里一长串事件码。

/// 报警事件名称允许的最大字符数
///
/// 报警中心 `alarm_event_policy.name` 是 `VARCHAR(50)` 且有唯一键。检查项名称
/// 直接就是事件名称，所以这个上限同时也是检查项名称的上限。
pub const ALERT_NAME_MAX_CHARS: usize = 50;

/// DCC 注册到 alarm 的稳定分组编码统一前缀；归档遗留分组时只处理这一前缀。
const GROUP_CODE_PREFIX: &str = "dcc-check-group-";

/// 严重程度 → 报警级别 ID
///
/// `setup` 时按共享级别解析一次并存下来：`send` 在扫描轮次里是热路径，不能每
/// 次都去报警中心查级别。级别是迁移脚本种好的静态配置，进程生命周期内不会变。
static LEVEL_IDS: OnceLock<HashMap<CheckSeverity, u64>> = OnceLock::new();

/// alarm 聚合客户端尚未挂载分组字段，DCC 用同一份 `[api.alarm]` 配置独立构造。
static EVENT_GROUP_CLIENT: arc_swap::ArcSwapOption<AlarmEventGroupApiClient> =
    arc_swap::ArcSwapOption::const_empty();

/// 同一进程内串行化目录对账，避免并发写接口同时新增同一个稳定 code。
static EVENT_GROUP_SYNC_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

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

        if let Some(api_config) = get_app_config()
            .ok()
            .and_then(|app| app.api.get("alarm").cloned())
        {
            let event_group_client =
                AlarmEventGroupApiClient::new(FeignApiClient::new(api_config).await);
            EVENT_GROUP_CLIENT.store(Some(std::sync::Arc::new(event_group_client)));
        }
        let event_source_id = register_event_source(&client.event_source, config).await?;
        let event_group_ids = sync_event_groups_for_source(event_source_id).await?;

        // 四档严重程度共用一套模板与级别规则，区别只在级别（进而决定队列），
        // 不需要拆成四个事件编码；但每条检查项各自一个事件码，运营才能按项
        // 配置「持续多久才报警」。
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

        let db = get_db_conn()?;
        let items = ItemEntity::find().all(db.as_ref()).await?;
        for item in &items {
            let event_group_id = match item.group_id {
                Some(group_id) => Some(event_group_ids.get(&group_id).copied().ok_or_else(|| {
                    anyhow::anyhow!(
                        "检查项 {} 的分组 {group_id} 未映射到 alarm 事件分组",
                        item.code
                    )
                })?),
                None => None,
            };
            register_event_policy_with_rules(
                &client.event_policy,
                PolicySpec {
                    event_code: item.event_code.clone(),
                    // 报警中心看到的「事件」就是检查项本身：名称取检查项名称，
                    // 不取事件码。事件码（dcc.check.<雪花ID>）是技术定位键，
                    // 名称是人读的，两者各司其职。
                    name: item.name.clone(),
                    title_template: "数据检查异常：{{checkName}}".to_string(),
                    content_template: BREACH_CONTENT_TEMPLATE.to_string(),
                    remark: Some(format!("数据检查：{}", truncate(&item.code, 40))),
                    group_id: event_group_id,
                },
                config,
                event_source_id,
                level_group_id,
                level_rules.clone(),
            )
            .await?;
        }

        // 存起来给 send 用；重复 setup（测试里重入）时保留第一次的结果即可
        let _ = LEVEL_IDS.set(level_ids);

        info!(
            "数据检查的报警事件已登记: source={}, {} 条逐项事件（每项 4 档级别规则）",
            config.event_source_code,
            items.len()
        );
        Ok(())
    }

    /// # 轻量同步检查分组到 alarm 事件分组
    ///
    /// 供分组新增、改名、移动、删除后的服务写后钩子调用：只确保来源与分组目录一致，
    /// 不重跑级别解析和全部检查项策略。失败由调用方记日志，不回滚本地分组。
    pub async fn sync_event_groups(config: &DccAlarmConfig) -> anyhow::Result<()> {
        let client = get_alarm_api_client()
            .map_err(|e| anyhow::anyhow!("未配置 `[api.alarm]`，分组无法登记: {e}"))?;
        let event_source_id = register_event_source(&client.event_source, config).await?;
        sync_event_groups_for_source(event_source_id)
            .await
            .map(|_| ())
    }

    /// # 上报一次「异常成立」
    ///
    /// 只在异常**首次出现或状态改变**时调用（见 `DccCheckItemSvc::sync_alarms`），
    /// 持续异常不重复上报：策略的 `auto_recover = false`，报警中心不会按窗口
    /// 到期销警，一条报上去的报警会一直挂着，直到本中心明确[end](Self::close)。
    ///
    /// `Normal` 走到这里没有意义（结束走 [`Self::close`]），直接跳过。
    ///
    /// ## 参数
    /// * `item` - 检查项（取 id/code/name/severity/silence_until_ms）
    /// * `status` - 本次状态
    /// * `actual` - 实际值 JSON 文本
    /// * `sample` - 样本 JSON 文本
    /// * `row_count` - 结果行数
    /// * `error` - 执行失败时的错误信息
    /// * `datasource_name` - 调用方一次性查好的数据源名，避免每条报警再查元库
    pub async fn send(
        item: &ItemModel,
        status: CheckStatus,
        actual: &str,
        sample: Option<&str>,
        row_count: i64,
        error: Option<&str>,
        datasource_name: Option<&str>,
    ) -> anyhow::Result<()> {
        let Ok(client) = get_alarm_api_client() else {
            return Ok(());
        };
        let severity = CheckSeverity::from_i16(item.severity).unwrap_or_default();
        // 异常与执行失败共用一个事件，级别由级别规则区分：异常按检查项的严重
        // 程度，执行失败固定「严重」（巡检已失效，必须人工处理）
        let level_severity = match status {
            CheckStatus::Breached => severity,
            CheckStatus::Error => CheckSeverity::Severe,
            CheckStatus::Normal => return Ok(()),
        };
        let Some(level_id) = LEVEL_IDS
            .get()
            .and_then(|ids| ids.get(&level_severity))
            .copied()
        else {
            warn!(
                item = item.code.as_str(),
                "报警级别缓存缺失（setup 未成功？），跳过本轮上报"
            );
            return Ok(());
        };
        // 逐检查项的事件码：报警策略按它配置防抖与粘性窗口。
        let event_code = item.event_code.clone();
        let now = now_ms();
        let silenced = item
            .silence_until_ms
            .is_some_and(|until| i64::try_from(now).unwrap_or(i64::MAX) < until);
        let dto = AlarmEventTriggerDto {
            event_code,
            business_id: u64::try_from(item.id).unwrap_or(0),
            // 事件发生的时刻（这一轮的监测时间）：同一轮的重投才会被幂等键吞掉，
            // 下一次状态变化才换新值。
            trigger_ms: now,
            labels: labels_of(
                item,
                datasource_name,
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
            alert_level_id: Some(level_id),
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

    /// # 上报「这条报警到此结束」
    ///
    /// 只有两种情况会调用：数据恢复（`Recovered`）、巡检终止（`Stopped`）。
    /// 两者的区别必须保留——「恢复」是在说条件已经正常，「终止」是在说没人再
    /// 看它了；写反了，事后就分不清一条报警到底是修好了还是被放弃了。
    ///
    /// ## 幂等
    ///
    /// 报警中心按事件码找活跃报警，找不到也算成功。所以调用方只要「状态还是
    /// 收尾态」就每轮重试，不必自己记报过没有；失败时保留
    /// `dcc_check_state.alerted_status`，下一轮会再来。
    ///
    /// ## 为什么不按指纹收口
    ///
    /// 报警中心存的 `finger_print` 是 `sha256("checkCode=<检查项编码>")`，不是
    /// 检查项编码本身。往这儿塞 `item.code` 根本匹配不上，而收不到报警时接口
    /// 又按幂等返回成功——标记会被清掉，报警却还挂着，正好是最难查的那种错。
    ///
    /// 好在不需要指纹：每条检查项有自己的事件码（`dcc.check.<检查项ID>`），
    /// 一个事件码下最多一条活跃报警，按事件码整体收口就是精确的。
    ///
    /// ## 参数
    /// * `event_code` - 检查项的事件码（`dcc.check.<检查项ID>`）
    /// * `kind` - 结束类别
    /// * `remark` - 写进 `end_remark` 的说明
    pub async fn close(event_code: &str, kind: AlarmCloseKind, remark: &str) -> anyhow::Result<()> {
        let Ok(client) = get_alarm_api_client() else {
            return Ok(());
        };
        let dto = AlarmAlertCloseDto {
            event_code: event_code.to_string(),
            finger_print: None,
            close_kind: kind,
            close_ms: now_ms(),
            remark: Some(remark.to_string()),
            region_id: None,
        };
        let ro = client.alert.close(&dto, SYS_OPERATOR_USER_ID).await?;
        if ro.is_ok() {
            info!(
                "数据检查报警已结束: event_code={}, kind={}, remark={}, alert_id={:?}",
                event_code,
                kind.as_ref(),
                remark,
                ro.extra.as_ref().map(|vo| vo.id.0)
            );
        } else {
            warn!(
                "数据检查报警结束被报警中心拒绝: event_code={}, kind={}, ro={ro:?}",
                event_code,
                kind.as_ref()
            );
        }
        Ok(())
    }

    /// # 确认事件名称在报警中心没被别的策略占用
    ///
    /// 本地能保证检查项之间不重名（唯一索引），但报警中心的事件名称是**全局**
    /// 唯一——别的系统（比如拨测、SOS）可能已经占了同一个名字。那种情况下策略
    /// 登记会失败，界面上却什么都看不出来，只有报警永远发不出去。
    ///
    /// 所以写检查项时就先问一句。查询失败（报警中心不可用）只记日志放行：
    /// 报警中心挂了不该连带把检查项的编辑也锁死。
    pub async fn ensure_name_available(name: &str, own_event_code: &str) -> anyhow::Result<()> {
        let Ok(client) = get_alarm_api_client() else {
            return Ok(());
        };
        let query = AlarmEventPolicyQueryDto {
            name: Some(name.to_string()),
            ..Default::default()
        };
        let existing = match client
            .event_policy
            .get_by_query_dto(&query, SYS_OPERATOR_USER_ID)
            .await
        {
            Ok(ro) => ro.extra,
            Err(e) => {
                warn!("查询报警事件名称「{name}」占用情况失败，跳过检查: {e:?}");
                return Ok(());
            }
        };
        match existing {
            Some(vo) if vo.event_code != own_event_code => anyhow::bail!(
                "报警中心已存在同名事件「{name}」（事件码 {}），事件名称必须全局唯一",
                vo.event_code
            ),
            _ => Ok(()),
        }
    }

    /// # 检查项的事件码
    ///
    /// 与 [`crate::svc::DccCheckItemSvc`] 新增时写入的值必须一致：事件码绑定
    /// 检查项主键，检查项被删掉之后只剩「ID → 事件码」这一条确定性推导能把
    /// 它的报警收口，所以只能有一处定义。
    ///
    /// 接受任意可打印的整数：新增时拿到的是 `u64` 主键，状态表里存的是 `i64`，
    /// 两者的十进制写法相同，所以不必在调用处来回转换。
    pub fn event_code_of(item_id: impl std::fmt::Display) -> String {
        format!("dcc.check.{item_id}")
    }
}

/// # 同步本地分组目录并返回本地分组 ID → alarm 事件分组 ID
///
/// 调用方负责来源登记；本函数不再处理级别和检查项策略。按本地 `tree_code`
/// 升序保证新增/移动时父分组先于子分组完成。远端多出的旧分组只归档，不删除：
/// 它们可能仍被历史或现有策略引用，alarm 会拒绝删除在用分组。
async fn sync_event_groups_for_source(
    event_source_id: u64,
) -> anyhow::Result<HashMap<i64, u64>> {
    let client = EVENT_GROUP_CLIENT
        .load_full()
        .ok_or_else(|| anyhow::anyhow!("alarm 事件分组客户端尚未初始化"))?;
    let _guard = EVENT_GROUP_SYNC_LOCK.lock().await;

    let db = get_db_conn()?;
    let groups = GroupEntity::find()
        .order_by_asc(GroupColumn::TreeCode)
        .all(db.as_ref())
        .await?;
    let local_by_tree: HashMap<&str, &GroupModel> =
        groups.iter().map(|group| (group.tree_code.as_str(), group)).collect();

    let query = AlarmEventGroupQueryDto {
        event_source_id: Some(U64(event_source_id)),
        ..Default::default()
    };
    let remote = client
        .list_by_query_dto(&query, SYS_OPERATOR_USER_ID)
        .await
        .map_err(|e| anyhow::anyhow!("查询 alarm 事件分组失败: {e:?}"))?
        .extra
        .unwrap_or_default();
    let remote_parent_by_code = remote_parent_codes(&remote);
    let mut remote_by_code: HashMap<String, AlarmEventGroupVo> =
        remote.into_iter().map(|event_group| (event_group.code.clone(), event_group)).collect();
    let mut id_by_group = HashMap::with_capacity(groups.len());

    for group in &groups {
        let parent_code = parent_tree_code(&group.tree_code)
            .and_then(|parent_tree| local_by_tree.get(parent_tree))
            .map(|parent| parent.code.clone());
        let expected_remark = group.remark.clone();

        let event_group_id = if let Some(existing) = remote_by_code.get(&group.code) {
            sync_one_event_group(
                &client,
                existing,
                &group.name,
                expected_remark.as_deref(),
                parent_code.as_deref(),
                remote_parent_by_code.get(&group.code).and_then(|p| p.as_deref()),
            )
            .await?;
            existing.id.0
        } else {
            add_event_group(
                &client,
                event_source_id,
                &group.code,
                &group.name,
                expected_remark.as_deref(),
                parent_code.as_deref(),
            )
            .await?
        };

        if let Some(existing) = remote_by_code.get_mut(&group.code) {
            existing.name = group.name.clone();
            existing.remark = expected_remark.clone();
            existing.archived = false;
        }
        id_by_group.insert(group.id, event_group_id);
    }

    // 本地已不存在的分组可能来自已删除分组。仅归档，保留策略与报警历史。
    for event_group in remote_by_code.values() {
        if event_group.external
            && event_group.code.starts_with(GROUP_CODE_PREFIX)
            && !groups.iter().any(|group| group.code == event_group.code)
        {
            archive_event_group(&client, event_group).await?;
        }
    }

    info!(
        "检查分组已对账到 alarm 事件分组: source={}, local={}",
        event_source_id,
        groups.len()
    );
    Ok(id_by_group)
}

/// 树路径去掉最后三层；根节点返回 `None`。
fn parent_tree_code(tree_code: &str) -> Option<&str> {
    (tree_code.len() > 3).then(|| &tree_code[..tree_code.len() - 3])
}

/// alarm 列表 VO 不带 parentCode，用同一来源内的 treeCode 路径反推稳定父 code。
fn remote_parent_codes(rows: &[AlarmEventGroupVo]) -> HashMap<String, Option<String>> {
    let code_by_tree: HashMap<&str, &str> = rows
        .iter()
        .map(|event_group| (event_group.tree_code.as_str(), event_group.code.as_str()))
        .collect();
    rows.iter()
        .map(|event_group| {
            let parent = parent_tree_code(&event_group.tree_code)
                .and_then(|parent_tree| code_by_tree.get(parent_tree))
                .map(|code| (*code).to_string());
            (event_group.code.clone(), parent)
        })
        .collect()
}

/// 新增一个外部分组；并发撞稳定 code 唯一键时退回查询已有记录。
async fn add_event_group(
    client: &AlarmEventGroupApiClient,
    event_source_id: u64,
    code: &str,
    name: &str,
    remark: Option<&str>,
    parent_code: Option<&str>,
) -> anyhow::Result<u64> {
    let dto = AlarmEventGroupAddDto {
        event_source_id: Some(U64(event_source_id)),
        code: Some(code.to_string()),
        name: Some(name.to_string()),
        remark: Some(remark.map(str::to_string)),
        parent_code: Some(parent_code.map(str::to_string)),
        external: Some(true),
        archived: Some(false),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };
    match client.add(&dto).await {
        Ok(ro) if ro.is_ok() => ro
            .extra
            .map(|event_group| event_group.id.0)
            .ok_or_else(|| anyhow::anyhow!("新增 alarm 事件分组 {code} 未返回记录")),
        Ok(ro) if ro.is_warn_code(RO_CODE_WARNING_DUPLICATE_KEY) => {
            let query = AlarmEventGroupQueryDto {
                event_source_id: Some(U64(event_source_id)),
                code: Some(code.to_string()),
                ..Default::default()
            };
            let existing = client
                .get_by_query_dto(&query, SYS_OPERATOR_USER_ID)
                .await
                .map_err(|e| anyhow::anyhow!("复查已存在 alarm 事件分组 {code} 失败: {e:?}"))?
                .extra
                .ok_or_else(|| anyhow::anyhow!("alarm 事件分组 {code} 唯一键冲突但查询不到"))?;
            Ok(existing.id.0)
        }
        Ok(ro) => anyhow::bail!("新增 alarm 事件分组 {code} 失败: {ro:?}"),
        Err(e) => anyhow::bail!("新增 alarm 事件分组 {code} 失败: {e:?}"),
    }
}

/// 只修改 DCC 拥有的展示字段、父级和归档状态；code/source/treeCode 不动。
async fn sync_one_event_group(
    client: &AlarmEventGroupApiClient,
    existing: &AlarmEventGroupVo,
    name: &str,
    remark: Option<&str>,
    parent_code: Option<&str>,
    old_parent_code: Option<&str>,
) -> anyhow::Result<()> {
    let parent_changed = parent_code != old_parent_code;
    let modify = AlarmEventGroupModifyDto {
        id: Some(U64(existing.id.0)),
        name: (existing.name != name).then(|| name.to_string()),
        remark: (existing.remark.as_deref() != remark).then(|| remark.map(str::to_string)),
        parent_code: parent_changed.then(|| parent_code.map(str::to_string)),
        external: (!existing.external).then_some(true),
        archived: existing.archived.then_some(false),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };
    if modify.name.is_none()
        && modify.remark.is_none()
        && modify.parent_code.is_none()
        && modify.external.is_none()
        && modify.archived.is_none()
    {
        return Ok(());
    }
    match client.modify(&modify).await {
        Ok(ro) if ro.is_ok() => Ok(()),
        Ok(ro) => anyhow::bail!("修改 alarm 事件分组 {} 失败: {ro:?}", existing.code),
        Err(e) => anyhow::bail!("修改 alarm 事件分组 {} 失败: {e:?}", existing.code),
    }
}

/// 归档远端遗留分组，不触碰其策略绑定。
async fn archive_event_group(
    client: &AlarmEventGroupApiClient,
    event_group: &AlarmEventGroupVo,
) -> anyhow::Result<()> {
    if event_group.archived {
        return Ok(());
    }
    let modify = AlarmEventGroupModifyDto {
        id: Some(U64(event_group.id.0)),
        archived: Some(true),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };
    match client.modify(&modify).await {
        Ok(ro) if ro.is_ok() => {
            info!("alarm 遗留分组 {} 已归档", event_group.code);
            Ok(())
        }
        Ok(ro) => anyhow::bail!("归档 alarm 事件分组 {} 失败: {ro:?}", event_group.code),
        Err(e) => anyhow::bail!("归档 alarm 事件分组 {} 失败: {e:?}", event_group.code),
    }
}

/// 数据检查异常的内容模板
///
/// 异常与执行失败共用一个事件、一套模板：状态由 `statusName` 区分，执行失败
/// 时把 SQL 报错/连接失败/超时原因填在 `errorMsg` 里。
const BREACH_CONTENT_TEMPLATE: &str = "检查项 {{checkName}}（{{checkCode}}）在数据源 {{datasourceName}} 上{{statusName}}：\
期望 {{expected}}，实际 {{actual}}，结果行数 {{rowCount}}；样本 {{sample}}；执行错误 {{errorMsg:default(无)}}。\
数据恢复后由检查中心上报结束；策略不按窗口到期恢复，报警不会因为不再上报而自动销警。";

/// 一条事件策略的静态部分
struct PolicySpec {
    event_code: String,
    name: String,
    title_template: String,
    content_template: String,
    remark: Option<String>,
    group_id: Option<u64>,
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
    let mut labels = HashMap::with_capacity(18);
    labels.insert("checkCode".to_string(), item.code.clone());
    labels.insert("checkName".to_string(), item.name.clone());
    // 旧「设备位停车告警」模板按「设备：${TITLE}，位号：${NAME}」分别展示；
    // 检查项名称习惯写成「设备名（位号）」，这里拆成设备名 / 位号两个标签。
    let (device_name, device_tag) = split_device_name(&item.name);
    labels.insert("deviceName".to_string(), device_name);
    labels.insert("deviceTag".to_string(), device_tag);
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

/// # 从检查项名称拆出设备名与位号
///
/// 从旧 msg_alert_rule 迁来的 PLC 停车检查项名称形如「一号氯压机（XI_C501_PV）」，
/// 旧模板按「设备：${TITLE}，位号：${NAME}」分别展示。取第一个全角/半角左括号：
/// 前缀是设备名，括号内是位号；没有成对括号时整串作为设备名、位号为空。
fn split_device_name(name: &str) -> (String, String) {
    let trimmed = name.trim();
    if let Some((start, open)) = trimmed
        .char_indices()
        .find(|(_, c)| *c == '（' || *c == '(')
    {
        let close = if open == '（' { '）' } else { ')' };
        let rest = &trimmed[start + open.len_utf8()..];
        if let Some(end) = rest.find(close) {
            let device = trimmed[..start].trim();
            let tag = rest[..end].trim();
            if !device.is_empty() && !tag.is_empty() {
                return (device.to_string(), tag.to_string());
            }
        }
    }
    (trimmed.to_string(), String::new())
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

/// # 登记一条「级别规则路由」事件策略（已存在则同步检查中心拥有的字段）
///
/// **只补不改**：模板、窗口、提醒间隔、启用状态、级别规则都是运营在报警中心
/// 维护的数据，服务重启不应该把它们覆盖回默认值。
///
/// **例外是五个字段，它们由检查中心拥有**，见 [`sync_policy_contract`]：名称、
/// 分组、消息指向、收尾方式（`auto_recover`/`allow_manual_close`/`hold_ms`）。
/// 它们决定报警叫什么、发到哪条消息、谁能收尾、以及能不能被窗口悄悄销掉，
/// 必须跟着检查中心「唯一真源」的语义走。
///
/// 策略的级别与队列都留空，级别由上报方给、队列由 `level_rules` 逐级决定。
/// 策略与规则必须一次提交——报警中心要求规则恰好覆盖分组下的全部级别，分两步
/// 写会在这中间被校验拦下（「级别与队列都为空时必须至少有一条级别规则」）。
async fn register_event_policy_with_rules(
    api_client: &AlarmEventPolicyApiClient,
    spec: PolicySpec,
    config: &DccAlarmConfig,
    event_source_id: u64,
    level_group_id: u64,
    level_rules: Vec<AlarmPolicyLevelRuleOverrideDto>,
) -> anyhow::Result<()> {
    if let Some(existing) = find_policy(api_client, &spec.event_code).await? {
        sync_policy_contract(api_client, &existing, &spec).await?;
        return Ok(());
    }

    let add_dto = AlarmEventPolicyAddDto {
        event_code: Some(spec.event_code.clone()),
        name: Some(spec.name.clone()),
        finger_print_labels: Some(Some("checkCode".to_string())),
        title_template: Some(Some(spec.title_template)),
        content_template: Some(Some(spec.content_template)),
        event_source_id: Some(U64(event_source_id)),
        // 数值可空 DTO 的 null 表示未提交；0 是 alarm 约定的「未分组」哨兵，
        // 由 alarm 写入钩子改写成显式 NULL。
        group_id: Some(Some(U64(spec.group_id.unwrap_or(0)))),
        level_group_id: Some(U64(level_group_id)),
        // 级别与队列都留空 = 级别规则路由
        alert_level_id: Some(None),
        message_queue_id: Some(None),
        repeat_interval_ms: Some(Some(U64(config.repeat_interval_ms))),
        merge_window_ms: Some(Some(U64(config.merge_window_ms))),
        // 防抖三项必须为「未启用」：本中心是边沿上报（异常只在状态反转时报一次），
        // alarm 的防抖要求第二次 trigger 才成立，永远等不到 → 报警卡在 Temporary。
        // 显示写 0 而不是留空，是为了让库里一开始就是正确值，不依赖运营自觉。
        debounce_count: Some(Some(U64(0))),
        debounce_window_ms: Some(None),
        debounce_ms: Some(Some(U64(0))),
        // 恢复粘性窗口对这套策略没有意义：恢复只认本中心的结束上报，见
        // `DccAlarmUtils::close`，所以不写 hold_ms。
        hold_ms: Some(None),
        // 不指共享消息：留空即「用本策略的事件码查消息」，报警中心登记的那条
        // 消息就是这项检查的专属消息（名称 = 检查项名称），目标也配在它上面。
        msg_event_code: Some(None),
        // 关键：不允许报警中心按窗口到期销警。窗口只能说明「没人再报了」，
        // 不能说明数据正常了；恢复必须由本中心在数据真的正常时显式上报。
        auto_recover: Some(false),
        // DCC 是这类报警的唯一真源：报警中心不接受「处理完成 / 忽略」，
        // 人工终止只能到 DCC 侧停用检查项或数据源，由本服务 close(Stopped)。
        allow_manual_close: Some(false),
        remark: Some(spec.remark.clone()),
        enabled: Some(true),
        // 自动注册：来源系统登记的契约策略，页面只允许改其它配置、不能删除
        external: Some(true),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };
    let with_rules = AlarmEventPolicyAddWithRulesDto {
        policy: add_dto,
        level_rules,
        timeout_rules: Vec::new(),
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

/// # 判定已登记策略偏离契约的字段
///
/// 纯函数，便于单测回归——历史上正是这里**漏判了防抖三项**，导致运营配的
/// `debounce_ms = 60000` 一直没被纠正，报警永久卡在 `Temporary`。任何新增的
/// 契约字段都必须在这里登记，否则「只补不改」会把它当运营数据放行。
fn policy_contract_drift(
    existing: &AlarmEventPolicyVo,
    spec: &PolicySpec,
) -> Vec<&'static str> {
    let mut drift = Vec::new();
    if existing.name != spec.name {
        drift.push("name");
    }
    if existing.group_id.as_ref().map(|id| id.0) != spec.group_id {
        drift.push("groupId");
    }
    if existing.msg_event_code.is_some() {
        drift.push("msgEventCode");
    }
    if existing.auto_recover {
        drift.push("autoRecover");
    }
    if existing.allow_manual_close {
        drift.push("allowManualClose");
    }
    if existing.hold_ms.is_some() {
        drift.push("holdMs");
    }
    // 防抖三项必须为「未启用」：0 与 None 都算合规，>0 / 有窗口即偏离。
    if existing.debounce_ms.is_some_and(|ms| ms.0 > 0) {
        drift.push("debounceMs");
    }
    if existing.debounce_count.is_some_and(|count| count.0 > 0) {
        drift.push("debounceCount");
    }
    if existing.debounce_window_ms.is_some() {
        drift.push("debounceWindowMs");
    }
    drift
}

/// # 把已登记的策略拉回检查中心拥有的契约
///
/// 只有以下字段属于检查中心，其余（模板、合并窗口、提醒间隔、启用状态、
/// 级别规则）一律不碰：
///
/// - `name`：事件名称就是检查项名称，检查项改名后必须跟着改；
/// - `event_group_id`：跟随检查项所属分组，未分组显式清空；
/// - `msg_event_code`：必须为空，通知发到「本策略事件码对应的那条消息」，也就是
///   检查项自己的消息记录；指到共享消息会让消息名退化成事件码；
/// - `auto_recover`：必须为 false，否则报警中心会在合并窗口/`hold_ms` 到期时
///   自己销警，数据没恢复报警也没了；
/// - `allow_manual_close`：必须为 false。报警中心不接受「处理完成 / 忽略」，
///   人工终止只能到 DCC 停用检查项/数据源，由本服务 `close(Stopped)`；
/// - `hold_ms`：必须为空，恢复没有「窗口」这回事；
/// - `debounce_ms` / `debounce_count` / `debounce_window_ms`：必须全部为「未启用」。
///   本中心是**边沿上报**——异常只在状态反转时上报一次，恢复由本中心显式 close。
///   报警中心的防抖要求第二次 trigger 才把 `Temporary` 晋升为 `InProgress`，而
///   持续异常永远不会再有第二次 trigger，`auto_recover=false` 又不让窗口worker
///   回收，于是报警永久卡在 `Temporary`，大屏收不到。防抖是**能否成立**的开关，
///   不是运营可调的灵敏度旋钮，必须随契约强制清零。
///
/// 旧版本登记过 `msg_event_code = dcc.check.breach`、`auto_recover = true`、
/// `hold_ms = 60000`，运营也曾按「持续 60s 才报警」配过 `debounce_ms = 60000`；
/// 「只补不改」不会覆盖已存在的策略，这套旧值会让语义失效（假恢复 / 永不成立），
/// 所以这里必须纠正，且每一项都留日志。
async fn sync_policy_contract(
    api_client: &AlarmEventPolicyApiClient,
    existing: &AlarmEventPolicyVo,
    spec: &PolicySpec,
) -> anyhow::Result<()> {
    let drift = policy_contract_drift(existing, spec);
    if drift.is_empty() {
        info!("事件策略已登记，跳过: {}", spec.event_code);
        return Ok(());
    }

    warn!(
        "事件策略 {} 偏离检查中心契约（{}），纠正为 name={}、msgEventCode=空、\
         autoRecover=false、allowManualClose=false、holdMs=空、防抖三项=未启用",
        spec.event_code,
        drift.join(","),
        spec.name
    );

    let mut modify = AlarmEventPolicyModifyDto {
        id: Some(U64(existing.id.0)),
        _current_user_id: U64(SYS_OPERATOR_USER_ID),
        ..Default::default()
    };
    if existing.name != spec.name {
        modify.name = Some(spec.name.clone());
    }
    if existing.group_id.as_ref().map(|id| id.0) != spec.group_id {
        modify.group_id = Some(Some(U64(spec.group_id.unwrap_or(0))));
    }
    if existing.msg_event_code.is_some() {
        modify.msg_event_code = Some(None);
    }
    if existing.auto_recover {
        modify.auto_recover = Some(false);
    }
    if existing.allow_manual_close {
        modify.allow_manual_close = Some(false);
    }
    if existing.hold_ms.is_some() {
        modify.hold_ms = Some(None);
    }
    if existing.debounce_ms.is_some_and(|ms| ms.0 > 0) {
        modify.debounce_ms = Some(Some(U64(0)));
    }
    if existing.debounce_count.is_some_and(|count| count.0 > 0) {
        modify.debounce_count = Some(Some(U64(0)));
    }
    if existing.debounce_window_ms.is_some() {
        modify.debounce_window_ms = Some(None);
    }
    match api_client.modify(&modify).await {
        Ok(ro) if ro.is_ok() => {
            info!(
                "事件策略已按检查中心契约纠正: event_code={}, 旧名称={}",
                spec.event_code, existing.name
            );
            Ok(())
        }
        Ok(ro) => anyhow::bail!("事件策略 {} 契约纠正失败: {ro:?}", spec.event_code),
        Err(e) => anyhow::bail!("事件策略 {} 契约纠正失败: {e:?}", spec.event_code),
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

/// # 按事件编码查策略
///
/// **只按编码查**，不按名称兜底：事件码是检查中心生成并锁定的（`dcc.check.<主键>`），
/// 名称是随检查项改动的展示字段。按名称兜底会在「改名后旧名字已被别的检查项
/// 占用」这类情况下认错策略，把它当成自己已登记的那条。
async fn find_policy(
    api_client: &AlarmEventPolicyApiClient,
    event_code: &str,
) -> anyhow::Result<Option<AlarmEventPolicyVo>> {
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
    Ok(ro.extra)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec() -> PolicySpec {
        PolicySpec {
            event_code: "dcc.check.1".to_string(),
            name: "检查项A".to_string(),
            title_template: "t".to_string(),
            content_template: "c".to_string(),
            remark: None,
            group_id: None,
        }
    }

    fn compliant() -> AlarmEventPolicyVo {
        AlarmEventPolicyVo {
            name: "检查项A".to_string(),
            ..Default::default()
        }
    }

    #[test]
    fn compliant_policy_has_no_drift() {
        let drift = policy_contract_drift(&compliant(), &spec());
        assert!(drift.is_empty(), "默认策略应当无漂移: {drift:?}");
    }

    #[test]
    fn manual_close_enabled_is_detected_as_drift() {
        let mut vo = compliant();
        vo.allow_manual_close = true;
        let drift = policy_contract_drift(&vo, &spec());
        assert_eq!(drift, vec!["allowManualClose"]);
    }

    #[test]
    fn debounce_ms_zero_and_none_are_both_compliant() {
        let mut vo = compliant();
        vo.debounce_ms = Some(U64(0));
        assert!(policy_contract_drift(&vo, &spec()).is_empty());

        vo.debounce_ms = None;
        assert!(policy_contract_drift(&vo, &spec()).is_empty());
    }

    #[test]
    fn all_three_debounce_fields_are_detected_as_drift() {
        let mut vo = compliant();
        vo.debounce_ms = Some(U64(60000));
        vo.debounce_count = Some(U64(2));
        vo.debounce_window_ms = Some(U64(60000));
        let drift = policy_contract_drift(&vo, &spec());
        assert!(drift.contains(&"debounceMs"), "{drift:?}");
        assert!(drift.contains(&"debounceCount"), "{drift:?}");
        assert!(drift.contains(&"debounceWindowMs"), "{drift:?}");
    }

    #[test]
    fn single_debounce_field_alone_triggers_correction() {
        // 线上真实事故形态：只配了 debounce_ms，另两项为空。
        let mut vo = compliant();
        vo.debounce_ms = Some(U64(60000));
        let drift = policy_contract_drift(&vo, &spec());
        assert_eq!(drift, vec!["debounceMs"]);
    }

    #[test]
    fn split_device_name_handles_both_bracket_styles() {
        assert_eq!(
            split_device_name("一号氯压机（XI_C501_PV）"),
            ("一号氯压机".to_string(), "XI_C501_PV".to_string())
        );
        assert_eq!(
            split_device_name("电解槽J（ YL_101J3_PV）"),
            ("电解槽J".to_string(), "YL_101J3_PV".to_string())
        );
        assert_eq!(
            split_device_name("电解槽E(YL_101E3_PV)"),
            ("电解槽E".to_string(), "YL_101E3_PV".to_string())
        );
        assert_eq!(
            split_device_name("数据检查测试A"),
            ("数据检查测试A".to_string(), String::new())
        );
    }

    #[test]
    fn labels_include_device_name_and_tag() {
        let item = ItemModel {
            name: "一号氯压机（XI_C501_PV）".to_string(),
            ..Default::default()
        };
        let labels = labels_of(
            &item,
            None,
            CheckSeverity::General,
            CheckStatus::Breached,
            "",
            None,
            0,
            None,
        );
        assert_eq!(labels.get("deviceName").map(String::as_str), Some("一号氯压机"));
        assert_eq!(labels.get("deviceTag").map(String::as_str), Some("XI_C501_PV"));
    }
}
