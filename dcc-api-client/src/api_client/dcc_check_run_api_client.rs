use crate::dto::*;
use crate::vo::{DccCheckRunExVo, DccCheckRunVo};
use robotech::macros::feign;
use robotech::micro_svc::FeignApiClient;

#[feign]
pub struct DccCheckRunApiClient {
    client: FeignApiClient,
}

impl DccCheckRunApiClient {
    pub fn new(client: FeignApiClient) -> Self {
        Self { client }
    }
}
