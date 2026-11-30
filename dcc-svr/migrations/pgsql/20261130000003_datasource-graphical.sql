/*==============================================================*/
/* 数据源：去掉业务编码，连接信息结构化                            */
/*                                                              */
/* 1. 数据源不再有 code，检查项改按 datasource_id 引用；          */
/* 2. 图形化连接字段：host / port / database_name / username /    */
/*    password（密码密文）；                                     */
/* 3. url 仍保留为运行时连接串密文，由服务端按连接字段生成。       */
/*==============================================================*/

/* 先补结构化连接字段，旧数据保持 NULL，运行时继续用原 url 密文 */
alter table dcc_datasource
   add column host          VARCHAR(255),
   add column port          INT4,
   add column database_name VARCHAR(200),
   add column username      VARCHAR(100),
   add column password      TEXT;

comment on column dcc_datasource.host is '数据库主机；SQLite 为空';
comment on column dcc_datasource.port is '数据库端口；SQLite 为空';
comment on column dcc_datasource.database_name is '数据库名；SQLite 存文件路径';
comment on column dcc_datasource.username is '只读账号用户名；SQLite 为空';
comment on column dcc_datasource.password is '只读账号密码密文（AES-256-GCM，base64），不回显';

/* 检查项改为按数据源主键引用：先加列并按旧编码回填，再删旧列 */
alter table dcc_check_item add column datasource_id INT8;

update dcc_check_item item
   set datasource_id = ds.id
  from dcc_datasource ds
 where ds.code = item.datasource_code;

/* 旧编码找不到对应数据源时先报清楚，而不是让 set not null 抛模糊错误 */
do $$
begin
   if exists (select 1 from dcc_check_item where datasource_id is null) then
      raise exception '存在检查项引用了不存在的数据源代码，请先修数据再迁移：%',
         (select string_agg(code, ',') from dcc_check_item where datasource_id is null);
   end if;
end $$;

alter table dcc_check_item alter column datasource_id set not null;
drop index if exists IDX_DCC_CHECK_ITEM_DATASOURCE;
alter table dcc_check_item drop column datasource_code;
create index IDX_DCC_CHECK_ITEM_DATASOURCE on dcc_check_item (datasource_id);

/* 数据源编码移除：名称仅用于展示，引用统一走 id */
drop index if exists AK_DCC_DATASOURCE_CODE;
alter table dcc_datasource drop column code;

comment on table dcc_datasource is
'数据源（连接信息结构化，密码与连接串密文落库，主密钥在配置文件里）';

comment on column dcc_datasource.url is
'连接串密文（AES-256-GCM，base64(nonce||ciphertext)），由图形化连接字段生成，运行时使用';
