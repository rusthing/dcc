//! # 检查项服务
//!
//! 包含检查项自身的 CRUD 钩子（校验 SQL 只读、数据源存在）与扫描主流程：
//!
//! ```text
//! jobx tick (默认 30s)
//!   └─ scan_once
//!       ├─ 取到点的检查项（next_check_ms <= now）→ 并发执行 SQL + 判据 → 写 run + state
//!       ├─ sync_alarms：状态迁移才动报警（成立 / 恢复 / 巡检终止）
//!       ├─ cleanup_orphan_states：删已删除检查项的状态行，先给它挂着的报警收尾
//!       └─ cleanup_history：清理过期运行记录
//! ```
//!
//! 报警的生死由数据决定，不由「谁还在上报」决定：dcc 登记策略时用
//! `auto_recover = false`，报警中心不会因为窗口到期或没人再报就把它销掉；唯一的
//! 恢复路径是本层显式上报「检查结果已恢复正常」。停用、删除、上报中断都只能得到
//! 「巡检终止」，绝不冒充恢复。
//!
//! 每个检查项只存一行状态，`next_check_ms` 同时是执行租约——jobx 消费组保证同一
//! 时刻只有一个副本在扫，崩溃则下一轮照常执行。

use idworker::next_id;
use robotech::cst::user_id_cst::SYS_OPERATOR_USER_ID;
use robotech::dao::DaoError;
use robotech::db::get_db_conn;
use robotech::macros::svc;
use sea_orm::{
    ActiveModelTrait, ColumnTrait, DatabaseConnection, EntityTrait, IntoActiveModel,
    PaginatorTrait, QueryFilter, QueryOrder, QuerySelect, Set,
};
use std::collections::{HashMap, HashSet};
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinSet;
use tracing::{error, info, warn};
use wheel_rs::time_utils::now_ms;

use crate::config::get_app_config;
use crate::dic::{CheckStatus, ExpectKind, ExpectRule};
use crate::dto::{DccCheckRunDto, DccCheckSilenceDto, DccCheckTestDraftDto, DccCheckTestDto};
use crate::mo::dcc_check_group::{Column as GroupColumn, Entity as GroupEntity};
use crate::mo::dcc_check_item::Model as ItemModel;
use crate::mo::dcc_check_item::{Column as ItemColumn, Entity as ItemEntity};
use crate::mo::dcc_check_run::{
    ActiveModel as RunActiveModel, Column as RunColumn, Entity as RunEntity,
};
use crate::mo::dcc_check_state::{
    ActiveModel as StateActiveModel, Column as StateColumn, Entity as StateEntity,
};
use crate::mo::dcc_datasource::{Column as DsColumn, Entity as DsEntity};
use crate::utils::alarm_utils::{ALERT_NAME_MAX_CHARS, DccAlarmUtils};
use crate::utils::datasource_pool::{DatasourcePool, DsRow, pool_for};
use crate::utils::expect_utils::{EvalOutcome, eval_rowset, eval_rule, rule_of_item};
use crate::utils::sql_guard::ensure_read_only;
use crate::vo::{DccCheckTestVo, DccOverviewVo, DccScanConfigVo};
use alarm_api::dic::AlarmCloseKind;
use alarm_api_client::get_alarm_api_client;

#[svc(
    before_add = DccCheckItemSvc::before_add_hook,
    before_modify = DccCheckItemSvc::before_modify_hook,
    after_write = DccCheckItemSvc::after_write_hook
)]
pub struct DccCheckItemSvc;

// SvcError 体积较大且返回类型由宏约定，无法 Box，放行该 lint
#[allow(clippy::result_large_err)]
impl DccCheckItemSvc {
    // ========================================================================
    // 写前钩子
    // ========================================================================

    /// # 新增前钩子：校验 SQL 只读、数据源存在
    async fn before_add_hook<C: ConnectionTrait>(
        mut add_dto: DccCheckItemAddDto,
        db: &C,
    ) -> Result<DccCheckItemAddDto, SvcError> {
        // 报警事件码与检查项主键绑定：运营改编码不会影响已登记的报警策略。
        // 这里先定主键，DAO 看到已有 id 就不会再生成第二个。
        let id = add_dto
            .id
            .map(|value| value.0)
            .unwrap_or(idworker::next_id()?);
        let event_code = DccAlarmUtils::event_code_of(id);
        add_dto.id = Some(U64::from(id));
        add_dto.event_code = Some(event_code.clone());

        // 名称就是报警中心里的事件名称，先在这里把关：长度对得上策略的字段，
        // 且不与既有检查项重名——重名意味着两个检查项抢同一个事件名，
        // 运营在报警中心根本分不清是谁在报。
        let name = add_dto
            .name
            .as_deref()
            .ok_or_else(|| invalid("缺少检查项名称"))?;
        let name = ensure_item_name(name, None, db).await?;
        if let Err(e) = DccAlarmUtils::ensure_name_available(&name, &event_code).await {
            return Err(invalid(format!("{e:#}")));
        }
        add_dto.name = Some(name);

        // 分组 ID 传 0 是「未分组」的显式写法；新分组 ID 是雪花号，永远不会是 0
        if let Some(group) = add_dto.group_id.flatten() {
            if group.0 == 0 {
                add_dto.group_id = None;
            } else {
                ensure_check_group(group.0, db).await?;
            }
        }
        if let Some(sql) = add_dto.check_sql.as_deref() {
            ensure_read_only(sql).map_err(invalid)?;
        }
        if let Some(id) = add_dto.datasource_id {
            ensure_datasource(id.0, db).await?;
        }
        if let Some(ms) = add_dto.interval_ms {
            ensure_interval_multiple(ms.0)?;
        }
        // 判据参数在这一步解析并规范化：新增必须带 kind；参数不合法直接拒绝，
        // 不允许「先落库、扫描时才发现配错」。
        let kind = add_dto.expect_kind.ok_or_else(|| invalid("缺少判据类型"))?;
        let raw = add_dto.expect_json.clone().flatten();
        let rule = ExpectRule::parse(kind, raw.as_deref()).map_err(invalid)?;
        if let ExpectRule::RowsetMatch { expect_sql } = &rule {
            ensure_read_only(expect_sql).map_err(invalid)?;
        }
        add_dto.expect_kind = Some(kind);
        add_dto.expect_json = Some(rule.to_json());
        if let Some(query_builder_json) = add_dto.query_builder_json {
            add_dto.query_builder_json = Some(normalize_query_builder_json(query_builder_json)?);
        }
        if let (Some(sql), Some(id)) = (add_dto.check_sql.as_deref(), add_dto.datasource_id) {
            precheck_sql(id.0, sql, db).await?;
            if let ExpectRule::RowsetMatch { expect_sql } = &rule {
                precheck_sql(id.0, expect_sql, db).await?;
            }
        }
        Ok(add_dto)
    }

