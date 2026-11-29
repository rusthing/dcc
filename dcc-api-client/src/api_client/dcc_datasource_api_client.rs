use crate::dto::*;
use crate::vo::{DccDatasourceExVo, DccDatasourceVo};
use robotech::macros::feign;
use robotech::micro_svc::FeignApiClient;

#[feign]
pub struct DccDatasourceApiClient {
    client: FeignApiClient,
}

impl DccDatasourceApiClient {
    pub fn new(client: FeignApiClient) -> Self {
        Self { client }
    }
}
