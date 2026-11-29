/**
 * # HTTP 客户端
 *
 * 把服务端 `Ro<T>` 信封统一拆开：成功直接返回 `extra`，失败抛 {@link ApiError}。
 * 写接口需要 `X-User-Id` 写审计字段；这里从统一登录态里取，没有则用系统账号 0。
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
 * # 当前用户ID
 *
 * 六端共用 `adm.auth.session`；dcc-web 目前没有登录页，独立访问时退回系统账号 0
 * （与后端「审计字段允许系统账号」的口径一致）。
 */
function currentUserId(): string {
  try {
    const raw = localStorage.getItem('adm.auth.session');
    if (!raw) return '0';
    const session = JSON.parse(raw) as { userId?: string };
    return session.userId || '0';
  } catch {
    return '0';
  }
}

function authHeaders(): Record<string, string> {
  return { 'X-User-Id': currentUserId() };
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