    /// # 修改前钩子：只校验本次真正改动的字段
    async fn before_modify_hook<C: ConnectionTrait>(
        mut modify_dto: DccCheckItemModifyDto,
        db: &C,
    ) -> Result<DccCheckItemModifyDto, SvcError> {
        // 事件码是报警策略的定位键，改它会留下一条没人再上报的旧策略。
        if modify_dto.event_code.is_some() {
            return Err(invalid("报警事件码不可修改"));
        }
        // 改名要同步到报警策略，所以同样受「事件名称」的约束：长度、非空、全局唯一。
        if let Some(name) = modify_dto.name.clone() {
            let id = modify_dto
                .id
                .map(|id| i64::try_from(id.0).unwrap_or(i64::MAX))
                .ok_or_else(|| invalid("缺少检查项 ID"))?;
            let row = ItemEntity::find_by_id(id)
                .one(db)
                .await
                .map_err(db_err)?
                .ok_or_else(|| invalid(format!("检查项 {id} 不存在")))?;
            let name = ensure_item_name(name.as_str(), Some(id), db).await?;
            if let Err(e) = DccAlarmUtils::ensure_name_available(&name, &row.event_code).await {
                return Err(invalid(format!("{e:#}")));
            }
            modify_dto.name = Some(name);
        }
        // `group_id` 在 ModifyDto 上是 Option<Option<U64>>：外层=是否提交，
        // 内层=具体值。JSON 里的 null 会被当成「没提交」，所以界面清空分组时
        // 传 0；这里把它改写成 Some(None)，让 ActiveModel 明确写 NULL。
        if let Some(group) = modify_dto.group_id.flatten() {
            if group.0 == 0 {
                modify_dto.group_id = Some(None);
            } else {
                ensure_check_group(group.0, db).await?;
            }
        }
        if let Some(sql) = modify_dto.check_sql.as_deref() {
            ensure_read_only(sql).map_err(invalid)?;
        }
        if let Some(ms) = modify_dto.interval_ms {
            ensure_interval_multiple(ms.0)?;
        }

        let need_rule = modify_dto.expect_kind.is_some() || modify_dto.expect_json.is_some();
        // 改 SQL、改数据源、改判据都可能影响 SQL 预检；拿现有行补齐「没有提交
        // 的那一半」，不要因为界面只传了单字段就跳过校验。
        let need_precheck =
            need_rule || modify_dto.check_sql.is_some() || modify_dto.datasource_id.is_some();
        let existing = if need_precheck {
            let id = modify_dto.id.ok_or_else(|| invalid("缺少检查项 ID"))?;
            Some(
                ItemEntity::find_by_id(i64::try_from(id.0).unwrap_or(i64::MAX))
                    .one(db)
                    .await
                    .map_err(db_err)?
                    .ok_or_else(|| invalid(format!("检查项 {} 不存在", id.0)))?,
            )
        } else {
            None
        };

        // 停用的数据源只拦「新引用」：已绑定的检查项仍允许改名称、改周期，
        // 否则停用一个库会连带把它名下的规则全部锁成只读。
        if let Some(id) = modify_dto.datasource_id {
            let same = existing
                .as_ref()
                .is_some_and(|row| row.datasource_id == i64::try_from(id.0).unwrap_or(i64::MAX));
            if !same {
                ensure_datasource(id.0, db).await?;
            }
        }

        let mut parsed_rule = None;
        // 判据是「类型 + 参数」一份数据，只改其中一个也必须一起重新解析：
        // 先取当前行做合并，再按新类型校验，最后把两者都写成规范值。这样
        // 不会出现「kind 是新的一半、参数还是旧的一半」的错位配置。
        if need_rule {
            let existing = existing.as_ref().ok_or_else(|| invalid("检查项不存在"))?;
            let old_kind = ExpectKind::from_i16(existing.expect_kind)
                .ok_or_else(|| invalid(format!("未知判据类型: {}", existing.expect_kind)))?;
            let kind = modify_dto.expect_kind.unwrap_or(old_kind);
            // 只有「类型没变」时才允许沿用旧参数；类型变了却只传 kind，旧参数
            // 属于上一个判据，继续沿用会把用户刚切过去的检查方式又配错。
            let raw: Option<String> = match (&modify_dto.expect_json, modify_dto.expect_kind) {
                (Some(Some(value)), _) => Some(value.clone()),
                (Some(None), _) => None,
                (None, Some(new_kind)) if new_kind == old_kind => existing.expect_json.clone(),
                (None, Some(_)) => None,
                (None, None) => existing.expect_json.clone(),
            };
            let rule = ExpectRule::parse(kind, raw.as_deref()).map_err(invalid)?;
            if let ExpectRule::RowsetMatch { expect_sql } = &rule {
                ensure_read_only(expect_sql).map_err(invalid)?;
            }
            modify_dto.expect_kind = Some(kind);
            modify_dto.expect_json = Some(rule.to_json());
            parsed_rule = Some(rule);
        }

        // 快照只做长度与 JSON 对象边界校验，不解析 AST、不参与 SQL 预检或执行。
        // 外层 None 表示本次未提交，必须保留为 NotSet，避免只改名称时误清空。
        if let Some(query_builder_json) = modify_dto.query_builder_json {
            modify_dto.query_builder_json = Some(normalize_query_builder_json(query_builder_json)?);
        }

        if need_precheck {
            let existing = existing.as_ref().ok_or_else(|| invalid("检查项不存在"))?;
            let sql = modify_dto
                .check_sql
                .as_deref()
                .unwrap_or(existing.check_sql.as_str());
            let datasource_id = modify_dto
                .datasource_id
                .map(|id| id.0)
                .unwrap_or_else(|| u64::try_from(existing.datasource_id).unwrap_or(0));
            precheck_sql(datasource_id, sql, db).await?;
            let effective_rule = parsed_rule.clone().or_else(|| {
                ExpectKind::from_i16(existing.expect_kind)
                    .and_then(|kind| ExpectRule::parse(kind, existing.expect_json.as_deref()).ok())
            });
            if let Some(ExpectRule::RowsetMatch { expect_sql }) = effective_rule {
                precheck_sql(datasource_id, &expect_sql, db).await?;
            }
        }
        Ok(modify_dto)
    }

    /// # 写后同步报警策略
    ///
    /// 每条检查项有自己的事件码，策略必须随检查项一起存在。这里放在事务提交
    /// 之后：策略登记走 HTTP，不能让网络抖动回滚已经落库的检查项。失败只记
    /// 日志，下一次写或进程启动时会再幂等补一次（已存在就跳过）。
    async fn after_write_hook() {
        let Ok(config) = get_app_config() else {
            return;
        };
        if get_alarm_api_client().is_err() {
            return;
        }
        if let Err(error) = DccAlarmUtils::setup(&config.dcc.alarm).await {
            warn!("检查项写后同步报警策略失败: {error:#}");
        }
    }

    // ========================================================================
    // 动作：立即执行 / 试跑 / 静默 / 总览
    // ========================================================================

    /// # 立即执行
    ///
    /// 不等周期，逐条跑一次并照常落库、照常报警。停用项不执行；手动执行不改
    /// `next_check_ms`，只是「看一眼现在」，不会把原定周期整体后推。
    pub async fn run_now(dto: DccCheckRunDto, operator: u64) -> Result<Ro<String>, SvcError> {
        let db = get_db_conn()?;
        let now = now_ms();
        let mut ok = 0usize;
        let mut failed = 0usize;
        let mut skipped = 0usize;
        for id in dto.ids {
            match ItemEntity::find_by_id(i64::try_from(id.0).unwrap_or(i64::MAX))
                .one(db.as_ref())
                .await
                .map_err(db_err)?
            {
                Some(item) if !item.enabled => {
                    skipped += 1;
                    warn!("检查项<{}> 已停用，立即执行跳过", item.code);
                }
                Some(item) => match Self::check_one(&item, now, true, operator).await {
                    Ok(()) => ok += 1,
                    Err(e) => {
                        failed += 1;
                        warn!("检查项<{}> 立即执行失败: {e:#}", item.code);
                    }
                },
                None => {
                    failed += 1;
                    warn!("检查项 {id} 不存在，跳过");
                }
            }
        }
        let detail = format!("成功 {ok} 条，失败 {failed} 条，跳过停用 {skipped} 条");
        if failed > 0 || skipped > 0 {
            // 前端统一按 Ro.result != 1 走错误提示，不再弹绿色「执行完成」
            Ok(Ro::fail(format!("立即执行未全部完成：{detail}")).detail(Some(detail)))
        } else {
            Ok(Ro::success(format!("执行完成：{detail}")))
        }
    }

