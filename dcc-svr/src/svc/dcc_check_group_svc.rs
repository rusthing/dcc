//! # 检查分组服务
//!
//! 分组是独立树形实体：层级只由 `tree_code` 路径编码表达（每层 3 位），
//! `parent_code` 不落库、仅作为新增/移动请求参数。框架的 `sortable(tree)`
//! 负责新增取同父末位、移动级联重算整棵子树。这里只补两块业务：
//! 删除前确认整棵子树没有挂检查项；给界面返回带计数的嵌套树。

use std::collections::HashMap;

use anyhow::anyhow;
use robotech::dao::DaoError;
use robotech::db::get_db_conn;
use robotech::macros::sortable;
use sea_orm::{ColumnTrait, EntityTrait, PaginatorTrait, QueryFilter, QueryOrder};
use tracing::info;

use crate::mo::dcc_check_group::{Column as GroupColumn, Entity as GroupEntity};
use crate::mo::dcc_check_item::{Column as ItemColumn, Entity as ItemEntity};
use crate::vo::DccCheckGroupTreeVo;

/// 树编码的父路径：每层 3 位，去掉最后一段就是父节点；根节点没有父。
fn parent_code_of(tree_code: &str) -> Option<String> {
    (tree_code.len() > 3).then(|| tree_code[..tree_code.len() - 3].to_string())
}

/// # 检查分组服务
#[sortable(
    kind = "tree",
    table = "dcc_check_group",
    guard = "crate::svc::check_group_delete_guard"
)]
pub struct DccCheckGroupSvc;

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
