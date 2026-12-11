-- 检查分组增加跨服务稳定编码。历史分组用本地 ID 确定性生成，之后改名/移动不变。

alter table dcc_check_group add column code VARCHAR(100) null;

update dcc_check_group
   set code = 'dcc-check-group-' || id::text
 where code is null;

alter table dcc_check_group alter column code set not null;

comment on column dcc_check_group.code is
'稳定分类编码，注册到 alarm/msg 时作为幂等键；新增后不可修改';

create unique index AK_CODE_DCC_CHECK_GROUP on dcc_check_group (code);