    /// # 试跑已保存的检查项
    ///
    /// 不落 run、不改状态、不报警；执行错误也直接放在结果里返回，便于在线编辑
    /// SQL 后立刻看到原因。
    pub async fn test(dto: DccCheckTestDto) -> Result<Ro<DccCheckTestVo>, SvcError> {
        let db = get_db_conn()?;
        let item = ItemEntity::find_by_id(i64::try_from(dto.id.0).unwrap_or(i64::MAX))
            .one(db.as_ref())
            .await
            .map_err(db_err)?
            .ok_or_else(|| SvcError::NotFound(format!("检查项 {} 不存在", dto.id)))?;
        let now = now_ms();
        let started = now_ms();

        let rule = match rule_of_item(&item) {
            Ok(rule) => rule,
            Err(e) => return Ok(test_error(format!("{e:#}"), started, now)),
        };

        let ds = DsEntity::find()
            .filter(DsColumn::Id.eq(item.datasource_id))
            .one(db.as_ref())
            .await
            .map_err(db_err)?
            .ok_or_else(|| SvcError::NotFound(format!("数据源 {} 不存在", item.datasource_id)))?;
        if !ds.enabled {
            return Ok(test_error(
                format!("数据源<{}> 已停用，试跑未执行", ds.name),
                started,
                now,
            ));
        }

        let pool = match pool_for(&ds).await {
            Ok(pool) => pool,
            Err(e) => return Ok(test_error(format!("{e:#}"), started, now)),
        };

        match evaluate_with_pool(
            &pool,
            &item.check_sql,
            &rule,
            item.timeout_ms,
            item.sample_limit,
            now,
        )
        .await
        {
            Ok(outcome) => Ok(test_success(outcome, started, now)),
            Err(e) => Ok(test_error(format!("{e:#}"), started, now)),
        }
    }

    /// # 试跑「尚未保存」的草稿
    ///
    /// 界面上的「试跑当前配置」走这里：SQL、判据、超时都可以是正在编辑的值，
    /// 不落库、不改状态、不报警。参数本身不合法直接 400，避免把配置错误当成
    /// 数据库错误来回排查。
    pub async fn test_draft(dto: DccCheckTestDraftDto) -> Result<Ro<DccCheckTestVo>, SvcError> {
        let db = get_db_conn()?;
        ensure_read_only(&dto.check_sql).map_err(invalid)?;
        if !(1..=200).contains(&dto.sample_limit) {
            return Err(invalid("样本行数上限必须在 1~200 之间"));
        }
        if !(100..=60_000).contains(&dto.timeout_ms) {
            return Err(invalid("试跑超时必须在 100~60000 毫秒之间"));
        }
        let rule =
            ExpectRule::parse(dto.expect_kind, dto.expect_json.as_deref()).map_err(invalid)?;
        if let ExpectRule::RowsetMatch { expect_sql } = &rule {
            ensure_read_only(expect_sql).map_err(invalid)?;
        }
        ensure_datasource(dto.datasource_id.0, db.as_ref()).await?;

        let ds = DsEntity::find()
            .filter(DsColumn::Id.eq(i64::try_from(dto.datasource_id.0).unwrap_or(i64::MAX)))
            .one(db.as_ref())
            .await
            .map_err(db_err)?
            .ok_or_else(|| invalid(format!("数据源 {} 不存在", dto.datasource_id.0)))?;

        let now = now_ms();
        let started = now_ms();
        let pool = match pool_for(&ds).await {
            Ok(pool) => pool,
            Err(e) => return Ok(test_error(format!("{e:#}"), started, now)),
        };
        let timeout_ms = i64::try_from(dto.timeout_ms).unwrap_or(10_000);

        match evaluate_with_pool(
            &pool,
            &dto.check_sql,
            &rule,
            timeout_ms,
            dto.sample_limit,
            now,
        )
        .await
        {
            Ok(outcome) => Ok(test_success(outcome, started, now)),
            Err(e) => Ok(test_error(format!("{e:#}"), started, now)),
        }
    }

    /// # 静默 / 取消静默
    ///
    /// 只改 `silence_until_ms`：到点前报警照常落库/合并，但不发通知。取消时明确
    /// 写 NULL，不能靠填一个过去时间「假装取消」。
    pub async fn silence(
        dto: DccCheckSilenceDto,
        operator: U64,
    ) -> Result<Ro<DccCheckItemVo>, SvcError> {
        let silence_until = if dto.cancel {
            Some(None)
        } else {
            if dto.silence_until_ms <= now_ms() {
                return Err(invalid("静默截止时间必须晚于当前时间"));
            }
            Some(Some(U64(dto.silence_until_ms)))
        };
        let modify_dto = DccCheckItemModifyDto {
            id: Some(dto.id),
            _current_user_id: operator,
            silence_until_ms: silence_until,
            remark: Some(dto.remark),
            ..Default::default()
        };
        Self::modify::<DatabaseConnection>(modify_dto, None).await
    }

    /// # 按分组树分页
    ///
    /// 选中父分组时按整棵子树筛，而不是只筛直属检查项；`treeCode` 为空查全部，
    /// `__ungrouped` 查未分组。数据源与关键字条件叠加，关键字只匹配编码/名称。
    pub async fn page_by_group(
        dto: crate::dto::DccCheckGroupPageDto,
    ) -> Result<Ro<robotech::api::PageRx<crate::vo::DccCheckItemVo>>, SvcError> {
        use robotech::api::PageRx;
        use sea_orm::QueryFilter;

        let db = get_db_conn()?;
        let mut query = ItemEntity::find();
        if let Some(tree_code) = dto.tree_code.as_deref() {
            if tree_code == "__ungrouped" {
                query = query.filter(ItemColumn::GroupId.is_null());
            } else {
                let subtree_ids: Vec<i64> = crate::mo::dcc_check_group::Entity::find()
                    .filter(crate::mo::dcc_check_group::Column::TreeCode.starts_with(tree_code))
                    .all(db.as_ref())
                    .await
                    .map_err(db_err)?
                    .into_iter()
                    .map(|g| g.id)
                    .collect();
                if subtree_ids.is_empty() {
                    return Ok(Ro::success("查询成功".to_string()).extra(Some(
                        PageRx::builder()
                            .page_num(U64(1))
                            .total(U64(0))
                            .list(Vec::new())
                            .build(),
                    )));
                }
                query = query.filter(ItemColumn::GroupId.is_in(subtree_ids));
            }
        }
        if let Some(datasource_id) = dto.datasource_id {
            query = query.filter(ItemColumn::DatasourceId.eq(datasource_id.to_db_value()));
        }
        if let Some(keyword) = dto.keyword.as_deref().map(str::trim).filter(|v| !v.is_empty()) {
            // 多关键字 AND + 单关键字跨列 OR（大小写不敏感、通配符按字面量）统一走 robotech。
            query = query.filter(robotech::dao::build_like_condition(
                keyword,
                &[ItemColumn::Code, ItemColumn::Name],
            ));
        }
        let page_num = dto.page_num.unwrap_or(1).max(1);
        let page_size = dto.page_size.unwrap_or(10).clamp(1, 200);
        let total = query.clone().count(db.as_ref()).await.map_err(db_err)?;
        let rows = query
            .order_by_asc(ItemColumn::Code)
            .offset((page_num - 1) * page_size)
            .limit(page_size)
            .all(db.as_ref())
            .await
            .map_err(db_err)?;
        let list = rows
            .into_iter()
            .map(crate::vo::DccCheckItemVo::from)
            .collect();
        Ok(Ro::success("查询成功".to_string()).extra(Some(
            PageRx::builder()
                .page_num(U64(page_num))
                .total(U64(total))
                .list(list)
                .build(),
        )))
    }

