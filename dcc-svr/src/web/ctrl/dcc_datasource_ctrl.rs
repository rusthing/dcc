use robotech::macros::ctrl;

/// # 数据源控制器
///
/// CRUD 之外只有「测试连接」一个动作：连接串落库前加密，界面看不到原值，要验证
/// 改完能不能连上就得靠它。
#[ctrl]
struct DccDatasourceCtrl;

use crate::dto::{DccDatasourceSchemaDto, DccDatasourceTestDraftDto, DccDatasourceTestDto};
use crate::vo::DccDatasourceSchemaVo;

/// # 测试数据源连接
///
/// 用已保存的（解密后的）连接串建一次池并跑 `select 1`。连接失败会返回业务错误，
/// 错误信息里带数据源名称，便于在列表上直接定位。
#[utoipa::path(
    post,
    path = "/dcc/datasource/test-connection",
    request_body = DccDatasourceTestDto,
    responses((status = OK, body = Ro<String>))
)]
#[debug_handler]
#[log_call]
pub async fn test_connection(
    Json(dto): Json<DccDatasourceTestDto>,
) -> Result<Json<Ro<String>>, CtrlError> {
    Ok(Json(DccDatasourceSvc::test_connection(dto.id).await?))
}

/// # 试连未保存的数据源草稿
///
/// 新增/编辑弹窗里点「测试连接」时用：按当前表单值直连一次，不落库。
#[utoipa::path(
    post,
    path = "/dcc/datasource/test-draft",
    request_body = DccDatasourceTestDraftDto,
    responses((status = OK, body = Ro<String>))
)]
#[debug_handler]
#[log_call]
pub async fn test_draft(
    Json(dto): Json<DccDatasourceTestDraftDto>,
) -> Result<Json<Ro<String>>, CtrlError> {
    Ok(Json(DccDatasourceSvc::test_draft(dto).await?))
}

/// # 读取数据源表结构
///
/// 返回 schema/表/字段三级列表，供检查项图形化配置选表选字段；只读系统表，
/// 不改业务数据。
#[utoipa::path(
    post,
    path = "/dcc/datasource/schema",
    request_body = DccDatasourceSchemaDto,
    responses((status = OK, body = Ro<DccDatasourceSchemaVo>))
)]
#[debug_handler]
#[log_call]
pub async fn schema(
    Json(dto): Json<DccDatasourceSchemaDto>,
) -> Result<Json<Ro<DccDatasourceSchemaVo>>, CtrlError> {
    Ok(Json(DccDatasourceSvc::schema(dto.id).await?))
}
