-- 负责人属于 msg 的通知目标，不在检查项里重复维护；历史数据一并丢掉。
alter table dcc_check_item drop column if exists owner;
