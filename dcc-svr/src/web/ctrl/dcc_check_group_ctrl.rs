use robotech::macros::ctrl;

/// # 检查分组控制器
///
/// CRUD 负责树节点的增删改（`parentCode` 决定挂到哪，`treeCode` 由服务端维护），
/// 树接口给界面一次性返回带计数的嵌套结构。
#[ctrl]
struct DccCheckGroupCtrl;

use crate::dto::DccCheckGroupTreeQueryDto;
use crate::vo::DccCheckGroupTreeVo;

/// # 分组树
///
/// 返回全部分组及每组的直属/子树检查项计数，前端直接渲染树。
#[utoipa::path(
    get,
    path = "/dcc/check-group/tree",
    responses((status = OK, body = Ro<serde_json::Value>))
)]
#[debug_handler]
#[log_call]
pub async fn tree() -> Result<Json<Ro<Vec<DccCheckGroupTreeVo>>>, CtrlError> {
    Ok(Json(DccCheckGroupSvc::tree().await?))
}

/// # 分组子树检查项计数
#[utoipa::path(
    get,
    path = "/dcc/check-group/item-count",
    params(("treeCode" = String, Query, description = "分组树编码")),
    responses((status = OK, body = Ro<u64>))
)]
#[debug_handler]
#[log_call]
pub async fn item_count(
    Query(dto): Query<DccCheckGroupTreeQueryDto>,
) -> Result<Json<Ro<u64>>, CtrlError> {
    Ok(Json(DccCheckGroupSvc::item_count(&dto.tree_code).await?))
}

/// # 分组面包屑
///
/// 从根到当前节点的名称数组，用于列表里展示「订单域 / 履约 / 超时」。
#[utoipa::path(
    get,
    path = "/dcc/check-group/breadcrumb",
    params(("treeCode" = String, Query, description = "分组树编码")),
    responses((status = OK, body = Ro<Vec<String>>))
)]
#[debug_handler]
#[log_call]
pub async fn breadcrumb(
    Query(dto): Query<DccCheckGroupTreeQueryDto>,
) -> Result<Json<Ro<Vec<String>>>, CtrlError> {
    Ok(Json(DccCheckGroupSvc::breadcrumb(&dto.tree_code).await?))
}
