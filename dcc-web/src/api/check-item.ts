import { apiDelete, apiGet, apiGetList, apiGetPage, apiPost, apiPut, type QueryParams } from './client';
import type {
  DccCheckItemInput,
  DccCheckItemModifyInput,
  DccCheckItemPageByGroupQuery,
  DccCheckItemVo,
  DccCheckTestDraftInput,
  DccCheckTestVo,
  DccOverviewVo,
  DccScanConfigVo,
  Id,
  PageRx,
} from './types';

const BASE = '/dcc/check-item';

export const checkItemApi = {
  page: (params?: QueryParams): Promise<PageRx<DccCheckItemVo>> => apiGetPage(`${BASE}/search/page`, params),
  list: (params?: QueryParams): Promise<DccCheckItemVo[]> => apiGetList(`${BASE}/list`, params),
  add: (input: DccCheckItemInput): Promise<DccCheckItemVo> => apiPost(BASE, input),
  modify: (input: DccCheckItemModifyInput): Promise<DccCheckItemVo> => apiPut(BASE, input),
  remove: (id: Id): Promise<DccCheckItemVo> => apiDelete(`${BASE}/${id}`),
  /** 立即执行：照常落库、照常报警 */
  run: (ids: Id[]): Promise<string> => apiPost(`${BASE}/run`, { ids }),
  /** 试跑：不落库、不改状态、不报警 */
  test: (id: Id): Promise<DccCheckTestVo> => apiPost(`${BASE}/test`, { id }),
  /** 试跑草稿：保存前验证正在编辑的 SQL 与判据 */
  testDraft: (input: DccCheckTestDraftInput): Promise<DccCheckTestVo> =>
    apiPost(`${BASE}/test-draft`, input),
  silence: (id: Id, silenceUntilMs: number): Promise<unknown> =>
    apiPost(`${BASE}/silence`, { id, silenceUntilMs }),
  /** 取消静默：服务端把 silenceUntilMs 明确写回 NULL */
  cancelSilence: (id: Id): Promise<unknown> => apiPost(`${BASE}/silence`, { id, cancel: true }),
  overview: (): Promise<DccOverviewVo> => apiGet(`${BASE}/overview`),
  scanConfig: (): Promise<DccScanConfigVo> => apiGet(`${BASE}/scan-config`),
  /** 按分组树分页：treeCode 空=全部，__ungrouped=未分组，其它按整棵子树筛；datasourceId 可叠加 */
  pageByGroup: (
    params?: QueryParams & DccCheckItemPageByGroupQuery,
  ): Promise<PageRx<DccCheckItemVo>> =>
    apiGetPage(`${BASE}/page-by-group`, params),
};
