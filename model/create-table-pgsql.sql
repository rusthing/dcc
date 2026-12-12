/*==============================================================*/
/* DBMS name:      PostgreSQL 9.x                               */
/* Created on:     2026/11/29 10:00:00                          */
/*==============================================================*/


/*==============================================================*/
/* Table: dcc_datasource                                        */
/*==============================================================*/
create table dcc_datasource (
   id                   INT8                 not null,
   name                 VARCHAR(50)          not null,
   kind                 INT2                 not null,
   url                  TEXT                 not null,
   host                 VARCHAR(255),
   port                 INT4,
   database_name        VARCHAR(200),
   username             VARCHAR(100),
   password             TEXT,
   max_conns            INT4                 not null,
   acquire_timeout_ms   INT8                 not null,
   enabled              BOOL                 not null,
   remark               VARCHAR(200),
   creater_id           INT8                 not null,
   create_ms            INT8                 not null,
   updater_id           INT8                 not null,
   update_ms            INT8                 not null,
   constraint PK_DCC_DATASOURCE primary key (id)
);

comment on table dcc_datasource is
'数据源（连接信息结构化，密码与连接串密文落库，主密钥在配置文件里）';

comment on column dcc_datasource.kind is
'类型：0=PostgreSQL，1=MySQL，2=MariaDB，3=SQLite';

comment on column dcc_datasource.url is
'连接串密文（AES-256-GCM，base64(nonce||ciphertext)），由图形化连接字段生成，运行时使用';

comment on column dcc_datasource.host is
'数据库主机；SQLite 为空';

comment on column dcc_datasource.port is
'数据库端口；SQLite 为空';

comment on column dcc_datasource.database_name is
'数据库名；SQLite 存文件路径';

comment on column dcc_datasource.username is
'只读账号用户名；SQLite 为空';

comment on column dcc_datasource.password is
'只读账号密码密文（AES-256-GCM，base64），不回显';



/*==============================================================*/
/* Table: dcc_check_group                                       */
/*==============================================================*/
create table dcc_check_group (
   id                   INT8                 not null,
   code                 VARCHAR(100)         not null,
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

comment on column dcc_check_group.code is
'稳定分类编码，注册到 alarm/msg 时作为幂等键；新增后不可修改';

/*==============================================================*/
/* Index: AK_CODE_DCC_CHECK_GROUP                               */
/*==============================================================*/
create unique index AK_CODE_DCC_CHECK_GROUP on dcc_check_group (
code
);

/*==============================================================*/
/* Table: dcc_check_item                                        */
/*==============================================================*/
create table dcc_check_item (
   id                   INT8                 not null,
   code                 VARCHAR(50)          not null,
   event_code           VARCHAR(50)          not null,
   name                 VARCHAR(50)          not null,
   group_id             INT8,
   datasource_id        INT8                 not null,
   check_sql            TEXT                 not null,
   expect_kind          INT2                 not null,
   expect_json          TEXT,
   query_builder_json   TEXT,
   sample_limit         INT4                 not null,
   severity             INT2                 not null,
   interval_ms          INT8                 not null,
   timeout_ms           INT8                 not null,
   silence_until_ms     INT8,
   enabled              BOOL                 not null,
   remark               VARCHAR(200),
   creater_id           INT8                 not null,
   create_ms            INT8                 not null,
   updater_id           INT8                 not null,
   update_ms            INT8                 not null,
   constraint PK_DCC_CHECK_ITEM primary key (id)
);

comment on table dcc_check_item is
'检查项：一条只读 SQL + 一种判据 + 一个周期';

comment on column dcc_check_item.name is
'检查项名称，同时就是报警中心与消息中心里的事件名称，因此全局唯一且不超过 50 字';

comment on column dcc_check_item.event_code is
'检查项独立的报警事件码，报警策略按它逐项配置；通知路由另由 alarm 策略的 msg_event_code 指定';

comment on column dcc_check_item.group_id is
'所属分组ID（dcc_check_group.id），空表示未分组；分组是独立树形实体';

comment on column dcc_check_item.expect_kind is
'判据：0=不应存在，1=计数区间，2=单值比对，3=数据新鲜度，4=结果集一致';

comment on column dcc_check_item.expect_json is
'判据参数（JSON），如 {"min":0,"max":5} / {"maxAgeMs":300000} / {"expectSql":"..."}';

comment on column dcc_check_item.query_builder_json is
'可视化查询构建器版本化快照，仅用于编辑恢复，不参与执行；最大 20000 字符';

comment on column dcc_check_item.severity is
'严重程度：0=一般，1=较重，2=严重，3=紧急（决定报警级别与队列）';

comment on column dcc_check_item.silence_until_ms is
'静默截止时间（毫秒）：到点前报警只落库不通知';


/*==============================================================*/
/* Table: dcc_check_state                                       */
/*==============================================================*/
create table dcc_check_state (
   id                   INT8                 not null,
   item_id              INT8                 not null,
   status               INT2                 not null,
   breach_since_ms      INT8,
   last_ok_ms           INT8,
   last_run_ms          INT8,
   next_check_ms        INT8                 not null,
   breach_count         INT4                 not null,
   last_alert_ms        INT8,
   alerted_status       INT2,
   recovered_ms         INT8,
   actual_json          TEXT,
   sample_json          TEXT,
   error_msg            TEXT,
   creater_id           INT8                 not null,
   create_ms            INT8                 not null,
   updater_id           INT8                 not null,
   update_ms            INT8                 not null,
   constraint PK_DCC_CHECK_STATE primary key (id)
);

comment on table dcc_check_state is
'检查项当前状态：每个检查项一行，next_check_ms 兼作执行租约';

comment on column dcc_check_state.status is
'状态：0=正常，1=不符合预期，2=执行失败';

comment on column dcc_check_state.alerted_status is
'已上报报警对应的检查状态（0/1/2）：有值即表示报警中心还挂着一条未收尾的报警，收尾成功后清空';


/*==============================================================*/
/* Table: dcc_check_run                                         */
/*==============================================================*/
create table dcc_check_run (
   id                   INT8                 not null,
   item_id              INT8                 not null,
   check_ms             INT8                 not null,
   status               INT2                 not null,
   actual_json          TEXT,
   sample_json          TEXT,
   row_count            INT8                 not null,
   duration_ms          INT4                 not null,
   error_msg            TEXT,
   creater_id           INT8                 not null,
   create_ms            INT8                 not null,
   updater_id           INT8                 not null,
   update_ms            INT8                 not null,
   constraint PK_DCC_CHECK_RUN primary key (id)
);

comment on table dcc_check_run is
'检查项运行记录：每次真正执行 SQL 落一条，按保留天数清理';
