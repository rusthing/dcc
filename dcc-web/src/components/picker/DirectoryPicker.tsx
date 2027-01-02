/**
 * 目录选择面板（dcc 侧适配层）。
 *
 * 面板本体复用 kit 的 `ManagedPicker`（与 adm 用户管理页同一套）；这里只把
 * adm 目录条目映射成通用 props。候选只给启用对象（由 ManagedPicker 的
 * activeRecords 统一过滤），历史值通过 `selectedLabel` 显示原名。
 */

import { useMemo } from 'react';
import type { DirectoryEntry, DirectoryKind, RoleGroupEntry } from '@/api/directory';
import { ManagedPicker, type PickerColumn, type PickerTreeNode } from './ManagedPicker';

interface DirectoryPickerProps {
  value?: string | null;
  onChange: (value: string) => void;
  entries: DirectoryEntry[];
  kind: DirectoryKind;
  roleGroups?: RoleGroupEntry[];
  loading?: boolean;
  disabled?: boolean;
  allowClear?: boolean;
  placeholder?: string;
  title?: string;
  emptyText?: string;
}

function searchTextOf(entry: DirectoryEntry): string {
  return [entry.label, entry.name, entry.detail, entry.code, entry.treeCode, entry.groupLabel, entry.id]
    .filter(Boolean)
    .join(' ');
}

/** org 的树用 treeCode 表达层级；role 的树用角色分组表（无 treeCode 时退化成扁平列表） */
function treeOf(
  kind: DirectoryKind,
  entries: DirectoryEntry[],
  roleGroups?: RoleGroupEntry[],
): PickerTreeNode[] | undefined {
  if (kind === 'org') {
    return entries
      .filter((entry) => entry.treeCode)
      .map((entry) => ({
        id: entry.id,
        label: entry.label,
        treeCode: entry.treeCode,
        disabled: !entry.enabled,
      }))
      .sort((a, b) => String(a.treeCode).localeCompare(String(b.treeCode)));
  }
  if (kind === 'role' && roleGroups && roleGroups.length > 0) {
    return roleGroups.map((group) => ({
      id: group.id,
      label: group.name,
      treeCode: group.treeCode,
    }));
  }
  return undefined;
}

export function DirectoryPicker({
  value,
  onChange,
  entries,
  kind,
  roleGroups,
  loading = false,
  disabled = false,
  allowClear = true,
  placeholder = '请选择',
  title = '请选择目标对象',
  emptyText = '目录里还没有可选对象',
}: DirectoryPickerProps) {
  const current = value === undefined || value === null ? '' : String(value);
  const tree = useMemo(() => treeOf(kind, entries, roleGroups), [kind, entries, roleGroups]);

  const columns: PickerColumn<DirectoryEntry>[] = useMemo(
    () => [
      {
        key: 'name',
        label: '名称',
        className: 'w-[62%]',
        render: (entry) => (
          <div className="flex min-w-0 flex-col">
            <span className="truncate font-medium text-ink">{entry.label}</span>
            {kind === 'role' && entry.groupLabel ? (
              <span className="truncate text-[11px] text-muted">{entry.groupLabel}</span>
            ) : kind === 'org' && entry.treeCode ? (
              <span className="truncate font-mono text-[11px] text-muted">{entry.treeCode}</span>
            ) : kind === 'user' && entry.detail ? (
              <span className="truncate text-[11px] text-muted">{entry.detail}</span>
            ) : null}
          </div>
        ),
      },
      {
        key: 'id',
        label: 'ID',
        render: (entry) => (
          <span className="font-mono text-[11px] text-muted">
            {kind === 'org' ? (entry.treeCode ?? `#${entry.id}`) : `#${entry.id}`}
          </span>
        ),
      },
    ],
    [kind],
  );

  const rowGroups = useMemo(() => {
    if (kind === 'org') return (entry: DirectoryEntry) => [entry.id];
    if (kind === 'role') return (entry: DirectoryEntry) => (entry.groupId ? [entry.groupId] : []);
    return undefined;
  }, [kind]);

  return (
    <ManagedPicker<DirectoryEntry>
      value={current}
      onChange={onChange}
      items={entries}
      rowId={(entry) => entry.id}
      rowLabel={(entry) => entry.label}
      rowSearchText={searchTextOf}
      selectedLabel={(id) => entries.find((entry) => entry.id === id)?.label}
      columns={columns}
      tree={tree}
      treeTitle={kind === 'role' ? '角色分组' : '组织'}
      treeEmptyText={kind === 'role' ? '暂无角色分组' : '暂无组织'}
      rowGroups={rowGroups}
      title={title}
      placeholder={placeholder}
      searchPlaceholder={kind === 'user' ? '搜索姓名、工号或 ID' : '搜索名称、编码或 ID'}
      loading={loading}
      disabled={disabled}
      allowClear={allowClear}
      emptyText={emptyText}
    />
  );
}
