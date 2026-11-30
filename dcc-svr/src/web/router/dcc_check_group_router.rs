use robotech::macros::router;

/// # 检查分组路由
///
/// CRUD + 树/计数/面包屑。静态路径排在 `{id}` 之前。
#[router(crud, routes [
    ("/dcc/check-group/tree", get(tree)),
    ("/dcc/check-group/item-count", get(item_count)),
    ("/dcc/check-group/breadcrumb", get(breadcrumb)),
])]
struct DccCheckGroupRouter;
