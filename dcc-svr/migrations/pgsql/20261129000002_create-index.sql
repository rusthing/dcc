/*==============================================================*/
/* Index: 唯一键与查询索引                                       */
/*==============================================================*/

/* 数据源编码唯一：检查项按 code 引用，不允许两条同码 */
create unique index AK_DCC_DATASOURCE_CODE on dcc_datasource (code);

/* 检查项编码唯一：报警指纹 checkCode 取它，重码会合并成一条报警 */
create unique index AK_DCC_CHECK_ITEM_CODE on dcc_check_item (code);

/* 状态与检查项一一对应：续命、落库都按 item_id 找唯一一行 */
create unique index AK_DCC_CHECK_STATE_ITEM_ID on dcc_check_state (item_id);

/* 运行历史按「检查项 + 时间」查，保留清理按时间扫 */
create index IDX_DCC_CHECK_RUN_ITEM on dcc_check_run (item_id, check_ms);
create index IDX_DCC_CHECK_RUN_CHECK_MS on dcc_check_run (check_ms);

/* 数据源停用/改名后仍要能找到引用它的检查项 */
create index IDX_DCC_CHECK_ITEM_DATASOURCE on dcc_check_item (datasource_code);

/* 扫描主路径：按启用 + 下次执行时间筛到期项 */
create index IDX_DCC_CHECK_ITEM_ENABLED on dcc_check_item (enabled);