    /// # 扫描计划配置
    ///
    /// 只读：tick 是部署参数，检查项周期只能是它的整数倍。前端拿它做输入约束，
    /// 避免运营填 45 秒却以为每 45 秒跑一次。
    pub async fn scan_config() -> Result<Ro<DccScanConfigVo>, SvcError> {
        let config = get_app_config()?.dcc.clone();
        let tick_ms = config
            .scan
            .job
            .interval_duration
            .map(|d| u64::try_from(d.as_millis()).unwrap_or(30_000))
            .unwrap_or(30_000);
        Ok(
            Ro::success("查询成功".to_string()).extra(Some(DccScanConfigVo {
                job_name: config.scan.job.name.clone(),
                executor_code: config.scan.job.executor_code.clone(),
                tick_ms,
                concurrency: config.scan.concurrency,
            })),
        )
    }

    /// # 总览
    ///
    /// 一次扫表拿到界面顶部的计数器，不做缓存：数据量是「检查项」级别，不该
    /// 为了省一次查询引入一致性问题。
    pub async fn overview() -> Result<Ro<DccOverviewVo>, SvcError> {
        let db = get_db_conn()?;
        let now = i64::try_from(now_ms()).unwrap_or(i64::MAX);

        let item_total = ItemEntity::find()
            .count(db.as_ref())
            .await
            .map_err(db_err)?;
        let item_enabled = ItemEntity::find()
            .filter(ItemColumn::Enabled.eq(true))
            .count(db.as_ref())
            .await
            .map_err(db_err)?;
        let datasource_total = DsEntity::find().count(db.as_ref()).await.map_err(db_err)?;
        let silenced_count = ItemEntity::find()
            .filter(ItemColumn::Enabled.eq(true))
            .filter(ItemColumn::SilenceUntilMs.gt(now))
            .count(db.as_ref())
            .await
            .map_err(db_err)?;

        let states = StateEntity::find().all(db.as_ref()).await.map_err(db_err)?;
        let normal_count = states
            .iter()
            .filter(|s| s.status == CheckStatus::Normal.value())
            .count() as u64;
        let breached_count = states
            .iter()
            .filter(|s| s.status == CheckStatus::Breached.value())
            .count() as u64;
        let error_count = states
            .iter()
            .filter(|s| s.status == CheckStatus::Error.value())
            .count() as u64;

        Ok(
            Ro::success("统计成功".to_string()).extra(Some(DccOverviewVo {
                item_total,
                item_enabled,
                datasource_total,
                normal_count,
                breached_count,
                error_count,
                silenced_count,
            })),
        )
    }

    // ========================================================================
    // 扫描主流程（jobx 执行器调用）
    // ========================================================================

    /// # 扫描一轮
    ///
    /// 1. 取所有启用的检查项与状态，挑出 `next_check_ms <= now` 的（首次没有状态
    ///    也算到点）；
    /// 2. 并发执行（`[dcc.scan].concurrency`），单条失败只记日志并落为「执行失败」，
    ///    不影响整轮；
    /// 3. `sync_alarms`：状态迁移才动报警（成立 / 恢复 / 巡检终止）；
    /// 4. 清理已删除检查项的状态行（先给它挂着的报警收尾）；
    /// 5. 清理超过保留天数的运行记录。
    pub async fn scan_once() -> anyhow::Result<String> {
        let db = get_db_conn()?;
        let now = now_ms();
        let now_i = i64::try_from(now).unwrap_or(i64::MAX);
        let config = get_app_config()?.dcc.clone();

        let items: Vec<ItemModel> = ItemEntity::find().all(db.as_ref()).await?;
        let states = StateEntity::find().all(db.as_ref()).await.map_err(db_err)?;
        // 「停用数据源」必须是服务端语义：整轮扫描连池都不为它建，存量检查项
        // 不再产生运行记录；它挂着的报警由 `sync_alarms` 以「巡检终止」收尾。
        let enabled_ds_ids: HashSet<i64> = DsEntity::find()
            .filter(DsColumn::Enabled.eq(true))
            .all(db.as_ref())
            .await?
            .into_iter()
            .map(|ds| ds.id)
            .collect();
        let state_map: HashMap<i64, i64> = states
            .iter()
            .map(|s| (s.item_id, s.next_check_ms))
            .collect();

        let mut due = Vec::new();
        let mut skipped_by_ds = 0usize;
        for item in &items {
            if !item.enabled {
                continue;
            }
            if !enabled_ds_ids.contains(&item.datasource_id) {
                skipped_by_ds += 1;
                continue;
            }
            // 没有状态 = 新检查项，第一轮就执行
            if state_map.get(&item.id).is_none_or(|next| *next <= now_i) {
                due.push(item.clone());
            }
        }

        let semaphore = Arc::new(tokio::sync::Semaphore::new(
            usize::try_from(config.scan.concurrency.max(1)).unwrap_or(1),
        ));
        let mut set = JoinSet::new();
        for item in due {
            let permit = semaphore.clone().acquire_owned().await?;
            set.spawn(async move {
                let _permit = permit;
                Self::check_one(&item, now, false, SYS_OPERATOR_USER_ID).await
            });
        }

        let mut executed = 0usize;
        let mut failed = 0usize;
        while let Some(result) = set.join_next().await {
            match result {
                Ok(Ok(())) => executed += 1,
                Ok(Err(e)) => {
                    failed += 1;
                    error!("检查项执行失败: {e:#}");
                }
                Err(e) => {
                    failed += 1;
                    error!("检查项任务 panic/取消: {e}");
                }
            }
        }

        Self::sync_alarms(&items, &enabled_ds_ids, now).await?;
        Self::cleanup_orphan_states(db.as_ref(), &items).await?;
        Self::cleanup_history(db.as_ref(), now_i, config.scan.history_retention_days).await?;

        Ok(format!(
            "本轮执行 {executed} 项，失败 {failed} 项，数据源停用跳过 {skipped_by_ds} 项"
        ))
    }

    /// # 执行一个检查项
    ///
    /// `manual=true` 表示用户主动「立即执行」：照常落运行记录与状态，但不动
    /// `next_check_ms`，避免把周期任务整体后推。
    async fn check_one(
        item: &ItemModel,
        now: u64,
        manual: bool,
        operator: u64,
    ) -> anyhow::Result<()> {
        let started = now_ms();
        let db = get_db_conn()?;

        let ds = DsEntity::find()
            .filter(DsColumn::Id.eq(item.datasource_id))
            .one(db.as_ref())
            .await?;
        let Some(ds) = ds else {
            let outcome = error_outcome(format!("数据源 {} 不存在", item.datasource_id));
            let message = outcome.error_text();
            Self::persist(
                item,
                &outcome,
                now,
                elapsed_ms(started),
                Some(message.as_str()),
                manual,
                operator,
            )
            .await?;
            return Ok(());
        };
        if !ds.enabled {
            // 手动执行也要给明确原因，不能让用户以为「跑了但没异常」。
            let outcome = error_outcome(format!("数据源<{}> 已停用，检查未执行", ds.name));
            let message = outcome.error_text();
            Self::persist(
                item,
                &outcome,
                now,
                elapsed_ms(started),
                Some(message.as_str()),
                manual,
                operator,
            )
            .await?;
            return Ok(());
        }

        let pool = match pool_for(&ds).await {
            Ok(pool) => pool,
            Err(e) => {
                let outcome = error_outcome(format!("{e:#}"));
                let message = outcome.error_text();
                Self::persist(
                    item,
                    &outcome,
                    now,
                    elapsed_ms(started),
                    Some(message.as_str()),
                    manual,
                    operator,
                )
                .await?;
                return Ok(());
            }
        };

        let outcome = match rule_of_item(item) {
            Ok(rule) => match evaluate_with_pool(
                &pool,
                &item.check_sql,
                &rule,
                item.timeout_ms,
                item.sample_limit,
                now,
            )
            .await
            {
                Ok(outcome) => outcome,
                Err(e) => error_outcome(format!("{e:#}")),
            },
            Err(e) => error_outcome(format!("{e:#}")),
        };
        let error_msg = if outcome.status == CheckStatus::Error {
            Some(outcome.error_text())
        } else {
            None
        };
        Self::persist(
            item,
            &outcome,
            now,
            elapsed_ms(started),
            error_msg.as_deref(),
            manual,
            operator,
        )
        .await?;
        Ok(())
    }

