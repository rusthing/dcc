/*==============================================================*/
/* 检查项名称：收紧到 50 字并全局唯一                             */
/*                                                                */
/* 检查项名称就是报警中心与消息中心里的事件名称。报警策略的         */
/* name 是 VARCHAR(50) 且有唯一键 AK_NAME_ALARM_EVENT_POLICY，    */
/* 事件名称重复会让「按名称找策略」变得没有意义，也会让运营根本    */
/* 分不清是哪条检查在报。所以约束必须在源头上立：名称收紧到 50 字  */
/* 且全局唯一，报警策略的名称直接取它，不做任何拼接或改写。        */
/*                                                                */
/* 存量数据先体检再改结构：PostgreSQL 的 alter column type 遇到超长 */
/* 值会直接报错且看不出是哪几行，重复值建的唯一索引也会只报一个     */
/* 约束名。raise exception 里带上具体行，改起来才有依据。          */
/*==============================================================*/

do $$
declare
   dup_names  text;
   long_names text;
begin
   select string_agg(name, '、') into dup_names
     from (select name
             from dcc_check_item
            group by name
           having count(*) > 1) t;

   if dup_names is not null then
      raise exception '检查项名称重复，无法建立唯一约束：%', dup_names;
   end if;

   select string_agg(code || '(' || name || ')', '、') into long_names
     from dcc_check_item
    where char_length(name) > 50;

   if long_names is not null then
      raise exception '检查项名称超过 50 字，无法收紧字段长度：%', long_names;
   end if;
end $$;

alter table dcc_check_item alter column name type VARCHAR(50);

create unique index if not exists AK_DCC_CHECK_ITEM_NAME on dcc_check_item (name);

comment on column dcc_check_item.name is
'检查项名称，同时就是报警中心与消息中心里的事件名称，因此全局唯一且不超过 50 字';
