/**
 * # 人员目录（adm 只读）
 *
 * 通知接收对象里的用户 / 角色 / 组织存的是 adm 的 ID；这里用统一登录态读
 * adm 的列表接口，供「通知设置」的选择面板与名称解析使用。与 msg-web 的
 * `api/directory.ts` 同口径：
 * - GET `${ADM_API_BASE}/user/list?_orderBy=name:asc`
 * - GET `${ADM_API_BASE}/role/list?_orderBy=sort_order:asc`
 * - GET `${ADM_API_BASE}/org/list?_orderBy=tree_code:asc`
 * - GET `${ADM_API_BASE}/role-group/list?_orderBy=tree_code:asc`（角色分组，可选）
 *
 * adm 列表 VO 的 `realName` 已脱敏（如「张*」），不能当展示名；用户显示用
 * `nickName || name`。adm 的数据范围会收窄可见对象，看不到的目标由上层回退显示
 * `类别 #ID`，不绕过 adm 权限。
 */

import { ADM_API_BASE } from '@/lib/adm-api';
import { request } from '@/lib/http';

export type DirectoryKind = 'user' | 'role' | 'org';

export interface DirectoryEntry {
  id: string;
  kind: DirectoryKind;
  /** 展示名：用户 `nickName || name`，角色 `name`，组织 `fullName || name` */
  label: string;
  name: string;
  detail?: string;
  code?: string;
  fullName?: string;
  treeCode?: string;
  groupId?: string;
  groupLabel?: string;
  enabled: boolean;
}

export interface RoleGroupEntry {
  id: string;
  name: string;
  treeCode?: string;
}

export interface DirectoryState {
  users: DirectoryEntry[];
  roles: DirectoryEntry[];
  orgs: DirectoryEntry[];
  roleGroups: RoleGroupEntry[];
  errors: Partial<Record<DirectoryKind | 'roleGroup', string>>;
}

export interface DirectoryIndex {
  user: Map<string, DirectoryEntry>;
  role: Map<string, DirectoryEntry>;
  org: Map<string, DirectoryEntry>;
}

export const EMPTY_DIRECTORY_STATE: DirectoryState = {
  users: [],
  roles: [],
  orgs: [],
  roleGroups: [],
  errors: {},
};

export const EMPTY_DIRECTORY_INDEX: DirectoryIndex = {
  user: new Map(),
  role: new Map(),
  org: new Map(),
};

function textOf(value: unknown): string {
  if (value === undefined || value === null) return '';
  return String(value).trim();
}

function rowsOf(value: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object');
}

const PATHS: Record<DirectoryKind, string> = {
  user: '/user/list',
  role: '/role/list',
  org: '/org/list',
};

const ORDERS: Record<DirectoryKind, string> = {
  user: 'name:asc',
  role: 'sort_order:asc',
  org: 'tree_code:asc',
};

/**
 * adm 列表行 → 目录条目。纯函数导出给单测；字段名用 adm VO 的 camelCase。
 * 停用对象保留（enabled=false）——已保存的历史目标仍需要解析出名字。
 */
export function toDirectoryEntry(kind: DirectoryKind, row: Record<string, unknown>): DirectoryEntry | undefined {
  const id = textOf(row.id);
  if (!id) return undefined;
  const enabled = row.enabled !== false;
  if (kind === 'user') {
    const login = textOf(row.name);
    const nickName = textOf(row.nickName);
    const label = nickName || login || id;
    const code = textOf(row.code);
    return {
      id,
      kind,
      label,
      name: login || label,
      detail: code ? `工号 ${code} · ID ${id}` : `ID ${id}`,
      code: code || undefined,
      enabled,
    };
  }
  if (kind === 'org') {
    const name = textOf(row.name) || id;
    const fullName = textOf(row.fullName);
    const treeCode = textOf(row.treeCode);
    return {
      id,
      kind,
      label: fullName || name,
      name,
      detail: treeCode ? `${treeCode} · ID ${id}` : `ID ${id}`,
      fullName: fullName || undefined,
      treeCode: treeCode || undefined,
      enabled,
    };
  }
  const name = textOf(row.name) || id;
  const groupId = textOf(row.groupId);
  return {
    id,
    kind,
    label: name,
    name,
    detail: `ID ${id}`,
    groupId: groupId || undefined,
    enabled,
  };
}

async function fetchList(path: string, query: Record<string, string>): Promise<Array<Record<string, unknown>>> {
  const rows = await request<unknown>(path, { baseUrl: ADM_API_BASE, query });
  return rowsOf(rows);
}

export async function loadDirectory(kind: DirectoryKind): Promise<DirectoryEntry[]> {
  const rows = await fetchList(PATHS[kind], { _orderBy: ORDERS[kind] });
  return rows
    .map((row) => toDirectoryEntry(kind, row))
    .filter((item): item is DirectoryEntry => Boolean(item));
}

export async function loadRoleGroups(): Promise<RoleGroupEntry[]> {
  const rows = await fetchList('/role-group/list', { _orderBy: 'tree_code:asc' });
  return rows
    .map((row): RoleGroupEntry | undefined => {
      const id = textOf(row.id);
      if (!id) return undefined;
      return {
        id,
        name: textOf(row.name) || id,
        treeCode: textOf(row.treeCode) || undefined,
      };
    })
    .filter((item): item is RoleGroupEntry => Boolean(item));
}

function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason);
}

/** 一次并发拉齐三类目录 + 角色分组；任一项失败只记在 errors 里，其余照常可用 */
export async function loadAllDirectory(): Promise<DirectoryState> {
  const [userResult, roleResult, orgResult, groupResult] = await Promise.allSettled([
    loadDirectory('user'),
    loadDirectory('role'),
    loadDirectory('org'),
    loadRoleGroups(),
  ]);
  const errors: DirectoryState['errors'] = {};
  const valueOf = <T,>(result: PromiseSettledResult<T>, fallback: T, key: keyof DirectoryState['errors']): T => {
    if (result.status === 'fulfilled') return result.value;
    errors[key] = errorText(result.reason);
    return fallback;
  };
  const users = valueOf(userResult, [], 'user');
  const roles = valueOf(roleResult, [], 'role');
  const orgs = valueOf(orgResult, [], 'org');
  const roleGroups = valueOf(groupResult, [], 'roleGroup');
  const groupNameById = new Map(roleGroups.map((group) => [group.id, group.name]));
  for (const role of roles) {
    if (!role.groupId) continue;
    role.groupLabel = groupNameById.get(role.groupId) ?? '未分组';
    role.detail = `${role.groupLabel} · ID ${role.id}`;
  }
  return { users, roles, orgs, roleGroups, errors };
}

export function indexOfDirectory(state: DirectoryState): DirectoryIndex {
  return {
    user: new Map(state.users.map((entry) => [entry.id, entry])),
    role: new Map(state.roles.map((entry) => [entry.id, entry])),
    org: new Map(state.orgs.map((entry) => [entry.id, entry])),
  };
}

export function entriesOfKind(state: DirectoryState, kind: DirectoryKind): DirectoryEntry[] {
  if (kind === 'user') return state.users;
  if (kind === 'role') return state.roles;
  return state.orgs;
}

/** 已保存的 ID → 目录条目；目录失败或不在可见范围时返回 undefined，由调用方回退显示 ID */
export function lookupDirectory(
  index: DirectoryIndex | null | undefined,
  kind: DirectoryKind,
  id: string,
): DirectoryEntry | undefined {
  return index?.[kind]?.get(String(id));
}
