use robotech::macros::router;

/// # 检查项路由
///
/// CRUD + 四个动作。静态路径（`/run`、`/test`、`/silence`、`/overview`）排在
/// `{id}` 之前，否则详情接口会把动作名当成 ID。
#[router(crud, routes [
    ("/dcc/check-item/run", post(run_now)),
    ("/dcc/check-item/test", post(test)),
    ("/dcc/check-item/silence", post(silence)),
    ("/dcc/check-item/overview", get(overview)),
    ("/dcc/check-item/scan-config", get(scan_config)),
    ("/dcc/check-item/groups", get(groups)),
])]
struct DccCheckItemRouter;
