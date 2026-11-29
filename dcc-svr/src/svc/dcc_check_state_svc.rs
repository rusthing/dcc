//! # 检查项状态服务（只读，状态由扫描流程维护）

use robotech::macros::svc;

/// 检查项的执行周期不允许小于 1 秒：再小就不是「巡检」而是压测业务库
#[svc(skip: [add, modify, save, upsert, sync, del_by_id, del_by_query_dto])]
pub struct DccCheckStateSvc;
