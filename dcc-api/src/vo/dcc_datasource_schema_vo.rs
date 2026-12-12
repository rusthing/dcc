//! # 数据源结构
//!
//! 只给界面做「选表 / 选字段」，不参与判据。列类型原样返回数据库自己的写法，
//! 界面只用来提示，不据此做 SQL 生成以外的推断。

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

/// # 数据源结构
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccDatasourceSchemaVo {
    /// 表列表
    pub tables: Vec<DccTableSchemaVo>,
}

/// # 表
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccTableSchemaVo {
    /// schema；SQLite 没有 schema，返回空
    pub schema: String,
    /// 表名
    pub name: String,
    /// 数据库表备注；无备注或当前数据库不支持时为空
    pub comment: Option<String>,
    /// 字段列表
    pub columns: Vec<DccColumnSchemaVo>,
}

/// # 字段
#[derive(Debug, Clone, Default, Serialize, Deserialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct DccColumnSchemaVo {
    /// 字段名
    pub name: String,
    /// 数据库原始类型
    pub data_type: String,
    /// 字段备注；无备注或当前数据库不支持时为空
    pub comment: Option<String>,
}
