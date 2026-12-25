//! # 检查分组服务
//!
//! 分组是独立树形实体：层级只由 `tree_code` 路径编码表达（每层 3 位），
//! `parent_code` 不落库、仅作为新增/移动请求参数。框架的 `sortable(tree)`
//! 负责新增取同父末位、移动级联重算整棵子树。这里只补两块业务：
//! 删除前确认整棵子树没有挂检查项；给界面返回带计数的嵌套树。

use std::collections::HashMap;

use anyhow::anyhow;
use robotech::dao::DaoError;
use robotech::dao::sort::{
    TreeMoveArgs, TreeSort, compact_tree_after_delete, compact_tree_gaps,
    delete_tree_descendants, next_child_code, tree_lock, tree_move_node,
};
use robotech::db::get_db_conn;
use robotech::macros::svc;
use sea_orm::{ColumnTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder};
use tracing::{info, warn};

use crate::config::get_app_config;
use crate::dto::{
    DccCheckGroupAddDto, DccCheckGroupModifyDto, DccCheckGroupQueryDto, DccCheckGroupSyncDto,
};
use crate::mo::dcc_check_group::{Column as GroupColumn, Entity as GroupEntity};
use crate::mo::dcc_check_item::{Column as ItemColumn, Entity as ItemEntity};
use crate::utils::DccAlarmUtils;
use crate::vo::DccCheckGroupTreeVo;

const CHECK_GROUP_SORT: TreeSort = TreeSort::new("dcc_check_group");

/// 树编码的父路径：每层 3 位，去掉最后一段就是父节点；根节点没有父。
fn parent_code_of(tree_code: &str) -> Option<String> {
    (tree_code.len() > 3).then(|| tree_code[..tree_code.len() - 3].to_string())
}

/// # 检查分组服务
#[svc(
    before_add = Self::before_add,
    before_modify = Self::before_modify,
    before_sync = Self::before_sync,
    before_del_by_id = Self::before_del_by_id,
    after_del_by_id = Self::after_del_by_id,
    before_del_by_query_dto = Self::before_del_by_query_dto,
    after_del_by_query_dto = Self::after_del_by_query_dto,
    after_write = DccCheckGroupSvc::after_write
)]
pub struct DccCheckGroupSvc;

/// 已存在记录的 code 必须与旧值一致；同步新 ID 时允许首次插入。
async fn ensure_code_unchanged<C>(
    db: &C,
    id: U64,
    submitted: &str,
) -> Result<(), SvcError>
where
    C: ConnectionTrait + Sync,
{
    let Some(old) = GroupEntity::find_by_id(id.0 as i64)
        .one(db)
        .await
        .map_err(|e| SvcError::Dao(DaoError::Db(e)))?
    else {
        // 让 DAO 的 RecordNotUpdated 触发 upsert 原有的“转新增”分支。
        return Ok(());
    };
    if submitted != old.code {
        return Err(SvcError::Validation(
            validator::ValidationError::new("check_group_code_immutable").with_message(format!(
                "检查分组稳定编码不可修改：{} -> {submitted}",
                old.code
            ).into()),
        ));
    }
    Ok(())
}

/// 删除前的引用保护：整棵子树里只要挂着一个检查项就拒绝删除。
///
/// 框架会在同一事务里先删子孙；如果先删了子组再报错，父组已经没了，所以必须在
/// 删除任何节点之前把「当前组 + 全部子孙」的引用一次查完。
#[allow(clippy::result_large_err)]
pub async fn check_group_delete_guard<C>(db: &C, id: u64) -> Result<(), robotech::svc::SvcError>
where
    C: sea_orm::ConnectionTrait + Sync,
{
    let id = i64::try_from(id).unwrap_or(i64::MAX);
    let group = GroupEntity::find_by_id(id)
        .one(db)
        .await
        .map_err(|e| robotech::svc::SvcError::Dao(DaoError::Db(e)))?
        .ok_or_else(|| robotech::svc::SvcError::NotFound(format!("分组 {id} 不存在")))?;

    let subtree_ids: Vec<i64> = GroupEntity::find()
        .filter(GroupColumn::TreeCode.starts_with(&group.tree_code))
        .all(db)
        .await
        .map_err(|e| robotech::svc::SvcError::Dao(DaoError::Db(e)))?
        .into_iter()
        .map(|g| g.id)
        .collect();
    let count = if subtree_ids.is_empty() {
        0
    } else {
        ItemEntity::find()
            .filter(ItemColumn::GroupId.is_in(subtree_ids))
            .count(db)
            .await
            .map_err(|e| robotech::svc::SvcError::Dao(DaoError::Db(e)))?
    };

    if count > 0 {
        return Err(robotech::svc::SvcError::Runtime(anyhow!(format!(
            "分组「{}」及其子分组下还有 {} 个检查项，先移走再删除",
            group.name, count
        ))));
    }
    Ok(())
}