    /// # 落库：运行记录 + 当前状态
    async fn persist(
        item: &ItemModel,
        outcome: &EvalOutcome,
        now: u64,
        duration_ms: i32,
        error_msg: Option<&str>,
        manual: bool,
        operator: u64,
    ) -> anyhow::Result<()> {
        let db = get_db_conn()?;
        let now_i = i64::try_from(now).unwrap_or(i64::MAX);
        let operator = i64::try_from(operator).unwrap_or(0);

        let prev = StateEntity::find()
            .filter(StateColumn::ItemId.eq(item.id))
            .one(db.as_ref())
            .await?;

        let run = RunActiveModel {
            id: Set(i64::try_from(next_id()?).unwrap_or(i64::MAX)),
            item_id: Set(item.id),
            check_ms: Set(now_i),
            status: Set(outcome.status.value()),
            actual_json: Set(Some(outcome.actual_json.clone())),
            sample_json: Set(outcome.sample_json.clone()),
            row_count: Set(outcome.row_count),
            duration_ms: Set(duration_ms),
            error_msg: Set(error_msg.map(str::to_string)),
            creater_id: Set(operator),
            create_ms: Set(now_i),
            updater_id: Set(operator),
            update_ms: Set(now_i),
        };
        run.insert(db.as_ref()).await?;

        let was_breached = prev
            .as_ref()
            .is_some_and(|p| p.status == CheckStatus::Breached.value());
        let breach_since_ms = if outcome.status == CheckStatus::Breached {
            prev.as_ref()
                .and_then(|p| {
                    if was_breached {
                        p.breach_since_ms
                    } else {
                        None
                    }
                })
                .or(Some(now_i))
        } else {
            None
        };
        let recovered_ms = match outcome.status {
            CheckStatus::Normal
                if prev.is_some()
                    && prev
                        .as_ref()
                        .is_some_and(|p| p.status != CheckStatus::Normal.value()) =>
            {
                Some(now_i)
            }
            CheckStatus::Normal => prev.as_ref().and_then(|p| p.recovered_ms),
            _ => None,
        };
        let breach_count = if outcome.status.is_alarming() {
            prev.as_ref()
                .map_or(1, |p| p.breach_count.saturating_add(1))
        } else {
            0
        };

        let prev_last_ok = prev.as_ref().and_then(|p| p.last_ok_ms);
        // 报警的两个标记（`last_alert_ms` = 最近一次上报成功的时间、
        // `alerted_status` = 报的是哪种状态）**不在这里维护**：它们只在
        // `sync_alarms` 里、且只在报警中心确认「上报成立」或「收尾完成」之后才写。
        //
        // 这一点很要紧。如果这里按状态顺手把它们清掉（比如一看到状态变化就当
        // 「需要重报」而清空），那么「报警中心已经收下前一条报警、新的重报又失败」
        // 这个时刻，dcc 就不再知道那条报警的存在——数据后来恢复正常时不会有人去
        // 收尾，它就永久挂在报警中心。所以这里一律保留原值。
        // 手动执行只更新「这次看到什么」，不改调度：有状态就沿用原值，没有状态
        // 就让下一轮 tick 立刻把它当作到点项，而不是凭空排出一个新周期。
        let next_check_ms = if manual {
            prev.as_ref().map(|p| p.next_check_ms).unwrap_or(now_i)
        } else {
            now_i.saturating_add(item.interval_ms)
        };
        match prev {
            Some(prev) => {
                let mut active: StateActiveModel = prev.into_active_model();
                active.status = Set(outcome.status.value());
                active.breach_since_ms = Set(breach_since_ms);
                active.last_ok_ms = Set(if outcome.status == CheckStatus::Normal {
                    Some(now_i)
                } else {
                    prev_last_ok
                });
                active.last_run_ms = Set(Some(now_i));
                active.next_check_ms = Set(next_check_ms);
                active.breach_count = Set(breach_count);
                active.recovered_ms = Set(recovered_ms);
                active.actual_json = Set(Some(outcome.actual_json.clone()));
                active.sample_json = Set(outcome.sample_json.clone());
                active.error_msg = Set(error_msg.map(str::to_string));
                active.updater_id = Set(operator);
                active.update_ms = Set(now_i);
                active.update(db.as_ref()).await?;
            }
            None => {
                let active = StateActiveModel {
                    id: Set(i64::try_from(next_id()?).unwrap_or(i64::MAX)),
                    item_id: Set(item.id),
                    status: Set(outcome.status.value()),
                    breach_since_ms: Set(breach_since_ms),
                    last_ok_ms: Set((outcome.status == CheckStatus::Normal).then_some(now_i)),
                    last_run_ms: Set(Some(now_i)),
                    next_check_ms: Set(next_check_ms),
                    breach_count: Set(breach_count),
                    last_alert_ms: Set(None),
                    alerted_status: Set(None),
                    recovered_ms: Set(recovered_ms),
                    actual_json: Set(Some(outcome.actual_json.clone())),
                    sample_json: Set(outcome.sample_json.clone()),
                    error_msg: Set(error_msg.map(str::to_string)),
                    creater_id: Set(operator),
                    create_ms: Set(now_i),
                    updater_id: Set(operator),
                    update_ms: Set(now_i),
                };
                active.insert(db.as_ref()).await?;
            }
        }
        Ok(())
    }

