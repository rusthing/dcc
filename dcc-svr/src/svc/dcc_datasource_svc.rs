//! # 数据源服务
//!
//! 连接信息在保存前统一收敛：图形字段拼连接串，高级连接串反解字段；
//! 连接串与密码都用 AES-GCM 加密落库，查询接口不返回密文。
//!
//! 连接池按 `updated_ms` 自动重建（见 [`crate::utils::datasource_pool`]），所以
//! 改完配置下一轮扫描就用新地址，不需要重启。

use std::collections::BTreeMap;

use anyhow::anyhow;
use robotech::dao::DaoError;
use robotech::db::get_db_conn;
use robotech::macros::svc;
use tracing::{info, warn};

use crate::dic::DatasourceKind;
use crate::dto::DccDatasourceTestDraftDto;
use crate::mo::dcc_datasource::Entity as DsEntity;
use crate::utils::connection_url::{ConnectionParts, build_url, normalize_parts, parse_url};
use crate::utils::datasource_pool;
use crate::utils::secret_utils::{decrypt, encrypt};
use crate::vo::{DccColumnSchemaVo, DccDatasourceSchemaVo, DccTableSchemaVo};

#[svc(
    before_add = DccDatasourceSvc::before_add_hook,
    before_modify = DccDatasourceSvc::before_modify_hook
)]
pub struct DccDatasourceSvc;

// SvcError 体积较大且返回类型由宏约定，无法 Box，放行该 lint
#[allow(clippy::result_large_err)]
impl DccDatasourceSvc {
    /// # 新增前钩子：从图形字段或完整连接串收敛出连接信息
    async fn before_add_hook<C: ConnectionTrait>(
        mut add_dto: DccDatasourceAddDto,
        _db: &C,
    ) -> Result<DccDatasourceAddDto, SvcError> {
        let kind = add_dto.kind.unwrap_or_default();
        let raw_url = add_dto.url.clone();
        let password = add_dto
            .password
            .clone()
            .flatten()
            .filter(|value| !value.is_empty());

        let (url, parts) = if let Some(raw) = raw_url.filter(|value| !value.trim().is_empty()) {
            let parts = parse_url(kind, &raw)?;
            if kind == DatasourceKind::Sqlite {
                (build_url(kind, &parts)?, parts)
            } else {
                (raw, parts)
            }
        } else {
            let parts = ConnectionParts {
                host: add_dto.host.clone().flatten(),
                port: add_dto.port.flatten(),
                database_name: add_dto.database_name.clone().flatten(),
                username: add_dto.username.clone().flatten(),
                password,
            };
            (build_url(kind, &parts)?, parts)
        };

        let parts = normalize_parts(kind, parts);
        add_dto.host = Some(parts.host);
        add_dto.port = Some(parts.port);
        add_dto.database_name = Some(parts.database_name);
        add_dto.username = Some(parts.username);
        add_dto.password = Some(parts.password.map(|value| encrypt(&value)).transpose()?);
        add_dto.url = Some(encrypt(&url)?);
        Ok(add_dto)
    }

    /// # 修改前钩子：合并旧连接信息后重建连接串
    ///
    /// 只改名称/备注/启用时直接放行，不读旧记录；只要碰到连接字段，就把本次
    /// 没填的字段用库里旧值补齐。密码留空表示沿用旧密码，换成完整连接串时
    /// 以连接串里的账号密码为准。
    async fn before_modify_hook<C: ConnectionTrait>(
        mut modify_dto: DccDatasourceModifyDto,
        db: &C,
    ) -> Result<DccDatasourceModifyDto, SvcError> {
        let Some(id) = modify_dto.id else {
            return Ok(modify_dto);
        };
        let touches_connection = modify_dto.kind.is_some()
            || modify_dto.host.is_some()
            || modify_dto.port.is_some()
            || modify_dto.database_name.is_some()
            || modify_dto.username.is_some()
            || modify_dto.password.is_some()
            || modify_dto.url.is_some();
        if !touches_connection {
            return Ok(modify_dto);
        }

        let old = DsEntity::find_by_id(i64::try_from(id).unwrap_or(i64::MAX))
            .one(db)
            .await
            .map_err(|e| SvcError::Dao(DaoError::Db(e)))?
            .ok_or_else(|| SvcError::NotFound(format!("数据源 {id} 不存在")))?;
        let old_kind = DatasourceKind::from_i16(old.kind)
            .ok_or_else(|| anyhow!("旧数据源类型未知: {}", old.kind))?;
        let kind = modify_dto.kind.unwrap_or(old_kind);

        let password = match modify_dto
            .password
            .clone()
            .flatten()
            .filter(|value| !value.is_empty())
        {
            Some(password) => Some(password),
            None => old.password.as_deref().map(decrypt).transpose()?,
        };

        let (url, parts) = if let Some(raw) = modify_dto
            .url
            .clone()
            .filter(|value| !value.trim().is_empty())
        {
            let parts = parse_url(kind, &raw)?;
            if kind == DatasourceKind::Sqlite {
                (build_url(kind, &parts)?, parts)
            } else {
                (raw, parts)
            }
        } else {
            let parts = ConnectionParts {
                host: modify_dto.host.clone().flatten().or(old.host),
                port: modify_dto.port.flatten().or(old.port),
                database_name: modify_dto
                    .database_name
                    .clone()
                    .flatten()
                    .or(old.database_name),
                username: modify_dto.username.clone().flatten().or(old.username),
                password,
            };
            (build_url(kind, &parts)?, parts)
        };

        let parts = normalize_parts(kind, parts);
        modify_dto.kind = Some(kind);
        modify_dto.host = Some(parts.host);
        modify_dto.port = Some(parts.port);
        modify_dto.database_name = Some(parts.database_name);
        modify_dto.username = Some(parts.username);
        modify_dto.password = Some(parts.password.map(|value| encrypt(&value)).transpose()?);
        modify_dto.url = Some(encrypt(&url)?);
        Ok(modify_dto)
    }