// SvcError 体积较大且返回类型由宏约定，无法 Box，放行该 lint
#[allow(clippy::result_large_err)]
impl DccCheckGroupSvc {
    /// 新增前同时确定主键、稳定 code 与树路径；DAO 看到 id 已存在不会再次生成。
    async fn before_add<C>(
        mut dto: DccCheckGroupAddDto,
        db: &C,
    ) -> Result<DccCheckGroupAddDto, SvcError>
    where
        C: ConnectionTrait + Sync,
    {
        let id = dto.id.map(|id| id.0).unwrap_or(idworker::next_id()?);
        dto.id = Some(U64(id));
        dto.code = Some(format!("dcc-check-group-{id}"));

        tree_lock(db, &CHECK_GROUP_SORT).await?;
        let parent = dto.parent_code.clone().flatten().unwrap_or_default();
        dto.tree_code = Some(next_child_code(db, &CHECK_GROUP_SORT, None, &parent).await?);
        Ok(dto)
    }

    /// 修改只接受名称/备注/父级；稳定 code 与 treeCode 均由服务端接管。
    async fn before_modify<C>(
        mut dto: DccCheckGroupModifyDto,
        db: &C,
    ) -> Result<DccCheckGroupModifyDto, SvcError>
    where
        C: ConnectionTrait + Sync,
    {
        if let (Some(id), Some(code)) = (dto.id, dto.code.as_deref())
        {
            ensure_code_unchanged(db, id, code).await?;
        }
        dto.code = None;
        dto.tree_code = None;
        let Some(id) = dto.id else {
            return Ok(dto);
        };
        let new_parent = dto
            .parent_code
            .as_ref()
            .map(|value| value.clone().unwrap_or_default());
        if let Some(new_parent) = new_parent {
            let operator = (dto._current_user_id.0 != 0)
                .then_some(dto._current_user_id.0);
            tree_move_node(
                db,
                TreeMoveArgs {
                    spec: &CHECK_GROUP_SORT,
                    id: id.0,
                    new_scope: None,
                    new_parent: Some(new_parent),
                    operator_id: operator,
                },
            )
            .await?;
        }
        Ok(dto)
    }

    /// 同步已存在记录时锁定位置与稳定 code；新 ID 首次插入则补齐树路径和 code。
    async fn before_sync<C>(
        mut dto: DccCheckGroupSyncDto,
        db: &C,
    ) -> Result<DccCheckGroupSyncDto, SvcError>
    where
        C: ConnectionTrait + Sync,
    {
        let id = dto.id.ok_or_else(|| {
            SvcError::Validation(
                validator::ValidationError::new("id_required").with_message("分组 ID 不能为空".into()),
            )
        })?;
        let exists = GroupEntity::find_by_id(id.0 as i64)
            .one(db)
            .await
            .map_err(|e| SvcError::Dao(DaoError::Db(e)))?
            .is_some();
        if exists {
            if let Some(code) = dto.code.as_deref() {
                ensure_code_unchanged(db, id, code).await?;
            }
            dto.code = None;
            dto.tree_code = None;
            return Ok(dto);
        }

        dto.code = Some(format!("dcc-check-group-{}", id.0));
        tree_lock(db, &CHECK_GROUP_SORT).await?;
        let parent = dto.parent_code.clone().flatten().unwrap_or_default();
        dto.tree_code = Some(next_child_code(db, &CHECK_GROUP_SORT, None, &parent).await?);
        Ok(dto)
    }