    /// # 报警同步：把状态表上的结局推给报警中心
    ///
    /// 判断只用一个字段：`dcc_check_state.alerted_status`——「报警中心那边还挂着
    /// 一条报警，它是给哪种状态报的」。空值表示没有未收尾的报警。
    ///
    /// | 检查项 | alerted_status | 动作 |
    /// |--------|----------------|------|
    /// | 异常 / 执行失败 | 空 | 上报成立（首次异常、上一轮上报失败的重试） |
    /// | 异常 / 执行失败 | 别的状态 | 重报一次：异常和执行失败的报警级别不同，得跟着变 |
    /// | 异常 / 执行失败 | 就是当前状态 | 不动。报警已经在了，没有人会替它销警 |
    /// | 正常 | 有值 | 上报结束（`Recovered`）——这是唯一的「恢复」出口 |
    /// | 检查项/数据源已停用 | 有值 | 上报结束（`Stopped`）——巡检终止，不是恢复 |
    /// | 正常 | 空 | 不动 |
    ///
    /// ## 为什么不再每轮重报
    ///
    /// 旧做法是「异常期间每轮 trigger 续命」，靠合并窗口活着。那有两个毛病：
    /// 一是把「上报中断」和「数据正常」混成同一个结局（谁都可能先到）；二是
    /// 每条检查项每轮都写一条事件日志、把「触发次数」刷成几百。现在策略是
    /// `auto_recover = false`：报警不靠续命活着，只在状态真的变了的时候才动，
    /// 而它要结束，只能由这里明说。
    ///
    /// ## 标记只在报警中心确认后才改
    ///
    /// `alerted_status` 与 `last_alert_ms` 只在上报/收尾**成功返回之后**才写。
    /// 失败一律保持原样，下一轮自然重试——这样「报警中心已收下、我们却以为没
    /// 报成」和反向的错位都不会出现，也就不会留下一条谁也收不了的孤儿报警。
    ///
    /// ## 并发与截止
    ///
    /// 与扫描一样按 `[dcc.scan].concurrency` 有界并发，整轮受
    /// `alarm_sync_timeout_ms` 截止。超时只放弃剩余项，不做任何标记变更。
    async fn sync_alarms(
        items: &[ItemModel],
        enabled_ds_ids: &HashSet<i64>,
        now: u64,
    ) -> anyhow::Result<()> {
        let db = get_db_conn()?;
        let states = StateEntity::find().all(db.as_ref()).await.map_err(db_err)?;
        let item_map: HashMap<i64, &ItemModel> = items.iter().map(|i| (i.id, i)).collect();
        // 数据源名一次查全：报警中心抖动时每条都要再查元库，会把扫描轮次拖爆。
        let ds_names: HashMap<i64, String> = DsEntity::find()
            .all(db.as_ref())
            .await
            .map_err(db_err)?
            .into_iter()
            .map(|ds| (ds.id, ds.name))
            .collect();
        let now_i = i64::try_from(now).unwrap_or(i64::MAX);
        let scan = get_app_config()?.dcc.scan.clone();
        let concurrency = usize::try_from(scan.concurrency.max(1)).unwrap_or(4);
        let deadline = Duration::from_millis(scan.alarm_sync_timeout_ms.max(100));

        // 一条任务要的全部数据都在这里，避免把 `&StateModel` 借进 spawn。
        #[derive(Clone)]
        enum AlarmTask {
            Report,
            Close(AlarmCloseKind, String),
        }
        struct AlarmJob {
            item: ItemModel,
            status: CheckStatus,
            actual: String,
            sample: Option<String>,
            row_count: i64,
            error: Option<String>,
            ds_name: Option<String>,
            state: StateActiveModel,
            task: AlarmTask,
        }

        let mut jobs: Vec<AlarmJob> = Vec::new();
        for state in states {
            let Some(status) = CheckStatus::from_i16(state.status) else {
                continue;
            };
            // 检查项已删除：报警的收口交给 `cleanup_orphan_states`（那里还剩
            // item_id，可以由它推出事件码），这里只跳过。
            let Some(item) = item_map.get(&state.item_id) else {
                continue;
            };
            let has_open_alert = state.alerted_status.is_some();
            let alert_is_current = state.alerted_status == Some(state.status);
            let inspected = item.enabled && enabled_ds_ids.contains(&item.datasource_id);

            let task = if !inspected {
                if !has_open_alert {
                    continue;
                }
                // 停用检查项 / 停用数据源：巡检到此为止。报警必须显式收尾，
                // 但不能写成「恢复」——数据可能还是坏的，只是没人再看它了。
                let reason = if !item.enabled {
                    format!("{}已停用", item.name)
                } else {
                    format!("{}的数据源已停用", item.name)
                };
                AlarmTask::Close(AlarmCloseKind::Stopped, reason)
            } else if status.is_alarming() {
                if alert_is_current {
                    continue;
                }
                AlarmTask::Report
            } else if has_open_alert {
                // 数据恢复正常：这是唯一能产生「已恢复」的路径。
                AlarmTask::Close(
                    AlarmCloseKind::Recovered,
                    format!("{}已恢复正常", item.name),
                )
            } else {
                continue;
            };

            let row_count = state
                .actual_json
                .as_deref()
                .and_then(|raw| serde_json::from_str::<serde_json::Value>(raw).ok())
                .and_then(|v| v.get("rowCount").and_then(serde_json::Value::as_i64))
                .unwrap_or(0);
            let actual = state
                .actual_json
                .clone()
                .unwrap_or_else(|| "{}".to_string());
            jobs.push(AlarmJob {
                item: (*item).clone(),
                status,
                actual,
                sample: state.sample_json.clone(),
                row_count,
                error: state.error_msg.clone(),
                ds_name: ds_names.get(&item.datasource_id).cloned(),
                state: state.into_active_model(),
                task,
            });
        }

        let mut tasks = JoinSet::new();
        let send_all = async {
            let mut next = 0usize;
            while next < jobs.len() || !tasks.is_empty() {
                while tasks.len() < concurrency && next < jobs.len() {
                    let job = &jobs[next];
                    let item = job.item.clone();
                    let status = job.status;
                    let actual = job.actual.clone();
                    let sample = job.sample.clone();
                    let row_count = job.row_count;
                    let error = job.error.clone();
                    let ds_name = job.ds_name.clone();
                    let active = job.state.clone();
                    let task = job.task.clone();
                    next += 1;
                    tasks.spawn(async move {
                        let (is_report, result) = match task {
                            AlarmTask::Report => (
                                true,
                                DccAlarmUtils::send(
                                    &item,
                                    status,
                                    &actual,
                                    sample.as_deref(),
                                    row_count,
                                    error.as_deref(),
                                    ds_name.as_deref(),
                                )
                                .await,
                            ),
                            AlarmTask::Close(kind, reason) => (
                                false,
                                DccAlarmUtils::close(&item.event_code, kind, &reason).await,
                            ),
                        };
                        (item.code, status, active, is_report, result)
                    });
                }
                if let Some(joined) = tasks.join_next().await {
                    match joined {
                        Ok((code, status, mut active, is_report, Ok(()))) => {
                            // 上报成功 → 记下「报警还挂着、报的是这个状态」；
                            // 收尾成功 → 清掉这个标记，下一轮不会再重复上报结束。
                            // `last_alert_ms` 是历史线索，收尾时保留不清：页面上
                            // 「上次报警何时」不该在恢复的瞬间变成空。
                            active.alerted_status = Set(if is_report {
                                Some(status.value())
                            } else {
                                None
                            });
                            if is_report {
                                active.last_alert_ms = Set(Some(now_i));
                            }
                            active.updater_id = Set(SYS_OPERATOR_USER_ID as i64);
                            active.update_ms = Set(now_i);
                            active.update(db.as_ref()).await?;
                            let _ = code;
                        }
                        Ok((code, _, _, _, Err(e))) => {
                            warn!("检查项<{code}> 报警同步失败（下一轮重试）: {e:#}");
                        }
                        Err(e) => warn!("报警同步任务异常: {e}"),
                    }
                }
            }
            Ok::<(), anyhow::Error>(())
        };

        match tokio::time::timeout(deadline, send_all).await {
            Ok(Ok(())) => Ok(()),
            Ok(Err(e)) => Err(e),
            Err(_) => {
                tasks.abort_all();
                warn!(
                    "报警同步超过 {}ms，放弃剩余项；下一轮会按状态表重试",
                    deadline.as_millis()
                );
                Ok(())
            }
        }
    }

