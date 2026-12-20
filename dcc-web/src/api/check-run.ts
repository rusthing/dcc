import { apiGetList, apiGetPage, type QueryParams } from './client';
import type { DccCheckRunVo, PageRx } from './types';

const BASE = '/dcc/check-run';

export const checkRunApi = {
  page: (params?: QueryParams): Promise<PageRx<DccCheckRunVo>> => apiGetPage(`${BASE}/search/page`, params),
  list: (params?: QueryParams): Promise<DccCheckRunVo[]> => apiGetList(`${BASE}/list`, params),
};
