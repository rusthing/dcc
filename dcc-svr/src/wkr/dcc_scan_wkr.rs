//! # 扫描 worker
//!
//! 扫描不自己在进程里起定时器：注册一个 jobx 执行器 + 固定频率计划，由 jobx 按
//! 分组调度、消费组保证单副本执行。这样多副本部署不会重复扫、重复报警。
//!
//! 计划频率（默认 30s）只是「多久复盘一次到点检查项」，每个检查项自己的周期在
//! `dcc_check_item.interval_ms` 里；到期判断与租约在
//! [`DccCheckItemSvc::scan_once`]。

use async_trait::async_trait;
use config::Value;
use jobx_api::vo::JobxTaskVo;
use jobx_api_client::get_jobx_api_client;
use jobx_wkr::{
    JobxTaskHandler, ensure_existing_job_group, ensure_job_group, init_jobx_executor,
    set_jobx_executor_config,
};
use robotech::api::{RO_CODE_WARNING_DUPLICATE_KEY, U64};
use std::collections::HashMap;
use std::sync::Arc;
use tracing::info;

use crate::config::{DCC_JOB_GROUP_REMARK, DccConfig};
use crate::svc::DccCheckItemSvc;

struct ScanHandler;

#[async_trait]
impl JobxTaskHandler for ScanHandler {
    async fn handle(&self, _task: &JobxTaskVo) -> anyhow::Result<String> {
        DccCheckItemSvc::scan_once().await
    }
}

/// # 注册扫描执行器与计划
///
/// 首次配置：注册执行器、确保分组、登记计划（已存在则只确认分组归属）；之后
/// 热更新只替换执行器配置（频率/并发变了要重启才生效的部分会记在日志里）。
pub async fn setup_dcc_config(
    config: DccConfig,
    changed: &Option<HashMap<String, Value>>,
) -> anyhow::Result<()> {
    info!("setup dcc config: group={}", config.job_group_name());

    if changed.is_none() {
        init_jobx_executor(config.scan.executor.clone(), Arc::new(ScanHandler)).await?;

        let group_name = config.job_group_name();
        let group_id = ensure_job_group(&group_name, Some(DCC_JOB_GROUP_REMARK)).await?;
        let jobx_api_client = get_jobx_api_client()?;

        let mut job_add_dto: jobx_api::dto::JobxJobAddDto = config.scan.job.clone().into();
        job_add_dto.group_id = Some(Some(U64::from(group_id)));
        match jobx_api_client.job.add(&job_add_dto).await {
            Ok(ro) if ro.is_ok() => {
                info!("数据检查扫描计划已登记: {}", config.scan.job.name);
            }
            Ok(ro) if ro.is_warn_code(RO_CODE_WARNING_DUPLICATE_KEY) => {
                ensure_existing_job_group(&config.scan.job.name, group_id).await?;
                info!("数据检查扫描计划已存在，分组归属已确认");
            }
            Ok(ro) => anyhow::bail!("数据检查扫描计划登记失败: {ro:?}"),
            Err(e) => anyhow::bail!("数据检查扫描计划登记失败: {e:?}"),
        }
    } else {
        set_jobx_executor_config(config.scan.executor.clone());
    }

    Ok(())
}