    /// # 测试连接
    ///
    /// 用保存的连接串建一次池并跑 `select 1`。只验证「连得上、账号能查」，
    /// 不校验权限是否只读（那条靠账号本身约束）。
    pub async fn test_connection(id: U64) -> Result<Ro<String>, SvcError> {
        let db = get_db_conn()?;
        let ds = DsEntity::find_by_id(i64::try_from(id.0).unwrap_or(i64::MAX))
            .one(db.as_ref())
            .await
            .map_err(|e| SvcError::Dao(DaoError::Db(e)))?
            .ok_or_else(|| SvcError::NotFound(format!("数据源 {id} 不存在")))?;

        let pool = datasource_pool::pool_for(&ds)
            .await
            .map_err(|e| SvcError::Runtime(anyhow!("数据源<{}>连接失败: {e}", ds.name)))?;

        pool.fetch_one("select 1").await.map_err(|e| {
            SvcError::Runtime(anyhow!("数据源<{}>执行 select 1 失败: {e}", ds.name))
        })?;

        info!("数据源<{}>连接测试通过", ds.name);
        Ok(Ro::success(format!("数据源<{}>连接正常", ds.name)).extra(Some("OK".to_string())))
    }

    /// # 试连未保存的表单草稿
    ///
    /// 新增/编辑弹窗里的「测试连接」走这里：连接信息还没落库，按表单当前值
    /// 直接建池跑 `select 1`，不写库、不进连接池缓存。编辑态密码留空时沿用
    /// 旧密码，连接串留空表示图形字段优先。
    pub async fn test_draft(dto: DccDatasourceTestDraftDto) -> Result<Ro<String>, SvcError> {
        let db = get_db_conn()?;
        let old = match dto.id {
            Some(id) => Some(
                DsEntity::find_by_id(i64::try_from(id.0).unwrap_or(i64::MAX))
                    .one(db.as_ref())
                    .await
                    .map_err(|e| SvcError::Dao(DaoError::Db(e)))?
                    .ok_or_else(|| SvcError::NotFound(format!("数据源 {} 不存在", id.0)))?,
            ),
            None => None,
        };
        let name = if dto.name.trim().is_empty() {
            old.as_ref()
                .map(|ds| ds.name.clone())
                .unwrap_or_else(|| "草稿数据源".to_string())
        } else {
            dto.name.trim().to_string()
        };

        let raw_url = dto.url.trim();
        let url = if !raw_url.is_empty() {
            let parts = parse_url(dto.kind, raw_url)?;
            if dto.kind == DatasourceKind::Sqlite {
                build_url(dto.kind, &parts)?
            } else {
                raw_url.to_string()
            }
        } else {
            let password = match dto
                .password
                .as_deref()
                .map(str::trim)
                .filter(|value| !value.is_empty())
            {
                Some(password) => Some(password.to_string()),
                None => old
                    .as_ref()
                    .and_then(|ds| ds.password.as_deref())
                    .map(decrypt)
                    .transpose()?,
            };
            let parts = ConnectionParts {
                host: dto
                    .host
                    .clone()
                    .or_else(|| old.as_ref().and_then(|ds| ds.host.clone())),
                port: dto.port.or_else(|| old.as_ref().and_then(|ds| ds.port)),
                database_name: dto
                    .database_name
                    .clone()
                    .or_else(|| old.as_ref().and_then(|ds| ds.database_name.clone())),
                username: dto
                    .username
                    .clone()
                    .or_else(|| old.as_ref().and_then(|ds| ds.username.clone())),
                password,
            };
            build_url(dto.kind, &parts)?
        };

        let pool = datasource_pool::connect_url(
            dto.kind,
            &url,
            dto.max_conns,
            dto.acquire_timeout_ms.0,
            &name,
            old.as_ref().map(|ds| ds.id),
        )
        .await
        .map_err(|e| SvcError::Runtime(anyhow!("数据源<{}>连接失败: {e}", name)))?;
        pool.fetch_one("select 1")
            .await
            .map_err(|e| SvcError::Runtime(anyhow!("数据源<{}>执行 select 1 失败: {e}", name)))?;

        info!("数据源<{}>草稿连接测试通过", name);
        Ok(Ro::success(format!("数据源<{}>连接正常", name)).extra(Some("OK".to_string())))
    }

