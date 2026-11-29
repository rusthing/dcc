use crate::dto::*;
use crate::vo::{DccCheckItemExVo, DccCheckItemVo};
use robotech::macros::feign;
use robotech::micro_svc::FeignApiClient;

#[feign]
pub struct DccCheckItemApiClient {
    client: FeignApiClient,
}

impl DccCheckItemApiClient {
    pub fn new(client: FeignApiClient) -> Self {
        Self { client }
    }
}
