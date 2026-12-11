use robotech::macros::vo;

/// # 检查分组
#[vo]
pub struct DccCheckGroupVo {
    /// ID
    pub id: u64,
    /// 树编码（字典序即树前序）
    pub tree_code: String,
    /// 稳定业务编码（新增后不可修改）
    pub code: String,
    /// 分组名称
    pub name: String,
    /// 备注
    pub remark: Option<String>,
    /// 创建者ID
    pub creater_id: u64,
    /// 创建时间
    pub create_ms: u64,
    /// 更新者ID
    pub updater_id: u64,
    /// 更新时间
    pub update_ms: u64,
}
