use crate::api_client::dcc_check_item_api_client::DccCheckItemApiClient;
use crate::api_client::dcc_check_run_api_client::DccCheckRunApiClient;
use crate::api_client::dcc_check_state_api_client::DccCheckStateApiClient;
use crate::api_client::dcc_datasource_api_client::DccDatasourceApiClient;
use robotech::macros::api_client;

/// # 数据检查中心 API 客户端
#[api_client]
pub struct DccApiClient {
    pub datasource: DccDatasourceApiClient,
    pub check_item: DccCheckItemApiClient,
    pub check_state: DccCheckStateApiClient,
    pub check_run: DccCheckRunApiClient,
}
