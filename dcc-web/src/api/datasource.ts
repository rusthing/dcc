import { apiDelete, apiGetPage, apiPost, apiPut, type QueryParams } from './client';
import type {
  DccDatasourceModifyInput,
  DccDatasourceInput,
  DccDatasourceSchemaVo,
  DccDatasourceVo,
  Id,
  PageRx,
} from './types';

const BASE = '/dcc/datasource';

export const datasourceApi = {
  page: (params?: QueryParams): Promise<PageRx<DccDatasourceVo>> => apiGetPage(`${BASE}/page`, params),
  add: (input: DccDatasourceInput): Promise<DccDatasourceVo> => apiPost(BASE, input),
  modify: (input: DccDatasourceModifyInput): Promise<DccDatasourceVo> => apiPut(BASE, input),
  remove: (id: Id): Promise<DccDatasourceVo> => apiDelete(`${BASE}/${id}`),
  testConnection: (id: Id): Promise<string> => apiPost(`${BASE}/test-connection`, { id }),
  schema: (id: Id): Promise<DccDatasourceSchemaVo> => apiPost(`${BASE}/schema`, { id }),
};
