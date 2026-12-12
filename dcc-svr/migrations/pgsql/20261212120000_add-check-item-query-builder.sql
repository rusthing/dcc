/*==============================================================*/
/* 检查项：增加可视化查询构建器版本化快照                          */
/*                                                                */
/* 快照仅用于编辑恢复，不参与 SQL 执行、判据、试跑或报警。          */
/*==============================================================*/

alter table dcc_check_item add column if not exists query_builder_json TEXT;

comment on column dcc_check_item.query_builder_json is
'可视化查询构建器版本化快照，仅用于编辑恢复，不参与执行；最大 20000 字符';
