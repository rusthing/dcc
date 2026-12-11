//! # 检查分组树节点
//!
//! 不是数据库实体映射：由服务层把全部分组合成嵌套树，额外带检查项计数。

use serde::{Deserialize, Serialize};

/// # 检查分组树节点
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DccCheckGroupTreeVo {
    /// ID
    pub id: String,
    /// 树编码
    pub tree_code: String,
    /// 稳定业务编码
    pub code: String,
    /// 父分组编码
    pub parent_code: Option<String>,
    /// 分组名称
    pub name: String,
    /// 备注
    pub remark: Option<String>,
    /// 本组直属检查项数
    pub item_count: u64,
    /// 含子树检查项数
    pub total_item_count: u64,
    /// 子分组
    pub children: Vec<DccCheckGroupTreeVo>,
}