    /// # 清理已删除检查项留下的状态行
    ///
    /// 删除是硬删，生成的 CRUD 没有级联钩子；状态行留着会继续出现在概览和状态
    /// 列表里，看起来像「删了还在报警」。运行记录保留（那是历史证据），只删状态。
    ///
    /// 但删之前得先把那条报警收掉：检查项没了，就没有任何一轮扫描会再触及它，
    /// 而策略 `auto_recover = false` 意味着报警中心不会替它销警。事件码按主键
    /// 确定生成（`dcc.check.<ID>`），这是检查项被删后仅剩的一条线索，所以要在这里
    /// 用掉它。收尾失败就保留状态行等下一轮，否则那条报警会永久挂着。
    async fn cleanup_orphan_states(
        db: &DatabaseConnection,
        items: &[ItemModel],
    ) -> anyhow::Result<()> {
        let ids: Vec<i64> = items.iter().map(|item| item.id).collect();
        // 先找出孤儿状态行，再决定删不删：检查项已经删了，报警中心那边可能还挂着
        // 一条报警，而它是**不会**被窗口收掉的（策略 `auto_recover = false`）。
        // 事件码由主键确定性生成（`dcc.check.<ID>`），删掉的检查项只剩这一条线索，
        // 所以收尾必须放在这里、在删状态行之前。
        let mut query = StateEntity::find();
        if !ids.is_empty() {
            query = query.filter(StateColumn::ItemId.is_not_in(ids));
        }
        let orphans = query.all(db).await.map_err(db_err)?;

        let mut closed_ids: Vec<i64> = Vec::with_capacity(orphans.len());
        for state in orphans {
            if state.alerted_status.is_some() {
                let event_code = DccAlarmUtils::event_code_of(state.item_id);
                if let Err(e) = DccAlarmUtils::close(
                    &event_code,
                    AlarmCloseKind::Stopped,
                    "检查项已删除，巡检终止",
                )
                .await
                {
                    // 收尾失败就先留着状态行，下一轮再试；直接删会让那条报警
                    // 永远挂在那里，谁也说不清它为什么结束不了。
                    warn!(
                        "孤儿检查项 {} 的报警收尾失败，保留状态行下一轮重试: {e:#}",
                        state.item_id
                    );
                    continue;
                }
            }
            closed_ids.push(state.id);
        }

        if !closed_ids.is_empty() {
            StateEntity::delete_many()
                .filter(StateColumn::Id.is_in(closed_ids))
                .exec(db)
                .await
                .map_err(db_err)?;
        }
        Ok(())
    }

    /// # 清理过期运行记录
    async fn cleanup_history(
        db: &DatabaseConnection,
        now_i: i64,
        retention_days: u32,
    ) -> anyhow::Result<()> {
        let retention_ms = i64::from(retention_days.max(1)) * 86_400_000;
        let cutoff = now_i.saturating_sub(retention_ms);
        let deleted = RunEntity::delete_many()
            .filter(RunColumn::CheckMs.lt(cutoff))
            .exec(db)
            .await?;
        if deleted.rows_affected > 0 {
            info!(
                "清理过期运行记录 {} 条（保留 {} 天）",
                deleted.rows_affected, retention_days
            );
        }
        Ok(())
    }
}

// ============================================================================
// 辅助
// ============================================================================

fn db_err(error: sea_orm::DbErr) -> SvcError {
    SvcError::Dao(DaoError::Db(error))
}

/// # 检查周期必须是 jobx tick 的整数倍
///
/// 扫描每 tick 挑一次「到点」项，不是每条检查项一个计划；填 45 秒不会更准，只会
/// 被推到下一个 tick。后端也拦一次，避免绕过界面直接调接口。
/// # 校验分组存在
///
/// 分组 ID 由雪花生成，0 已被借去表示「未分组」，所以这里只处理非 0 值。
/// 检查项名称的约束：它同时是报警中心与消息中心里的事件名称
///
/// 报警中心的策略名称有 `VARCHAR(50)` 与唯一键，而名称是我们推过去的，所以约束
/// 必须在源头成立：不在这拦，问题会晚到报警中心才以「策略登记失败」的形式出现，
/// 界面上的检查项看起来一切正常，只是报警永远发不出去。
///
/// 返回去掉首尾空白后的名称，保证写库的值和推给报警中心的值完全一致——差一个
/// 空格，改名同步就会认为「名字变了」而反复改写策略。
async fn ensure_item_name<C: ConnectionTrait>(
    name: &str,
    exclude_id: Option<i64>,
    db: &C,
) -> Result<String, SvcError> {
    let name = name.trim();
    if name.is_empty() {
        return Err(invalid("检查项名称不能为空"));
    }
    // 按字符数算，不用字节数：50 个汉字在库里的 varchar(50) 是合法的。
    if name.chars().count() > ALERT_NAME_MAX_CHARS {
        return Err(invalid(format!(
            "检查项名称不能超过 {ALERT_NAME_MAX_CHARS} 个字（它就是报警中心里的事件名称）"
        )));
    }
    let mut query = ItemEntity::find().filter(ItemColumn::Name.eq(name));
    if let Some(id) = exclude_id {
        query = query.filter(ItemColumn::Id.ne(id));
    }
    if let Some(dup) = query.one(db).await.map_err(db_err)? {
        return Err(invalid(format!(
            "检查项名称「{name}」已被检查项 {} 使用：名称就是报警事件名称，不能重复",
            dup.code
        )));
    }
    Ok(name.to_string())
}

async fn ensure_check_group<C: ConnectionTrait>(group_id: u64, db: &C) -> Result<(), SvcError> {
    let exists = GroupEntity::find()
        .filter(GroupColumn::Id.eq(i64::try_from(group_id).unwrap_or(i64::MAX)))
        .one(db)
        .await
        .map_err(db_err)?
        .is_some();
    if !exists {
        return Err(invalid(format!("分组 {group_id} 不存在")));
    }
    Ok(())
}

fn ensure_interval_multiple(ms: u64) -> Result<(), SvcError> {
    let tick = get_app_config()
        .map(|config| {
            config
                .dcc
                .scan
                .job
                .interval_duration
                .map(|d| u64::try_from(d.as_millis()).unwrap_or(30_000))
                .unwrap_or(30_000)
        })
        .unwrap_or(30_000);
    if ms == 0 || ms % tick != 0 {
        return Err(invalid(format!(
            "检查周期必须是 {tick} 毫秒（jobx tick）的整数倍"
        )));
    }
    Ok(())
}

fn invalid(msg: impl Into<String>) -> SvcError {
    let mut error = validator::ValidationError::new("invalid_check");
    error.message = Some(std::borrow::Cow::Owned(msg.into()));
    SvcError::Validation(error)
}

const QUERY_BUILDER_JSON_MAX_CHARS: usize = 20_000;

/// 规范化仅用于编辑恢复的查询构建器快照。
///
/// `None` 对应显式 null；空串统一写成 NULL。非空值必须是 JSON 对象，长度按
/// 字符数限制。这里不解释快照内部结构，更不会把它转换成执行配置。
fn normalize_query_builder_json(raw: Option<String>) -> Result<Option<String>, SvcError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.chars().count() > QUERY_BUILDER_JSON_MAX_CHARS {
        return Err(invalid(format!(
            "查询构建器快照不能超过 {QUERY_BUILDER_JSON_MAX_CHARS} 个字符"
        )));
    }
    let value: serde_json::Value = serde_json::from_str(&raw)
        .map_err(|error| invalid(format!("查询构建器快照必须是合法 JSON：{error}")))?;
    if !value.is_object() {
        return Err(invalid("查询构建器快照必须是 JSON 对象"));
    }
    Ok(Some(raw))
}

/// # 统一的「执行 SQL + 判据」入口
///
/// 扫描、已保存项试跑、草稿试跑共用这一份逻辑：`rowset-match` 先跑对比 SQL，
/// 其余判据对结果行求值。这样试跑结果与定时扫描不会出现口径差异。
async fn evaluate_with_pool(
    pool: &DatasourcePool,
    sql: &str,
    rule: &ExpectRule,
    timeout_ms: i64,
    sample_limit: i32,
    now: u64,
) -> anyhow::Result<EvalOutcome> {
    let sample_limit = usize::try_from(sample_limit.max(1)).unwrap_or(20);
    let rows = run_sql(pool, sql, timeout_ms).await?;
    if let ExpectRule::RowsetMatch { expect_sql } = rule {
        ensure_read_only(expect_sql).map_err(|e| anyhow::anyhow!(e))?;
        let expect_rows = run_sql(pool, expect_sql, timeout_ms).await?;
        return eval_rowset(&rows, &expect_rows, sample_limit);
    }
    eval_rule(rule, &rows, now, sample_limit)
}

