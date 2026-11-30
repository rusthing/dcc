use robotech::macros::dao;

#[dao(
    like_columns: [
        Column::Name,
        Column::Remark,
    ],
)]
pub struct DccDatasourceDao;
