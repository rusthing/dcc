import { apiDelete, apiGet, apiPost, apiPut, type QueryParams } from './client';
import type {
  DccCheckGroupInput,
  DccCheckGroupModifyInput,
  DccCheckGroupTreeVo,
  DccCheckGroupVo,
  Id,
} from './types';

const BASE = '/dcc/check-group';

export const checkGroupApi = {
  /** 整棵树（带直属/子树检查项计数） */
  tree: (): Promise<DccCheckGroupTreeVo[]> => apiGet(`${BASE}/tree`),
  add: (input: DccCheckGroupInput): Promise<DccCheckGroupVo> => apiPost(BASE, input),
  modify: (input: DccCheckGroupModifyInput): Promise<DccCheckGroupVo> => apiPut(BASE, input),
  remove: (id: Id): Promise<DccCheckGroupVo> => apiDelete(`${BASE}/${id}`),
  breadcrumb: (treeCode: string): Promise<string[]> =>
    apiGet(`${BASE}/breadcrumb`, { treeCode } satisfies QueryParams),
};