    /// # 读取表与字段
    ///
    /// 只读 `information_schema` / `sqlite_master`，不给业务表加锁。返回顺序按
    /// 「schema、表、字段序号」，界面下拉直接照搬，不做二次排序。
    ///
    /// 权限不足时返回空列表而不是报错：界面还能切回手写 SQL，不至于连弹窗都打不开。
    #[allow(clippy::result_large_err)]
    pub async fn schema(id: U64) -> Result<Ro<DccDatasourceSchemaVo>, SvcError> {
        let db = get_db_conn()?;
        let ds = DsEntity::find_by_id(i64::try_from(id.0).unwrap_or(i64::MAX))
            .one(db.as_ref())
            .await
            .map_err(|e| SvcError::Dao(DaoError::Db(e)))?
            .ok_or_else(|| SvcError::NotFound(format!("数据源 {id} 不存在")))?;

        let kind = DatasourceKind::from_i16(ds.kind).ok_or_else(|| {
            SvcError::Runtime(anyhow!("数据源<{}>类型未知: {}", ds.name, ds.kind))
        })?;
        let pool = datasource_pool::pool_for(&ds)
            .await
            .map_err(|e| SvcError::Runtime(anyhow!("数据源<{}>连接失败: {e}", ds.name)))?;

        // key = (schema, table)，value = 字段；BTreeMap 让返回顺序稳定
        let mut tables: BTreeMap<(String, String), Vec<DccColumnSchemaVo>> = BTreeMap::new();
        let mut table_comments: BTreeMap<(String, String), String> = BTreeMap::new();
        let mut column_comments: BTreeMap<(String, String, String), String> = BTreeMap::new();

        match kind {
            DatasourceKind::Postgres => {
                let rows = pool.fetch_all(
                    "select table_schema::text, table_name::text, column_name::text, data_type::text \
                     from information_schema.columns \
                     where table_schema not in ('pg_catalog', 'information_schema') \
                     order by table_schema, table_name, ordinal_position",
                )
                .await
                .map_err(|e| SvcError::Runtime(anyhow!("数据源<{}>读取表结构失败: {e}", ds.name)))?;
                for row in rows {
                    let schema = row.text_by_name("table_schema").unwrap_or_default();
                    let table = row.text_by_name("table_name").unwrap_or_default();
                    let column = row.text_by_name("column_name").unwrap_or_default();
                    let data_type = row.text_by_name("data_type").unwrap_or_default();
                    tables
                        .entry((schema, table))
                        .or_default()
                        .push(DccColumnSchemaVo {
                            name: column,
                            data_type,
                            comment: None,
                        });
                }
            }
            DatasourceKind::Mysql | DatasourceKind::Mariadb => {
                let rows = pool
                    .fetch_all(
                        "select table_schema as `table_schema`, table_name as `table_name`, \
                     column_name as `column_name`, data_type as `data_type` \
                     from information_schema.columns \
                     where table_schema = database() \
                     order by table_name, ordinal_position",
                    )
                    .await
                    .map_err(|e| {
                        SvcError::Runtime(anyhow!("数据源<{}>读取表结构失败: {e}", ds.name))
                    })?;
                for row in rows {
                    let schema = row.text_by_name("table_schema").unwrap_or_default();
                    let table = row.text_by_name("table_name").unwrap_or_default();
                    let column = row.text_by_name("column_name").unwrap_or_default();
                    let data_type = row.text_by_name("data_type").unwrap_or_default();
                    tables
                        .entry((schema, table))
                        .or_default()
                        .push(DccColumnSchemaVo {
                            name: column,
                            data_type,
                            comment: None,
                        });
                }
            }
            DatasourceKind::Sqlite => {
                let rows = pool
                    .fetch_all(
                        "select name from sqlite_master \
                         where type in ('table', 'view') and name not like 'sqlite_%' \
                         order by name",
                    )
                    .await
                    .map_err(|e| {
                        SvcError::Runtime(anyhow!("数据源<{}>读取表列表失败: {e}", ds.name))
                    })?;
                for row in rows {
                    let table = row.text_by_name("name").unwrap_or_default();
                    // pragma_table_info 的表名不能绑参，只做单引号转义；表名来自
                    // sqlite_master，不是用户输入
                    let escaped = table.replace('\'', "''");
                    let columns = pool
                        .fetch_all(&format!(
                            "select name, type from pragma_table_info('{escaped}') order by cid"
                        ))
                        .await
                        .map_err(|e| {
                            SvcError::Runtime(anyhow!(
                                "数据源<{}>读取表 {table} 字段失败: {e}",
                                ds.name
                            ))
                        })?;
                    let mut cols = Vec::with_capacity(columns.len());
                    for col in columns {
                        let name = col.text_by_name("name").unwrap_or_default();
                        let data_type = col.text_by_name("type").unwrap_or_default();
                        cols.push(DccColumnSchemaVo {
                            name,
                            data_type,
                            comment: None,
                        });
                    }
                    tables.insert((String::new(), table), cols);
                }
            }
        }

        if kind != DatasourceKind::Sqlite {
            let (table_sql, column_sql) = if kind == DatasourceKind::Postgres {
                (
                    "select n.nspname as table_schema, c.relname as table_name, \
                            obj_description(c.oid, 'pg_class') as comment \
                     from pg_class c \
                     join pg_namespace n on n.oid = c.relnamespace \
                     where c.relkind in ('r', 'p', 'v') \
                       and n.nspname not in ('pg_catalog', 'information_schema')",
                    "select n.nspname as table_schema, c.relname as table_name, \
                            a.attname as column_name, col_description(c.oid, a.attnum) as comment \
                     from pg_attribute a \
                     join pg_class c on c.oid = a.attrelid \
                     join pg_namespace n on n.oid = c.relnamespace \
                     where a.attnum > 0 and not a.attisdropped \
                       and c.relkind in ('r', 'p', 'v') \
                       and n.nspname not in ('pg_catalog', 'information_schema')",
                )
            } else {
                (
                    "select table_schema, table_name, table_comment as comment \
                     from information_schema.tables \
                     where table_schema = database()",
                    "select table_schema, table_name, column_name, column_comment as comment \
                     from information_schema.columns \
                     where table_schema = database()",
                )
            };

            match pool.fetch_all(table_sql).await {
                Ok(rows) => {
                    for row in rows {
                        if let (Some(schema), Some(table), Some(comment)) = (
                            row.text_by_name("table_schema"),
                            row.text_by_name("table_name"),
                            row.text_by_name("comment"),
                        ) {
                            if !comment.trim().is_empty() {
                                table_comments.insert((schema, table), comment);
                            }
                        }
                    }
                }
                Err(error) => warn!("数据源<{}>读取表备注失败，将仅显示表名: {error}", ds.name),
            }

            match pool.fetch_all(column_sql).await {
                Ok(rows) => {
                    for row in rows {
                        if let (Some(schema), Some(table), Some(column), Some(comment)) = (
                            row.text_by_name("table_schema"),
                            row.text_by_name("table_name"),
                            row.text_by_name("column_name"),
                            row.text_by_name("comment"),
                        ) {
                            if !comment.trim().is_empty() {
                                column_comments.insert((schema, table, column), comment);
                            }
                        }
                    }
                }
                Err(error) => warn!(
                    "数据源<{}>读取字段备注失败，将仅显示字段名和类型: {error}",
                    ds.name
                ),
            }
        }

        let tables: Vec<DccTableSchemaVo> = tables
            .into_iter()
            .map(|((schema, name), mut columns)| {
                for column in &mut columns {
                    column.comment = column_comments.remove(&(
                        schema.clone(),
                        name.clone(),
                        column.name.clone(),
                    ));
                }
                DccTableSchemaVo {
                    comment: table_comments.remove(&(schema.clone(), name.clone())),
                    schema,
                    name,
                    columns,
                }
            })
            .collect();
        Ok(
            Ro::success(format!("数据源<{}>共 {} 张表", ds.name, tables.len()))
                .extra(Some(DccDatasourceSchemaVo { tables })),
        )
    }
}
