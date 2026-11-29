use robotech::macros::router;

/// # 检查项运行记录路由（只读）
#[router(routes [
    ("/dcc/check-run", get(get_by_query_dto)),
    ("/dcc/check-run/ex", get(get_ex_by_query_dto)),
    ("/dcc/check-run/list", get(list_by_query_dto)),
    ("/dcc/check-run/count", get(count_by_query_dto)),
    ("/dcc/check-run/list-ex", get(list_ex_by_query_dto)),
    ("/dcc/check-run/page", get(page_by_query_dto)),
    ("/dcc/check-run/page-ex", get(page_ex_by_query_dto)),
    ("/dcc/check-run/search", get(search_by_condition)),
    ("/dcc/check-run/search/ex", get(search_ex_by_condition)),
    ("/dcc/check-run/search/list", get(search_list)),
    ("/dcc/check-run/search/list-ex", get(search_list_ex)),
    ("/dcc/check-run/search/page", get(search_page)),
    ("/dcc/check-run/search/page-ex", get(search_page_ex)),
    ("/dcc/check-run/ex/{id}", get(get_ex_by_id)),
    ("/dcc/check-run/search/ex/{id}", get(search_ex_by_id)),
    ("/dcc/check-run/search/{id}", get(search_by_id)),
    ("/dcc/check-run/{id}", get(get_by_id)),
])]
struct DccCheckRunRouter;
