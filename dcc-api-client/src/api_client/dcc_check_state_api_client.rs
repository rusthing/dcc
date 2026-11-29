use crate::dto::*;
use crate::vo::{DccCheckStateExVo, DccCheckStateVo};
use robotech::macros::feign;
use robotech::micro_svc::FeignApiClient;

#[feign]
pub struct DccCheckStateApiClient {
    client: FeignApiClient,
}

impl DccCheckStateApiClient {
    pub fn new(client: FeignApiClient) -> Self {
        Self { client }
    }
}
