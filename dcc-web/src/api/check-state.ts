import { apiGetList, apiGetPage, type QueryParams } from './client';
import type { DccCheckStateVo, PageRx } from './types';

const BASE = '/dcc/check-state';

export const checkStateApi = {
  page: (params?: QueryParams): Promise<PageRx<DccCheckStateVo>> => apiGetPage(`${BASE}/search/page`, params),
  list: (params?: QueryParams): Promise<DccCheckStateVo[]> => apiGetList(`${BASE}/list`, params),
};
