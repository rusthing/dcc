//! # 检查项运行记录服务（只读）

use robotech::macros::svc;

#[svc(skip: [add, modify, save, upsert, sync, del_by_id, del_by_query_dto])]
pub struct DccCheckRunSvc;
