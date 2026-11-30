use alarm_api_client::setup_alarm_api_client;
use anyhow::anyhow;
use config::Value;
use dcc_svr::config::{AppConfig, setup_app_config};
use dcc_svr::utils::DccAlarmUtils;
use dcc_svr::utils::datasource_pool::init_drivers;
use dcc_svr::utils::secret_utils::setup_secret_key;
use dcc_svr::wkr::setup_dcc_config;
use jobx_api_client::setup_jobx_api_client;
use robotech::app::setup_id_worker;
use robotech::db::setup_db_conn;
use robotech::macros::{bootstrap, db_migrate, log_call};
use robotech::redis::setup_redis_conn;
use robotech::web::setup_web_server;
use std::collections::HashMap;
use std::sync::Arc;
use tracing::warn;

bootstrap!(AppConfig);

#[log_call]
async fn setup(
    app_config: &Arc<AppConfig>,
    changed: &Option<HashMap<String, Value>>,
    port: Option<u16>,
    old_pid: Option<u32>,
) -> Result<(), anyhow::Error> {
    let db_url = app_config.db.get_url();
    db_migrate!(db_url);

    setup_app_config(app_config.as_ref().clone(), changed);

    // 连接串加密的主密钥必须最先就绪：数据源写入、扫描建池都要用它。缺了宁可
    // 起不来，也不要跑在「连接串明文落库」的状态上。
    setup_secret_key(&app_config.dcc.security)
        .map_err(|e| anyhow!("[dcc.security] 不合法，拒绝以明文方式保存连接串: {e}"))?;

    // sqlx::Any 默认不注册后端，建池前必须装驱动
    init_drivers();

    setup_id_worker(app_config.id_worker.clone(), changed).await?;
    setup_redis_conn(app_config.redis.clone(), changed).await?;
    setup_db_conn(app_config.db.clone(), changed).await?;
    setup_jobx_api_client(app_config.api.clone(), changed).await?;

    // 报警中心是核心依赖：检查项的意义就是「异常能被看见」。配了就必须登记成功；
    // 没配则告警静默降级（扫描照常跑，状态页照常更新），但启动时要明确告警一次。
    if app_config.api.contains_key("alarm") {
        setup_alarm_api_client(app_config.api.clone(), changed).await?;
        // 必须在扫描计划启动之前完成：策略缺一条，对应级别的报警会被拒收。
        // 首次启动必跑；热更新只在 `[api.alarm]` 这一段变化时补跑——否则「先不
        // 接报警、后补配置」会让进程热更成功但策略一条都没登记。登记本身幂等
        // （只补不改），重复执行没有副作用。
        let alarm_section_changed = changed
            .as_ref()
            .is_some_and(|sections| sections.contains_key("api.alarm"));
        // 报警策略登记失败不应让整个服务起不来：检查、页面和运行记录仍要可用，
        // 否则一条策略配置错误就会把控制台一起打挂。这里明确告警，但不阻断启动；
        // 真正发送报警时仍会因策略缺失失败，需要按日志修复后重启或热更。
        if changed.is_none() || alarm_section_changed {
            if let Err(error) = DccAlarmUtils::setup(&app_config.dcc.alarm).await {
                warn!("报警事件策略登记失败，检查继续运行但报警不可用: {error:#}");
            }
        }
    } else {
        warn!("未配置 [api.alarm]，检查结果只落库不通知（排查阶段允许）");
    }

    setup_web_server(app_config.web.clone(), port, old_pid, changed).await?;
    setup_dcc_config(app_config.dcc.clone(), changed).await?;

    Ok(())
}
