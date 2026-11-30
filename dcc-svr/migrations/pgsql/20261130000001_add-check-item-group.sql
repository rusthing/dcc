-- 检查项分组：先按业务域/系统归类，列表按分组分 tab。
alter table dcc_check_item add column if not exists group_name varchar(50);

comment on column dcc_check_item.group_name is
'检查项分组名称，空表示未分组；列表按它分 tab';

create index if not exists idx_dcc_check_item_group on dcc_check_item (group_name);