    async fn before_del_by_id<C>(id: U64, db: &C) -> Result<U64, SvcError>
    where
        C: ConnectionTrait + Sync,
    {
        check_group_delete_guard(db, id.0).await?;
        delete_tree_descendants(db, &CHECK_GROUP_SORT, id.0, None).await?;
        Ok(id)
    }

    async fn after_del_by_id<C>(
        _id: U64,
        one: DccCheckGroupVo,
        db: &C,
    ) -> Result<DccCheckGroupVo, SvcError>
    where
        C: ConnectionTrait + Sync,
    {
        compact_tree_after_delete(db, &CHECK_GROUP_SORT, None, &one.tree_code, None).await?;
        Ok(one)
    }

    async fn before_del_by_query_dto<C>(
        dto: DccCheckGroupQueryDto,
        db: &C,
    ) -> Result<DccCheckGroupQueryDto, SvcError>
    where
        C: ConnectionTrait + Sync,
    {
        let rows = Self::list_by_query_dto(dto.clone(), Some(db))
            .await?
            .extra
            .unwrap_or_default();
        // 先完成全部引用检查，再删除任何子孙：父子同时命中查询条件时，
        // 不能在父级级联删除后又拿已消失的子 ID 做检查。
        for row in &rows {
            check_group_delete_guard(db, row.id.0).await?;
        }
        for row in &rows {
            delete_tree_descendants(db, &CHECK_GROUP_SORT, row.id.0, None).await?;
        }
        Ok(dto)
    }

    async fn after_del_by_query_dto<C>(
        _dto: DccCheckGroupQueryDto,
        rows_affected: u64,
        db: &C,
    ) -> Result<u64, SvcError>
    where
        C: ConnectionTrait + Sync,
    {
        compact_tree_gaps(db, &CHECK_GROUP_SORT).await?;
        Ok(rows_affected)
    }

    /// 本地事务提交后对账；alarm 不可用只记录，不回滚分组写入。
    async fn after_write() {
        let Ok(config) = get_app_config() else {
            return;
        };
        if !config.api.contains_key("alarm") {
            return;
        }
        if let Err(error) = DccAlarmUtils::sync_event_groups(&config.dcc.alarm).await {
            warn!("检查分组写后同步 alarm 事件分组失败（下次 setup/写操作重试）: {error:#}");
        }
    }

