use robotech::macros::ctrl;

/// # 检查项状态控制器（只读）
///
/// 状态由扫描任务维护，不接受增删改：多一个写入口就多一种「状态和扫描结果对不上」
/// 的可能。
#[ctrl(skip: [add, modify, save, upsert, sync, del_by_id, del_by_query_dto])]
struct DccCheckStateCtrl;
