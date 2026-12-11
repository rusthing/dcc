use robotech::macros::dao;

#[dao(
    unique_keys: [
        ("tree_code", "树编码"),
        ("code", "稳定编码"),
    ],
    like_columns: [
        Column::Name,
        Column::Remark,
    ],
)]
pub struct DccCheckGroupDao;
