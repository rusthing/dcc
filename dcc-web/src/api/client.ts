/**
 * # HTTP 客户端
 *
 * 把服务端 `Ro<T>` 信封统一拆开：成功直接返回 `extra`，失败抛 {@link ApiError}。
 * 写接口要求带 `X-User-Id`。dcc-svr 目前仍是匿名路由，浏览器侧不能伪造身份，
 * 所以这里只发系统账号 0；将来网关对该服务开启认证后会覆盖成真实用户 ID。
 */

import type { PageRx, PageRxWire, Ro } from './types';

const RO_SUCCESS = 1;
const API_BASE = (import.meta.env.VITE_API_BASE ?? '').replace(/\/+$/, '');

/** msg-svr 的网关前缀：dev 留空走 vite 代理，生产为 `/msg-rs-svr` */
export const MSG_API_BASE = (import.meta.env.VITE_MSG_API_BASE ?? '').replace(/\/+$/, '');

/** 查询参数 */
export type QueryParams = Record<string, string | number | boolean | null | undefined>;

/** 接口异常 */
export class ApiError extends Error {
  readonly result?: number;
  readonly code?: string;
  readonly detail?: string;
  readonly status?: number;

  constructor(
    message: string,
    options: { result?: number; code?: string; detail?: string; status?: number } = {},
  ) {
    super(message);
    this.name = 'ApiError';
    this.result = options.result;
    this.code = options.code;
    this.detail = options.detail;
    this.status = options.status;
  }
}

/**
 * # 操作者 ID
 *
 * 不用 localStorage 里的 `adm.auth.session`：dcc-svr 路由匿名，网关会剥掉浏览器
 * 自带的这个头；前端自己填真实 ID 只会造成「界面像张三、审计是系统」的假象。
 */
function authHeaders(): Record<string, string> {
  return { 'X-User-Id': '0' };
}

/** 空值/空串一律跳过：服务端把「没传」当不筛选 */
function buildQuery(params?: QueryParams): string {
  if (!params) return '';
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue;
    search.append(key, String(value));
  }
  const query = search.toString();
  return query ? `?${query}` : '';
}

async function requestAt<T>(
  base: string,
  method: string,
  path: string,
  options: { params?: QueryParams; body?: unknown } = {},
): Promise<Ro<T>> {
  const url = `${base}${path}${buildQuery(options.params)}`;
  let response: Response;
  try {
    response = await fetch(url, {
      method,
      headers: { 'Content-Type': 'application/json', ...authHeaders() },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new ApiError(`请求 ${method} ${path} 失败：${reason}`);
  }

  const text = await response.text();
  let payload: unknown;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
  }
  const ro = payload as Ro<T> | undefined;

  if (!response.ok) {
    throw new ApiError(ro?.msg || `HTTP ${response.status} ${response.statusText}`, {
      status: response.status,
      code: ro?.code,
      detail: ro?.detail,
    });
  }
  if (!ro || typeof ro.result !== 'number') {
    throw new ApiError('响应格式不符合 Ro 约定', { status: response.status });
  }
  if (ro.result !== RO_SUCCESS) {
    throw new ApiError(ro.msg || '提交失败，请稍后重试', {
      result: ro.result,
      code: ro.code,
      detail: ro.detail,
    });
  }
  return ro;
}

async function request<T>(
  method: string,
  path: string,
  options: { params?: QueryParams; body?: unknown } = {},
): Promise<Ro<T>> {
  return requestAt<T>(API_BASE, method, path, options);
}

export async function apiGet<T>(path: string, params?: QueryParams): Promise<T> {
  const ro = await request<T>('GET', path, { params });
  return ro.extra as T;
}

export async function apiGetList<T>(path: string, params?: QueryParams): Promise<T[]> {
  const ro = await request<T[]>('GET', path, { params });
  return ro.extra ?? [];
}

export async function apiGetPage<T>(path: string, params?: QueryParams): Promise<PageRx<T>> {
  const ro = await request<PageRxWire<T>>('GET', path, { params });
  const page = ro.extra;
  if (!page) return { pageNum: 1, total: 0, list: [] };
  return {
    pageNum: Number(page.pageNum ?? 1) || 1,
    total: Number(page.total ?? 0) || 0,
    list: page.list ?? [],
  };
}

export async function apiPost<T>(path: string, body?: unknown): Promise<T> {
  const ro = await request<T>('POST', path, { body });
  return ro.extra as T;
}

export async function apiPut<T>(path: string, body?: unknown): Promise<T> {
  const ro = await request<T>('PUT', path, { body });
  return ro.extra as T;
}

export async function apiDelete<T>(path: string, params?: QueryParams): Promise<T> {
  const ro = await request<T>('DELETE', path, { params });
  return ro.extra as T;
}

export async function apiGetAt<T>(base: string, path: string, params?: QueryParams): Promise<T> {
  const ro = await requestAt<T>(base, 'GET', path, { params });
  return ro.extra as T;
}

export async function apiGetListAt<T>(base: string, path: string, params?: QueryParams): Promise<T[]> {
  const ro = await requestAt<T[]>(base, 'GET', path, { params });
  return ro.extra ?? [];
}

export async function apiPostAt<T>(base: string, path: string, body?: unknown): Promise<T> {
  const ro = await requestAt<T>(base, 'POST', path, { body });
  return ro.extra as T;
}

export async function apiPutAt<T>(base: string, path: string, body?: unknown): Promise<T> {
  const ro = await requestAt<T>(base, 'PUT', path, { body });
  return ro.extra as T;
}

export async function apiDeleteAt<T>(base: string, path: string, params?: QueryParams): Promise<T> {
  const ro = await requestAt<T>(base, 'DELETE', path, { params });
  return ro.extra as T;
}
