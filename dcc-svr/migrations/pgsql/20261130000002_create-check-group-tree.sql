-- 检查项分组改为独立实体 + 树形层级。
-- 层级完全由 tree_code 路径编码表达（每层 3 位，字典序即前序）；
-- 检查项通过 group_id 引用分组，group_id 为空表示未分组。
-- 旧的自由文本列 group_name 一并下线。
create table if not exists dcc_check_group (
   id                   INT8                 not null,
   tree_code            VARCHAR(30)          not null,
   name                 VARCHAR(50)          not null,
   remark               VARCHAR(200),
   creater_id           INT8                 not null,
   create_ms            INT8                 not null,
   updater_id           INT8                 not null,
   update_ms            INT8                 not null,
   constraint PK_DCC_CHECK_GROUP primary key (id)
);

comment on table dcc_check_group is
'检查项树形分组：独立表，层级完全由 tree_code 路径编码表达';

comment on column dcc_check_group.tree_code is
'路径枚举树编码：每层 3 位数字，如 001 / 001002；由服务端维护，字典序即树前序';


comment on column dcc_check_group.name is
'分组名称，同一父节点下不要重名';

create unique index if not exists AK_DCC_CHECK_GROUP_TREE_CODE on dcc_check_group (tree_code);


/* 检查项改挂分组 */
alter table dcc_check_item add column if not exists group_id INT8;

comment on column dcc_check_item.group_id is
'所属分组ID（dcc_check_group.id），空表示未分组；分组是独立树形实体';

/* 旧版自由文本分组退场 */
drop index if exists idx_dcc_check_item_group;
alter table dcc_check_item drop column if exists group_name;

/* 分组被检查项引用时不允许删；删除分组由服务端先校验整棵子树 */
alter table dcc_check_item
   add constraint FK_DCC_CHECK_ITEM_GROUP
   foreign key (group_id) references dcc_check_group (id) on delete set null;

create index if not exists IDX_DCC_CHECK_ITEM_GROUP on dcc_check_item (group_id);