/// 试跑成功：把判据结果转成界面的 VO
fn test_success(outcome: EvalOutcome, started: u64, now: u64) -> Ro<DccCheckTestVo> {
    Ro::success(format!("试跑完成：{}", outcome.status.name_cn())).extra(Some(DccCheckTestVo {
        status: outcome.status,
        actual_json: outcome.actual_json,
        sample_json: outcome.sample_json,
        row_count: outcome.row_count,
        duration_ms: elapsed_ms(started),
        error_msg: None,
        test_ms: now,
    }))
}

/// 试跑失败：执行错误也按「执行失败」状态返回，不伪装成接口 500
fn test_error(message: String, started: u64, now: u64) -> Ro<DccCheckTestVo> {
    Ro::success("试跑失败".to_string()).extra(Some(DccCheckTestVo {
        status: CheckStatus::Error,
        actual_json: "{}".to_string(),
        sample_json: None,
        row_count: 0,
        duration_ms: elapsed_ms(started),
        error_msg: Some(message),
        test_ms: now,
    }))
}

/// # 保存前对目标库做一次语法预检
///
/// 用 `EXPLAIN <sql>` 让目标库自己解析：比通用 SQL 解析器准（方言、`::` 转换、
/// 厂商扩展都不会误判），又不真正执行查询。数据源连不上时**放行并告警**——库
/// 故障不应该连带把规则编辑也锁死；真正执行时仍会落 `Error` 状态并报警。
async fn precheck_sql<C: ConnectionTrait>(id: u64, sql: &str, db: &C) -> Result<(), SvcError> {
    let Some(ds) = DsEntity::find()
        .filter(DsColumn::Id.eq(i64::try_from(id).unwrap_or(i64::MAX)))
        .one(db)
        .await
        .map_err(db_err)?
    else {
        return Ok(());
    };
    let pool = match pool_for(&ds).await {
        Ok(pool) => pool,
        Err(e) => {
            warn!("数据源<{id}> 暂不可用，跳过 SQL 语法预检: {e:#}");
            return Ok(());
        }
    };
    let explain = format!("EXPLAIN {sql}");
    if let Err(e) = run_sql(&pool, &explain, 3_000).await {
        return Err(invalid(format!("SQL 预检失败：{e}")));
    }
    Ok(())
}

async fn ensure_datasource<C: ConnectionTrait>(id: u64, db: &C) -> Result<(), SvcError> {
    let enabled = DsEntity::find()
        .filter(DsColumn::Id.eq(i64::try_from(id).unwrap_or(i64::MAX)))
        .filter(DsColumn::Enabled.eq(true))
        .one(db)
        .await
        .map_err(db_err)?
        .is_some();
    if !enabled {
        return Err(invalid(format!(
            "数据源 {id} 不存在或已停用，请先在数据源页面启用后再引用"
        )));
    }
    Ok(())
}

/// # 执行一条只读查询
///
/// 查询放进独立任务里跑，超时就把任务 abort：`sqlx` 的查询 future 借用了 SQL
/// 字符串，不能直接塞进 `timeout`（需要 `'static`）；用 `spawn` + 拥有所有权的
/// `String` 解决，同时保证超时的那一刻连接真的被掐断，而不是在后台慢慢跑。
async fn run_sql(pool: &DatasourcePool, sql: &str, timeout_ms: i64) -> anyhow::Result<Vec<DsRow>> {
    // 超时、只读事务与方言差异统一在连接池层处理；MySQL/Doris 的建连兼容性
    // 也封在那里，上层只关心「拿到统一的结果行」。
    pool.fetch_readonly_rows(sql, timeout_ms).await
}

fn error_outcome(message: String) -> EvalOutcome {
    EvalOutcome {
        status: CheckStatus::Error,
        actual_json: "{}".to_string(),
        sample_json: None,
        row_count: 0,
        error: Some(message),
    }
}

fn elapsed_ms(started: u64) -> i32 {
    i32::try_from(now_ms().saturating_sub(started)).unwrap_or(i32::MAX)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dic::CheckSeverity;
    use robotech::api::U64;
    use validator::Validate;

    fn valid_add_dto() -> DccCheckItemAddDto {
        DccCheckItemAddDto {
            code: Some("check-code".to_string()),
            event_code: Some("check-event".to_string()),
            name: Some("检查项名称".to_string()),
            datasource_id: Some(U64(1)),
            check_sql: Some("SELECT 1 AS VALUE".to_string()),
            expect_kind: Some(ExpectKind::ExistsNone),
            sample_limit: Some(10),
            severity: Some(CheckSeverity::General),
            interval_ms: Some(U64(1_000)),
            timeout_ms: Some(U64(1_000)),
            enabled: Some(true),
            _current_user_id: U64(1),
            ..Default::default()
        }
    }

    fn object_with_len(len: usize) -> String {
        // {"value":"..."} 的固定外壳为 12 个字符。
        let padding_len = len - 12;
        format!(r#"{{"value":"{}"}}"#, "x".repeat(padding_len))
    }

    #[test]
    fn query_builder_json_is_optional_for_old_add_requests() {
        let dto = valid_add_dto();
        assert_eq!(dto.query_builder_json, None);
        dto.validate().unwrap();

        let json = serde_json::to_value(&dto).unwrap();
        assert!(json.get("queryBuilderJson").is_none());
        let decoded: DccCheckItemAddDto = serde_json::from_value(json).unwrap();
        assert_eq!(decoded.query_builder_json, None);
        decoded.validate().unwrap();
    }

    #[test]
    fn query_builder_json_modify_distinguishes_absent_null_and_value() {
        let absent: DccCheckItemModifyDto = serde_json::from_str(r#"{"id":1}"#).unwrap();
        assert_eq!(absent.query_builder_json, None);
        absent.validate().unwrap();

        let null: DccCheckItemModifyDto =
            serde_json::from_str(r#"{"id":1,"queryBuilderJson":null}"#).unwrap();
        assert_eq!(null.query_builder_json, Some(None));
        null.validate().unwrap();

        let object = r#"{"version":1,"query":{"joins":[]}}"#;
        let valued: DccCheckItemModifyDto = serde_json::from_str(&format!(
            r#"{{"id":1,"queryBuilderJson":{}}}"#,
            serde_json::to_string(object).unwrap()
        ))
        .unwrap();
        assert_eq!(valued.query_builder_json, Some(Some(object.to_string())));
        valued.validate().unwrap();
    }

    #[test]
    fn query_builder_json_dto_enforces_max_length_on_add() {
        let mut dto = valid_add_dto();
        dto.query_builder_json = Some(Some(object_with_len(20_000)));
        assert!(dto.validate().is_ok(), "20000 字符应当通过");

        dto.query_builder_json = Some(Some("x".repeat(20_001)));
        assert!(dto.validate().is_err());
    }

    #[test]
    fn normalize_query_builder_json_accepts_only_json_objects() {
        assert_eq!(normalize_query_builder_json(None).unwrap(), None);
        assert_eq!(
            normalize_query_builder_json(Some(String::new())).unwrap(),
            None
        );

        let object = r#"{"version":1,"rowset":{"actual":{},"expect":{}}}"#;
        assert_eq!(
            normalize_query_builder_json(Some(object.to_string())).unwrap(),
            Some(object.to_string())
        );

        for invalid in ["{", "[]", r#"["join"]"#, r#""scalar""#, "1", "true", "null"] {
            assert!(
                normalize_query_builder_json(Some(invalid.to_string())).is_err(),
                "应当拒绝快照：{invalid}"
            );
        }
    }

    #[test]
    fn normalize_query_builder_json_enforces_length_on_modify() {
        let exact = object_with_len(20_000);
        assert_eq!(exact.chars().count(), 20_000);
        assert_eq!(
            normalize_query_builder_json(Some(exact.clone())).unwrap(),
            Some(exact)
        );
        assert!(normalize_query_builder_json(Some("x".repeat(20_001))).is_err());
    }
}
