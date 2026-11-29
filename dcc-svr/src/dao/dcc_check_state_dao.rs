use robotech::macros::dao;

#[dao(
    unique_keys: [
        ("item_id", "检查项"),
    ],
)]
pub struct DccCheckStateDao;
