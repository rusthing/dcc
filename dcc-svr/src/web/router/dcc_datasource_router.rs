use robotech::macros::router;

/// # 数据源路由
#[router(crud, routes [
    ("/dcc/datasource/test-connection", post(test_connection)),
    ("/dcc/datasource/test-draft", post(test_draft)),
    ("/dcc/datasource/schema", post(schema)),
])]
struct DccDatasourceRouter;