    /// # 分组树
    ///
    /// 一次查出全部分组和每个组的直属检查项数，在内存里按 `parent_code` 拼树；
    /// 返回顺序沿用 `tree_code`，与界面展示顺序一致。
    pub async fn tree()
    -> Result<robotech::api::Ro<Vec<DccCheckGroupTreeVo>>, robotech::svc::SvcError> {
        let db = get_db_conn()?;
        let groups = GroupEntity::find()
            .order_by_asc(GroupColumn::TreeCode)
            .all(db.as_ref())
            .await
            .map_err(|e| robotech::svc::SvcError::Dao(DaoError::Db(e)))?;

        let mut counts: HashMap<i64, u64> = HashMap::new();
        for group in &groups {
            let count = ItemEntity::find()
                .filter(ItemColumn::GroupId.eq(group.id))
                .count(db.as_ref())
                .await
                .map_err(|e| robotech::svc::SvcError::Dao(DaoError::Db(e)))?;
            counts.insert(group.id, count);
        }

        let mut children_of: HashMap<String, Vec<usize>> = HashMap::new();
        let mut roots: Vec<usize> = Vec::new();
        let mut parent_of: Vec<Option<usize>> = vec![None; groups.len()];
        let index_by_code: HashMap<String, usize> = groups
            .iter()
            .enumerate()
            .map(|(idx, group)| (group.tree_code.clone(), idx))
            .collect();

        for (idx, group) in groups.iter().enumerate() {
            let parent_idx = parent_code_of(&group.tree_code)
                .as_deref()
                .and_then(|code| index_by_code.get(code).copied());
            match parent_idx {
                Some(parent) => {
                    parent_of[idx] = Some(parent);
                    children_of.entry(group.tree_code.clone()).or_default();
                    children_of
                        .entry(groups[parent].tree_code.clone())
                        .or_default()
                        .push(idx);
                }
                None => roots.push(idx),
            }
        }

        // tree_code 已按前序排列，倒序累加即可把子孙计数汇总到父节点
        let direct: Vec<u64> = groups
            .iter()
            .map(|group| counts.get(&group.id).copied().unwrap_or_default())
            .collect();
        let mut total: Vec<u64> = direct.clone();
        for idx in (0..groups.len()).rev() {
            if let Some(parent) = parent_of[idx] {
                total[parent] += total[idx];
            }
        }

        let children_vec: Vec<Vec<usize>> = groups
            .iter()
            .map(|group| children_of.remove(&group.tree_code).unwrap_or_default())
            .collect();
        fn build_node(
            idx: usize,
            groups: &[crate::mo::dcc_check_group::Model],
            children: &[Vec<usize>],
            direct: &[u64],
            total: &[u64],
        ) -> DccCheckGroupTreeVo {
            let group = &groups[idx];
            DccCheckGroupTreeVo {
                id: group.id.to_string(),
                tree_code: group.tree_code.clone(),
                code: group.code.clone(),
                parent_code: parent_code_of(&group.tree_code),
                name: group.name.clone(),
                remark: group.remark.clone(),
                item_count: direct[idx],
                total_item_count: total[idx],
                children: children[idx]
                    .iter()
                    .map(|child| build_node(*child, groups, children, direct, total))
                    .collect(),
            }
        }
        let tree = roots
            .iter()
            .map(|idx| build_node(*idx, &groups, &children_vec, &direct, &total))
            .collect();
        info!("查询分组树：{} 个根节点", roots.len());
        Ok(robotech::api::Ro::success("查询成功".to_string()).extra(Some(tree)))
    }

    /// # 某分组下的检查项数量（含子树）
    ///
    /// 给列表筛选做提示用；分组树接口已经带计数，单独保留便于前端按分组刷新。
    pub async fn item_count(
        tree_code: &str,
    ) -> Result<robotech::api::Ro<u64>, robotech::svc::SvcError> {
        let db = get_db_conn()?;
        let subtree_ids: Vec<i64> = GroupEntity::find()
            .filter(GroupColumn::TreeCode.starts_with(tree_code))
            .all(db.as_ref())
            .await
            .map_err(|e| robotech::svc::SvcError::Dao(DaoError::Db(e)))?
            .into_iter()
            .map(|g| g.id)
            .collect();
        let count = if subtree_ids.is_empty() {
            0
        } else {
            ItemEntity::find()
                .filter(ItemColumn::GroupId.is_in(subtree_ids))
                .count(db.as_ref())
                .await
                .map_err(|e| robotech::svc::SvcError::Dao(DaoError::Db(e)))?
        };
        Ok(robotech::api::Ro::success("查询成功".to_string()).extra(Some(count)))
    }

    /// # 面包屑
    ///
    /// 按 `parent_code` 一路向上取名称，前端展示分组路径用。
    pub async fn breadcrumb(
        tree_code: &str,
    ) -> Result<robotech::api::Ro<Vec<String>>, robotech::svc::SvcError> {
        let db = get_db_conn()?;
        let mut path = Vec::new();
        let mut current = tree_code.to_string();
        loop {
            let Some(group) = GroupEntity::find()
                .filter(GroupColumn::TreeCode.eq(current.clone()))
                .one(db.as_ref())
                .await
                .map_err(|e| robotech::svc::SvcError::Dao(DaoError::Db(e)))?
            else {
                break;
            };
            path.push(group.name.clone());
            match parent_code_of(&group.tree_code) {
                Some(parent) if !parent.is_empty() => current = parent,
                _ => break,
            }
        }
        path.reverse();
        Ok(robotech::api::Ro::success("查询成功".to_string()).extra(Some(path)))
    }
}
