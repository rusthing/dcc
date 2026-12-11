use robotech::macros::crud_dto;

/// # 检查分组
///
/// 树形分组的写入 DTO。`tree_code` 由服务端按 `parent_code` 生成，客户端传值
/// 一律忽略；`parent_code` 只用于新增/移动，不进入查询条件。
#[crud_dto]
pub struct DccCheckGroupDto {
    /// 分组名称
    /// @len 1..=50
    pub name: String,
    /// 树编码
    /// 路径枚举：每层 3 位数字，如 001 / 001002；由服务端维护
    /// @len 3..=30
    /// @check is_tree_code
    #[fill_by_svc]
    pub tree_code: String,
    /// 稳定业务编码
    /// 新增时由服务端生成为 `dcc-check-group-{ID}`，之后不可修改；查询时精确匹配
    /// @len 1..=100
    #[fill_by_svc]
    pub code: String,
    /// 父分组编码
    /// 根节点不传；子节点传父节点的 treeCode。只用于新增/移动，不落库
    /// @check is_tree_code
    #[req_only]
    pub parent_code: Option<String>,
    /// 备注
    /// @len 0..=200
    pub remark: Option<String>,
}
