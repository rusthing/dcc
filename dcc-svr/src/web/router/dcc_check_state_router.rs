use robotech::macros::router;

/// # 检查项状态路由（只读）
#[router(routes [
    ("/dcc/check-state", get(get_by_query_dto)),
    ("/dcc/check-state/ex", get(get_ex_by_query_dto)),
    ("/dcc/check-state/list", get(list_by_query_dto)),
    ("/dcc/check-state/count", get(count_by_query_dto)),
    ("/dcc/check-state/list-ex", get(list_ex_by_query_dto)),
    ("/dcc/check-state/page", get(page_by_query_dto)),
    ("/dcc/check-state/page-ex", get(page_ex_by_query_dto)),
    ("/dcc/check-state/search", get(search_by_condition)),
    ("/dcc/check-state/search/ex", get(search_ex_by_condition)),
    ("/dcc/check-state/search/list", get(search_list)),
    ("/dcc/check-state/search/list-ex", get(search_list_ex)),
    ("/dcc/check-state/search/page", get(search_page)),
    ("/dcc/check-state/search/page-ex", get(search_page_ex)),
    ("/dcc/check-state/ex/{id}", get(get_ex_by_id)),
    ("/dcc/check-state/search/ex/{id}", get(search_ex_by_id)),
    ("/dcc/check-state/search/{id}", get(search_by_id)),
    ("/dcc/check-state/{id}", get(get_by_id)),
])]
struct DccCheckStateRouter;
