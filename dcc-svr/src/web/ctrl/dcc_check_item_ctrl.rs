use robotech::cst::user_id_cst::SYS_OPERATOR_USER_ID;
use robotech::macros::ctrl;

/// # 检查项控制器
///
/// CRUD 用于维护规则本身；四个动作分别是立即执行、试跑、静默、总览。静态路径
/// 排在 `{id}` 之前（由路由宏按声明顺序注册），避免 `overview` 被当成 ID。
#[ctrl]
struct DccCheckItemCtrl;

use crate::dto::{
    DccCheckGroupPageDto, DccCheckRunDto, DccCheckSilenceDto, DccCheckTestDraftDto, DccCheckTestDto,
};
use crate::vo::{DccCheckTestVo, DccOverviewVo, DccScanConfigVo};

/// # 当前操作者
///
/// dcc 路由目前仍是匿名的：网关会无条件剥掉客户端自带的 `X-User-Id`，且不会
/// 为不认证的路由注入身份。这里按「有就用、没有就退回系统账号」处理——缺失时
/// 报 400 会让「立即执行 / 静默」在线上直接不可用；退回系统账号只是审计记不到
/// 人，功能仍然可用。等该服务在网关开启认证后，这里自动变成真实用户 ID。
fn current_operator(headers: &HeaderMap) -> robotech::api::U64 {
    get_current_user_id(headers).unwrap_or(robotech::api::U64(SYS_OPERATOR_USER_ID))
}

/// # 立即执行
///
/// 不等周期跑一次，照常落库、照常报警。
#[utoipa::path(
    post,
    path = "/dcc/check-item/run",
    request_body = DccCheckRunDto,
    responses((status = OK, body = Ro<String>))
)]
#[debug_handler]
#[log_call]
pub async fn run_now(
    headers: HeaderMap,
    Json(dto): Json<DccCheckRunDto>,
) -> Result<Json<Ro<String>>, CtrlError> {
    let operator = current_operator(&headers);
    Ok(Json(DccCheckItemSvc::run_now(dto, operator.0).await?))
}

/// # 试跑
///
/// 不落库、不改状态、不报警，只返回这条 SQL 现在判成什么；用于在线编辑 SQL 后
/// 先验证再说。
#[utoipa::path(
    post,
    path = "/dcc/check-item/test",
    request_body = DccCheckTestDto,
    responses((status = OK, body = Ro<DccCheckTestVo>))
)]
#[debug_handler]
#[log_call]
pub async fn test(Json(dto): Json<DccCheckTestDto>) -> Result<Json<Ro<DccCheckTestVo>>, CtrlError> {
    Ok(Json(DccCheckItemSvc::test(dto).await?))
}

/// # 试跑草稿
///
/// 不落库、不改状态、不报警；校验的是「正在编辑」的 SQL 与判据，供保存前
/// 确认这条规则真的按预期工作。
#[utoipa::path(
    post,
    path = "/dcc/check-item/test-draft",
    request_body = DccCheckTestDraftDto,
    responses((status = OK, body = Ro<DccCheckTestVo>))
)]
#[debug_handler]
#[log_call]
pub async fn test_draft(
    Json(dto): Json<DccCheckTestDraftDto>,
) -> Result<Json<Ro<DccCheckTestVo>>, CtrlError> {
    Ok(Json(DccCheckItemSvc::test_draft(dto).await?))
}

/// # 静默
///
/// 到点前该检查项的报警只落库不通知，恢复语义不变。
#[utoipa::path(
    post,
    path = "/dcc/check-item/silence",
    request_body = DccCheckSilenceDto,
    responses((status = OK, body = Ro<DccCheckItemVo>))
)]
#[debug_handler]
#[log_call]
pub async fn silence(
    headers: HeaderMap,
    Json(dto): Json<DccCheckSilenceDto>,
) -> Result<Json<Ro<DccCheckItemVo>>, CtrlError> {
    let operator = current_operator(&headers);
    Ok(Json(DccCheckItemSvc::silence(dto, operator).await?))
}

/// # 按分组树分页
///
/// 选中父分组时按整棵子树筛；`treeCode` 空=全部，`__ungrouped`=未分组。
#[utoipa::path(
    get,
    path = "/dcc/check-item/page-by-group",
    params(
        ("treeCode" = Option<String>, Query, description = "分组树编码；空=全部，__ungrouped=未分组"),
        ("datasourceId" = Option<robotech::api::U64>, Query, description = "数据源 ID；不传=全部"),
        ("keyword" = Option<String>, Query, description = "编码/名称关键字"),
        ("pageNum" = Option<u64>, Query, description = "页码"),
        ("pageSize" = Option<u64>, Query, description = "页大小")
    ),
    responses((status = OK, body = Ro<PageRx<DccCheckItemVo>>))
)]
#[debug_handler]
#[log_call]
pub async fn page_by_group(
    Query(dto): Query<DccCheckGroupPageDto>,
) -> Result<Json<Ro<PageRx<DccCheckItemVo>>>, CtrlError> {
    Ok(Json(DccCheckItemSvc::page_by_group(dto).await?))
}

/// # 扫描计划配置
///
/// 返回 jobx 全局 tick 等只读参数，前端据此把检查周期限制成 tick 的整数倍。
#[utoipa::path(
    get,
    path = "/dcc/check-item/scan-config",
    responses((status = OK, body = Ro<DccScanConfigVo>))
)]
#[debug_handler]
#[log_call]
pub async fn scan_config() -> Result<Json<Ro<DccScanConfigVo>>, CtrlError> {
    Ok(Json(DccCheckItemSvc::scan_config().await?))
}

/// # 总览
///
/// 检查项/数据源数量与正常、异常、执行失败、静默四类计数。
#[utoipa::path(
    get,
    path = "/dcc/check-item/overview",
    responses((status = OK, body = Ro<DccOverviewVo>))
)]
#[debug_handler]
#[log_call]
pub async fn overview() -> Result<Json<Ro<DccOverviewVo>>, CtrlError> {
    Ok(Json(DccCheckItemSvc::overview().await?))
}
