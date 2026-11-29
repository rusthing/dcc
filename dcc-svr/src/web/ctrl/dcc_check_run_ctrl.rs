use robotech::macros::ctrl;

/// # 检查项运行记录控制器（只读）
///
/// 运行历史由扫描流程写入，接口只负责查询；保留天数由
/// `[dcc.scan].history-retention-days` 决定。
#[ctrl(skip: [add, modify, save, upsert, sync, del_by_id, del_by_query_dto])]
struct DccCheckRunCtrl;
