/*==============================================================*/
/* 检查项：每条规则一个独立的报警事件码                           */
/*                                                                */
/* 事件码按主键生成，避免运营改编码后报警事件码漂移；报警中心按     */
/* 事件码逐项配置时间防抖与恢复粘性窗口。通知路由由 alarm 策略的    */
/* msg_event_code 统一指回 dcc.check.breach，消息中心不用逐项建消息。*/
/*==============================================================*/

alter table dcc_check_item add column if not exists event_code VARCHAR(50);

update dcc_check_item
   set event_code = 'dcc.check.' || id::text
 where event_code is null;

alter table dcc_check_item alter column event_code set not null;

create unique index if not exists AK_DCC_CHECK_ITEM_EVENT_CODE
   on dcc_check_item (event_code);

comment on column dcc_check_item.event_code is
'检查项独立的报警事件码，报警策略按它逐项配置；通知路由另由 alarm 策略的 msg_event_code 指定';
