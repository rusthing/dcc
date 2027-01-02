/**
 * # 检查项
 *
 * 左侧是事件分组树（即检查分组）：管理分组的增删改查与拖拽都在这棵树上完成，
 * 选中父组按整棵子树筛，选中「未分组」只看没有 groupId 的项。
 * 状态不在检查项表里：列表按 `itemId` 关联 `check-state` 展示当前状态。
 * 四个动作：试跑（不落库）、立即执行、静默、编辑。
 */

import { Bell, BellOff, BellRing, Copy, MoreHorizontal, Pencil, PlayCircle, Plus, RefreshCw, Search, Trash2 } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { keywordMatcher } from "@/lib/keyword";
import { Alert, App, Button, Card, DatePicker, Descriptions, Empty, Form, Input, Modal, Select, Space, Switch, Dropdown, Tag, Tooltip, Tree, TreeSelect, Typography, useAuditConfirm } from '@/components/ui/compat';
import type { LegacyTreeNode as DataNode, TreeSelectProps } from '@/components/ui/compat';
import dayjs, { type Dayjs } from "@/lib/dayjs";
import { useCallback, useEffect, useMemo, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react';
import { checkGroupApi } from '../../api/check-group';
import { checkItemApi } from '../../api/check-item';
import type { QueryParams } from '../../api/client';
import { checkStateApi } from '../../api/check-state';
import { datasourceApi } from '../../api/datasource';
import type {
  DccCheckGroupInput,
  DccCheckGroupTreeVo,
  DccCheckItemVo,
  DccCheckStateVo,
  DccCheckTestVo,
  DccDatasourceVo,
  DccScanConfigVo,
} from '../../api/types';
import { JsonView } from '@/components/ui/JsonView';
import { StatusTag } from '../../components/StatusTag';
import {
  SEVERITY_COLOR,
  SEVERITY_LABEL,
  formatDurationMs,
  formatMs,
} from '../../dic';
import { SpecTable, specColumnFilterParams, type SpecColumn, type SpecSort } from '../../components/SpecTable';
import { columnValuesLoader } from '@/lib/crud-api';
import { orderByParam } from '../../lib/table-sort';
import type { ColumnFilterValues } from '../../components/crud/column-filter';
import { usePagedQuery } from '@/lib/usePagedQuery';
import { CheckItemFormModal, toCheckItemInput, type CheckItemFormValues } from './CheckItemForm';
import { SearchInput } from '@/components/ui/primitives';
import { msgApi } from '../../api/msg';
import { buildNotifySnapshot, statusOfItem, summaryOfItem, type NotifySnapshot } from '../notify/notify-model';

import { listImportConfig } from "@/lib/list-import";

/** 列表导入：经 adm 代理走 IEH，逐行调用 `POST /dcc/check-item`。 */
const importConfig = listImportConfig({
  prefix: "/dcc/check-item",
  title: "检查项",
  columns: [
    { label: "编码", field: "code", required: true },
    { label: "名称", field: "name", required: true },
    { label: "数据源ID", field: "datasourceId", required: true },
    { label: "分组ID", field: "groupId" },
    { label: "检查SQL", field: "checkSql", required: true },
    { label: "判据类型", field: "expectKind", kind: 1, required: true },
    { label: "判据参数", field: "expectJson" },
    { label: "样本行数上限", field: "sampleLimit", kind: 1, required: true },
    { label: "严重程度", field: "severity", kind: 1, required: true },
    { label: "检查周期（毫秒）", field: "intervalMs", kind: 1, required: true },
    { label: "单次超时（毫秒）", field: "timeoutMs", kind: 1, required: true },
    { label: "备注", field: "remark" },
  ],
});

const UNGROUPED = '__ungrouped';

const LOAD_ERROR_LABEL: Record<string, string> = {
  groups: '事件分组',
  states: '当前状态',
  datasources: '数据源列表',
  scanConfig: '扫描配置',
  notify: '通知配置',
};

/** 把分组树拍平成 id -> 名称路径，列表里展示完整路径 */
function pathMap(list: DccCheckGroupTreeVo[], prefix: string[] = []): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const node of list) {
    const path = [...prefix, node.name];
    map.set(node.id, path);
    for (const [id, childPath] of pathMap(node.children, path)) map.set(id, childPath);
  }
  return map;
}

interface FlatGroup extends DccCheckGroupTreeVo {
  depth: number;
}

function flattenGroups(list: DccCheckGroupTreeVo[], depth = 0): FlatGroup[] {
  return list.flatMap((node) => [{ ...node, depth }, ...flattenGroups(node.children, depth + 1)]);
}

/** 过滤时保留命中节点及其祖先，避免子树被摘掉后看不出层级 */
function filterGroups(list: DccCheckGroupTreeVo[], keyword: string): DccCheckGroupTreeVo[] {
  const matches = keywordMatcher(keyword);
  const walk = (nodes: DccCheckGroupTreeVo[]): DccCheckGroupTreeVo[] =>
    nodes.flatMap((node) => {
      if (matches(node.name)) return [node];
      const children = walk(node.children);
      return children.length ? [{ ...node, children }] : [];
    });
  return walk(list);
}

/** 树节点上的小操作：包在 compat Tree 的标题 button 里，用 span 避免嵌套 button */
function TreeAction({ label, onClick, danger, children }: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  children: ReactNode;
}) {
  const activate = (event: MouseEvent | KeyboardEvent) => {
    event.stopPropagation();
    onClick();
  };
  return (
    <Tooltip title={label}>
      <span
        role="button"
        tabIndex={0}
        aria-label={label}
        className={`dcc-tree-action${danger ? ' dcc-tree-action-danger' : ''}`}
        onClick={activate}
        onKeyDown={(event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            activate(event);
          }
        }}
      >
        {children}
      </span>
    </Tooltip>
  );
}

export default function CheckItemPage() {
  const { message } = App.useApp();
  const navigate = useNavigate();
  const auditConfirm = useAuditConfirm();
  const [silenceForm] = Form.useForm();
  const [keywordInput, setKeywordInput] = useState('');
  const [keyword, setKeyword] = useState('');
  const [groupTree, setGroupTree] = useState<DccCheckGroupTreeVo[]>([]);
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null);
  const [groupsLoading, setGroupsLoading] = useState(false);
  const [groupKeyword, setGroupKeyword] = useState('');
  const [groupForm] = Form.useForm<DccCheckGroupInput>();
  const [groupFormOpen, setGroupFormOpen] = useState(false);
  const [editingGroup, setEditingGroup] = useState<FlatGroup | null>(null);
  const [groupParentCode, setGroupParentCode] = useState<string | null>(null);
  const [groupSubmitting, setGroupSubmitting] = useState(false);
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  /** 选中分组的整棵子树折叠成 `group_id` 的 Bean Searcher 条件；未分组是 `nl`。 */
  const groupScope = useMemo<QueryParams>(() => {
    if (!selectedGroup) return {};
    if (selectedGroup === UNGROUPED) return { 'group_id-op': 'nl' };
    const ids = flattenGroups(groupTree)
      .filter((group) => group.treeCode.startsWith(selectedGroup))
      .map((group) => String(group.id));
    if (!ids.length) return { group_id: '__no_group__' };
    return { 'group_id-op': 'il', ...Object.fromEntries(ids.map((id, index) => [`group_id-${index}`, id])) };
  }, [selectedGroup, groupTree]);
  // 列筛选先折算成检索参数再进 fetchPage：`columns` 在页面后段才定义，
  // 直接进依赖数组会在定义前取值。
  const [columnParams, setColumnParams] = useState<QueryParams>({});
  const [selectedDatasource, setSelectedDatasource] = useState<string | undefined>();
  /** 列数据库值筛选与页面树的固定范围同口径（分组子树 + 数据源） */
  const loadColumnValues = useMemo(
    () =>
      columnValuesLoader('/dcc/check-item', {
        ...groupScope,
        ...(selectedDatasource ? { datasource_id: selectedDatasource } : {}),
      }),
    [groupScope, selectedDatasource],
  );
  const [sorts, setSorts] = useState<SpecSort[]>([]);
  const fetchPage = useCallback(
    (params: QueryParams) =>
      checkItemApi.page({
        ...groupScope,
        datasource_id: selectedDatasource,
        ...columnParams,
        _keyword: keyword || undefined,
        _page: Number(params._page ?? 1),
        _size: Number(params._size ?? 10),
        _orderBy: sorts.length > 0 ? orderByParam(sorts, "") : undefined,
        ...params,
      }),
    [groupScope, selectedDatasource, columnParams, keyword, sorts],
  );
  const page = usePagedQuery<DccCheckItemVo>(fetchPage, {}, 10, 'dcc-check-items-page');
  const [states, setStates] = useState<Record<string, DccCheckStateVo>>({});
  const [datasources, setDatasources] = useState<DccDatasourceVo[]>([]);
  const [scanConfig, setScanConfig] = useState<DccScanConfigVo | null>(null);
  const [notifySnapshot, setNotifySnapshot] = useState<NotifySnapshot | null>(null);
  const [loadErrors, setLoadErrors] = useState<Record<string, string>>({});
  const [editing, setEditing] = useState<DccCheckItemVo | null>(null);
  const [copyFrom, setCopyFrom] = useState<DccCheckItemVo | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [testTarget, setTestTarget] = useState<DccCheckItemVo | null>(null);
  const [testResult, setTestResult] = useState<DccCheckTestVo | null>(null);
  const [testing, setTesting] = useState(false);

  const [silenceTarget, setSilenceTarget] = useState<DccCheckItemVo | null>(null);
  const [silenceUntil, setSilenceUntil] = useState<Dayjs | null>(null);

  const markLoadError = useCallback((key: string, error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    setLoadErrors((prev) => ({ ...prev, [key]: detail }));
  }, []);
  const clearLoadError = useCallback((key: string) => {
    setLoadErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  }, []);

  const loadGroups = useCallback(async () => {
    setGroupsLoading(true);
    try {
      setGroupTree(await checkGroupApi.tree());
      clearLoadError('groups');
    } catch (error) {
      // 分组只是导航辅助：失败时退回「全部」，但必须说明树是空的，不是真没分组
      setGroupTree([]);
      markLoadError('groups', error);
    } finally {
      setGroupsLoading(false);
    }
  }, [clearLoadError, markLoadError]);

  const loadStates = useCallback(async () => {
    try {
      const list = await checkStateApi.list();
      const map: Record<string, DccCheckStateVo> = {};
      for (const state of list) map[state.itemId] = state;
      setStates(map);
      clearLoadError('states');
    } catch (error) {
      setStates({});
      markLoadError('states', error);
    }
  }, [clearLoadError, markLoadError]);

  const loadDatasources = useCallback(async () => {
    try {
      const result = await datasourceApi.page({ _page: 1, _size: 200 });
      setDatasources(result.list);
      clearLoadError('datasources');
    } catch (error) {
      setDatasources([]);
      markLoadError('datasources', error);
    }
  }, [clearLoadError, markLoadError]);

  const loadScanConfig = useCallback(async () => {
    try {
      setScanConfig(await checkItemApi.scanConfig());
      clearLoadError('scanConfig');
    } catch (error) {
      // 周期校验口径依赖 tick：加载失败时不能悄悄按 30s 校验
      setScanConfig(null);
      markLoadError('scanConfig', error);
    }
  }, [clearLoadError, markLoadError]);

  const loadNotify = useCallback(async () => {
    try {
      const [messages, targets, bindings, categories, categoryChannels, channels] = await Promise.all([
        msgApi.messages(),
        msgApi.targets(),
        msgApi.bindings(),
        msgApi.categories(),
        msgApi.categoryChannels(),
        msgApi.channels(),
      ]);
      setNotifySnapshot(buildNotifySnapshot({ messages, targets, bindings, categories, categoryChannels, channels }));
      clearLoadError('notify');
    } catch (error) {
      setNotifySnapshot(null);
      markLoadError('notify', error);
    }
  }, [clearLoadError, markLoadError]);

  const loadAll = useCallback(() => {
    page.reload();
    void loadStates();
    void loadGroups();
    void loadDatasources();
    void loadScanConfig();
    void loadNotify();
  }, [page, loadStates, loadGroups, loadDatasources, loadScanConfig, loadNotify]);

  useEffect(() => {
    void loadStates();
    void loadGroups();
    void loadDatasources();
    void loadScanConfig();
    void loadNotify();
  }, [loadStates, loadGroups, loadDatasources, loadScanConfig, loadNotify]);

  // 选中分组或提交关键字后回到第一页；fetchPage 闭包已拿到最新条件
  useEffect(() => {
    page.search({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedGroup, groupScope, selectedDatasource, keyword]);

  const groupPaths = useMemo(() => pathMap(groupTree), [groupTree]);
  const datasourceNames = useMemo(
    () => new Map(datasources.map((datasource) => [datasource.id, datasource.name])),
    [datasources],
  );
  const groupNameByCode = useMemo(() => {
    const map = new Map<string, string>();
    const walk = (list: DccCheckGroupTreeVo[]) => {
      for (const node of list) {
        map.set(node.treeCode, node.name);
        walk(node.children);
      }
    };
    walk(groupTree);
    return map;
  }, [groupTree]);
  const groupByCode = useMemo(
    () => new Map(flattenGroups(groupTree).map((group) => [group.treeCode, group])),
    [groupTree],
  );

  const openGroupCreate = (parent: FlatGroup | null) => {
    setEditingGroup(null);
    setGroupParentCode(parent?.treeCode ?? null);
    groupForm.setFieldsValue({ name: '', parentCode: parent?.treeCode ?? null, remark: '' });
    setGroupFormOpen(true);
  };

  const openGroupEdit = (group: FlatGroup) => {
    setEditingGroup(group);
    setGroupParentCode(group.parentCode ?? null);
    groupForm.setFieldsValue({ name: group.name, parentCode: group.parentCode ?? null, remark: group.remark ?? '' });
    setGroupFormOpen(true);
  };

  const submitGroup = async () => {
    const values = await groupForm.validateFields();
    setGroupSubmitting(true);
    try {
      if (editingGroup) {
        const nextParent = values.parentCode ?? null;
        await checkGroupApi.modify({
          id: editingGroup.id,
          name: values.name.trim(),
          // 父级没变就不传：服务端把「传 parentCode」视为一次移动，会排到同级末尾
          ...(nextParent !== (editingGroup.parentCode ?? null) ? { parentCode: nextParent } : {}),
          remark: values.remark?.trim() || null,
        });
        message.success('事件分组已更新');
      } else {
        await checkGroupApi.add({
          name: values.name.trim(),
          parentCode: values.parentCode ?? null,
          remark: values.remark?.trim() || null,
        });
        message.success('事件分组已新增');
      }
      setGroupFormOpen(false);
      await loadGroups();
      page.reload();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setGroupSubmitting(false);
    }
  };

  const removeGroup = async (group: FlatGroup) => {
    try {
      await checkGroupApi.remove(group.id);
      message.success(`事件分组「${group.name}」已删除`);
      if (selectedGroup && (selectedGroup === group.treeCode || selectedGroup.startsWith(group.treeCode))) {
        setSelectedGroup(null);
      }
      await loadGroups();
      page.reload();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  const moveGroup = async (dragCode: string, targetCode: string) => {
    if (!dragCode || !targetCode || dragCode === UNGROUPED || targetCode === UNGROUPED) return;
    const drag = groupByCode.get(dragCode);
    const target = groupByCode.get(targetCode);
    if (!drag || !target || dragCode === targetCode) return;
    // treeCode 是路径编码：目标在拖动节点子树里会成环，父级没变则无意义
    if (target.treeCode === drag.parentCode || target.treeCode.startsWith(drag.treeCode)) return;
    try {
      await checkGroupApi.modify({ id: drag.id, parentCode: target.treeCode });
      message.success(`「${drag.name}」已移到「${target.name}」下`);
      await loadGroups();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  const treeData = useMemo<DataNode[]>(() => {
    const build = (list: DccCheckGroupTreeVo[]): DataNode[] =>
      list.map((node) => {
        const group = groupByCode.get(node.treeCode) as FlatGroup;
        return {
          key: node.treeCode,
          title: (
            <span className="dcc-tree-node">
              <span className="dcc-tree-node-label">
                <span>{node.name}</span>
                <span className="dcc-tree-node-count">{node.totalItemCount}</span>
              </span>
              <span className="dcc-tree-node-actions">
                <TreeAction label="新增子分组" onClick={() => openGroupCreate(group)}><Plus size={13} /></TreeAction>
                <TreeAction label="编辑分组" onClick={() => openGroupEdit(group)}><Pencil size={13} /></TreeAction>
                <TreeAction label="删除分组" danger onClick={() => void auditConfirm({
                  title: `删除「${node.name}」？`,
                  content: '会连同整棵子树一起删除；子树里有检查项时服务端会拒绝。请输入审核口令。',
                  okText: '删除',
                  onOk: () => removeGroup(group),
                }).catch((error) => message.error(error instanceof Error ? error.message : String(error)))}><Trash2 size={13} /></TreeAction>
              </span>
            </span>
          ),
          children: build(node.children),
        };
      });
    return [
      {
        key: '',
        title: <span className="dcc-tree-title"><span>全部检查项</span></span>,
        children: [
          {
            key: UNGROUPED,
            title: <span className="dcc-tree-title"><span>未分组</span></span>,
          },
          ...build(filterGroups(groupTree, groupKeyword)),
        ],
      },
    ];
  }, [groupTree, groupKeyword, groupByCode, auditConfirm, message]);

  const parentOptions = useMemo(() => {
    const build = (list: DccCheckGroupTreeVo[]): NonNullable<TreeSelectProps['treeData']> =>
      list.map((node) => ({
        value: node.treeCode,
        title: node.name,
        // 编辑时不能把节点挂到自己或自己的子孙下
        disabled: !!editingGroup && node.treeCode.startsWith(editingGroup.treeCode),
        children: build(node.children),
      }));
    return build(groupTree);
  }, [groupTree, editingGroup]);

  const selectedLabel =
    selectedGroup === UNGROUPED
      ? '未分组'
      : selectedGroup
        ? groupNameByCode.get(selectedGroup) ?? '分组'
        : '全部检查项';

  const openCreate = () => {
    setEditing(null);
    setCopyFrom(null);
    setFormOpen(true);
  };

  const openEdit = (record: DccCheckItemVo) => {
    setEditing(record);
    setCopyFrom(null);
    setFormOpen(true);
  };

  const openCopy = (record: DccCheckItemVo) => {
    setEditing(null);
    setCopyFrom(record);
    setFormOpen(true);
  };

  const submit = async (values: CheckItemFormValues) => {
    const payload = toCheckItemInput(values, editing);
    setSubmitting(true);
    try {
      if (payload.add) {
        await checkItemApi.add(payload.add);
        message.success('检查项已新增；下一轮扫描会开始执行');
      } else if (payload.modify) {
        await checkItemApi.modify(payload.modify);
        message.success('检查项已更新');
      }
      setFormOpen(false);
      page.reload();
      void loadGroups();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const runNow = async (record: DccCheckItemVo) => {
    setBusyId(record.id);
    try {
      const result = await checkItemApi.run([record.id]);
      message.success(result || '已执行');
      page.reload();
      void loadStates();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const openTest = async (record: DccCheckItemVo) => {
    setTestTarget(record);
    setTestResult(null);
    setTesting(true);
    try {
      const result = await checkItemApi.test(record.id);
      setTestResult(result);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
      setTestTarget(null);
    } finally {
      setTesting(false);
    }
  };

  const openSilence = (record: DccCheckItemVo) => {
    setSilenceTarget(record);
    setSilenceUntil(dayjs().add(30, 'minute'));
  };

  const submitSilence = async () => {
    if (!silenceTarget || !silenceUntil) return;
    if (!silenceUntil.isAfter(dayjs())) {
      message.error('静默截止时间必须晚于当前时间');
      return;
    }
    setBusyId(silenceTarget.id);
    try {
      await checkItemApi.silence(silenceTarget.id, silenceUntil.valueOf());
      message.success('已设置静默；窗口内报警只落库不通知');
      setSilenceTarget(null);
      page.reload();
      void loadStates();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const cancelSilence = async (record: DccCheckItemVo) => {
    setBusyId(record.id);
    try {
      await checkItemApi.cancelSilence(record.id);
      message.success('已取消静默，报警恢复正常通知');
      page.reload();
      void loadStates();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const toggleEnabled = async (record: DccCheckItemVo, enabled: boolean) => {
    setBusyId(record.id);
    try {
      await checkItemApi.modify({ id: record.id, enabled });
      message.success(enabled ? '已启用' : '已停用；恢复语义为停止上报');
      page.reload();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setBusyId(null);
    }
  };

  const remove = async (record: DccCheckItemVo) => {
    try {
      await checkItemApi.remove(record.id);
      message.success('已删除');
      page.reload();
      void loadGroups();
      void loadStates();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  const stateOf = (id: string) => states[id];
  const groupPathOf = (record: DccCheckItemVo) =>
    record.groupId ? groupPaths.get(record.groupId)?.join(' / ') ?? '—' : '未分组';

  const confirmRemove = (record: DccCheckItemVo) => {
    void auditConfirm({
      title: `删除检查项 ${record.name}？`,
      content: '删除后停止上报，已有报警窗口到期自动销警。请输入审核口令确认。',
      okText: '删除',
      onOk: () => remove(record),
    }).catch((error) => message.error(error instanceof Error ? error.message : String(error)));
  };

  const goNotify = (recordId: string) => {
    navigate(`/notify?item=${encodeURIComponent(recordId)}`);
  };

  const notifyCell = (record: DccCheckItemVo) => {
    if (!notifySnapshot) {
      return (
        <Tooltip title={loadErrors.notify ? `通知配置加载失败：${loadErrors.notify}` : '通知配置尚未加载'}>
          <Tag>—</Tag>
        </Tooltip>
      );
    }
    const state = statusOfItem(record, notifySnapshot);
    if (state.status === 'covered') {
      return (
        <Tooltip title="点击进入通知设置">
          <Tag color="green" onClick={() => goNotify(record.id)}>{state.targets.length} 个接收人</Tag>
        </Tooltip>
      );
    }
    if (state.status === 'uncovered') {
      return (
        <Tooltip title="启用但没有任何接收人，点击配置">
          <Tag color="red" onClick={() => goNotify(record.id)}>未配置</Tag>
        </Tooltip>
      );
    }
    if (state.status === 'issue') {
      return (
        <Tooltip title={state.reasons.slice(0, 3).join('；') || '点击查看并修复'}>
          <Tag color="orange" onClick={() => goNotify(record.id)}>配置异常</Tag>
        </Tooltip>
      );
    }
    return <Tag>—</Tag>;
  };

  const editingNotifySummary = useMemo(() => {
    if (!editing || copyFrom || !notifySnapshot) return null;
    const summary = summaryOfItem(editing, notifySnapshot);
    return {
      tone: summary.tone,
      text: summary.text,
      href: `${import.meta.env.BASE_URL.replace(/\/+$/, '')}/notify?item=${encodeURIComponent(String(editing.id))}`,
    };
  }, [editing, copyFrom, notifySnapshot]);

  const moreMenu = (record: DccCheckItemVo) => ({
    items: [
      { key: 'test', label: '试跑（不落库）', icon: <PlayCircle size={14} /> },
      {
        key: 'silence',
        label: record.silenceUntilMs && Number(record.silenceUntilMs) > Date.now() ? '调整静默' : '静默',
        icon: <BellOff size={14} />,
      },
      ...(record.silenceUntilMs && Number(record.silenceUntilMs) > Date.now()
        ? [{ key: 'cancel-silence', label: '取消静默', icon: <BellRing size={14} /> }]
        : []),
      { key: 'edit', label: '编辑', icon: <Pencil size={14} />, disabled: !scanConfig },
      { key: 'notify', label: '通知设置', icon: <Bell size={14} /> },
      { key: 'copy', label: '复制新建', icon: <Copy size={14} />, disabled: !scanConfig },
      { type: 'divider' as const },
      { key: 'delete', label: '删除', icon: <Trash2 size={14} />, danger: true },
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === 'test') void openTest(record);
      else if (key === 'silence') openSilence(record);
      else if (key === 'cancel-silence') void cancelSilence(record);
      else if (key === 'edit') openEdit(record);
      else if (key === 'notify') goNotify(record.id);
      else if (key === 'copy') openCopy(record);
      else if (key === 'delete') confirmRemove(record);
    },
  });

  /** 列筛选一律走服务端检索参数：字段名用实体列 snake_case，聚合出来的状态列不声明 `filter`。 */
  const columns: SpecColumn<DccCheckItemVo>[] = [
    {
      title: '名称 / 编码 / 事件码',
      dataIndex: 'name',
      width: 195,
      filter: {
        fields: [
          { label: '名称', field: 'name', type: 'text', required: true, placeholder: '名称包含…' },
          { label: '编码', field: 'code', type: 'text', required: true, placeholder: '编码包含…' },
          { label: '事件码', field: 'event_code', type: 'text', required: true, placeholder: '事件码包含…' },
        ],
      },
      render: (_, record) => (
        <Space direction="vertical" size={0} style={{ maxWidth: 155 }}>
          <Typography.Text strong ellipsis={{ tooltip: record.name }}>{record.name}</Typography.Text>
          <Typography.Text type="secondary" className="dcc-mono" copyable={{ text: record.code }} style={{ fontSize: 12 }}>
            {record.code}
          </Typography.Text>
          <Tooltip title="报警事件码：报警中心按它逐项配置防抖与恢复粘性窗口">
            <Typography.Text
              type="secondary"
              className="dcc-mono"
              copyable={{ text: record.eventCode }}
              ellipsis={{ tooltip: record.eventCode }}
              style={{ fontSize: 11, maxWidth: 150 }}
            >
              {record.eventCode}
            </Typography.Text>
          </Tooltip>
        </Space>
      ),
    },
    {
      title: '分组路径',
      width: 110,
      filter: {
        field: 'group_id', type: 'id', emptyOp: 'null', dbValues: true,
        loadOptions: async () => flattenGroups(groupTree).map((group) => ({ value: String(group.id), label: group.name })),
      },
      render: (_, record) => <Typography.Text ellipsis={{ tooltip: groupPathOf(record) }}>{groupPathOf(record)}</Typography.Text>,
    },
    {
      title: '当前状态',
      key: 'state',
      fitWidth: true,
      render: (_, record) => {
        const state = stateOf(record.id);
        const silenceUntil = Number(record.silenceUntilMs ?? 0);
        const silenceLeft = silenceUntil > Date.now() ? silenceUntil - Date.now() : 0;
        const silenceTag = silenceLeft > 0 ? (
          <Tag color="gold">静默剩余 {formatDurationMs(silenceLeft)}</Tag>
        ) : null;
        if (!record.enabled) {
          return <Space size={4} wrap><Tag>已停用</Tag>{silenceTag}</Space>;
        }
        if (!state) {
          return <Space size={4} wrap><Tag color="default">未执行</Tag>{silenceTag}</Space>;
        }
        return (
          <Space direction="vertical" size={2} style={{ maxWidth: 125 }}>
            <Space size={6} wrap>
              <StatusTag status={state.status} />
              <Tag color={SEVERITY_COLOR[record.severity]} bordered={false}>{SEVERITY_LABEL[record.severity]}</Tag>
              {silenceTag}
            </Space>
            <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis={{ tooltip: `${datasourceNames.get(record.datasourceId) ?? '数据源已删除'} · ${formatDurationMs(record.intervalMs)} · 下次 ${formatMs(state.nextCheckMs)}` }}>
              {datasourceNames.get(record.datasourceId) ?? '数据源已删除'} · {formatDurationMs(record.intervalMs)} · 连续 {state.breachCount} 次
            </Typography.Text>
          </Space>
        );
      },
    },
    {
      title: '通知',
      key: 'notify',
      width: 112,
      render: (_, record) => notifyCell(record),
    },
    {
      title: '启用',
      dataIndex: 'enabled',
      width: 60,
      filter: { field: 'enabled', type: 'boolean', required: true },
      onHeaderCell: () => ({ style: { whiteSpace: 'nowrap' } }),
      render: (enabled: boolean, record) => (
        <Switch checked={enabled} loading={busyId === record.id} onChange={(next) => void toggleEnabled(record, next)} />
      ),
    },
    {
      title: '操作',
      width: 112,
      fixed: 'right',
      render: (_, record) => (
        <Space size={4}>
          <Tooltip title={record.enabled ? undefined : '检查项已停用；启用后才能执行'}>
            <Button
              size="small"
              disabled={!record.enabled}
              loading={busyId === record.id}
              onClick={() => void runNow(record)}
            >
              执行
            </Button>
          </Tooltip>
          <Dropdown menu={moreMenu(record)} trigger={['click']}>
            <Button
              size="small"
              icon={<MoreHorizontal size={15} />}
              aria-label="更多操作"
              title="更多操作"
            />
          </Dropdown>
        </Space>
      ),
    },
  ];

  return (
    <div className="dcc-split">
      <Card
        className="dcc-card dcc-group-panel"
        title="事件分组"
        size="small"
        extra={
          <Space size={0}>
            <Tooltip title="新增根分组">
              <Button type="text" size="small" icon={<Plus />} aria-label="新增根分组"
                onClick={() => openGroupCreate(null)} />
            </Tooltip>
            <Tooltip title="刷新分组">
              <Button type="text" size="small" icon={<RefreshCw />} aria-label="刷新分组"
                loading={groupsLoading} onClick={() => void loadGroups()} />
            </Tooltip>
          </Space>
        }
      >
        {loadErrors.groups && (
          <Alert
            type="warning"
            showIcon
            message="事件分组加载失败，当前显示的是空树"
            description={loadErrors.groups}
            action={<Button size="small" onClick={() => void loadGroups()}>重试</Button>}
            style={{ marginBottom: 8 }}
          />
        )}
        <Input
          allowClear
          prefix={<Search />}
          placeholder="过滤分组名称"
          size="small"
          value={groupKeyword}
          onChange={(event) => setGroupKeyword(event.target.value)}
          style={{ marginBottom: 6 }}
        />
        <Tree
          blockNode
          showLine
          defaultExpandAll
          draggable
          treeData={treeData}
          selectedKeys={[selectedGroup ?? '']}
          onSelect={(keys) => {
            if (!keys.length) return;
            setSelectedGroup(keys[0] === '' ? null : String(keys[0]));
          }}
          onDrop={(info) => void moveGroup(String(info.dragNode.key), String(info.node.key))}
        />
      </Card>

      <Card
        className="dcc-card dcc-fill-card"
        style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
        styles={{ body: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } }}
      >
        {page.error && <Alert type="error" showIcon message={page.error.message} style={{ marginBottom: 12 }} />}
        {Object.entries(loadErrors)
          .filter(([key]) => key !== 'groups')
          .map(([key, detail]) => (
            <Alert
              key={key}
              type="warning"
              showIcon
              message={`${LOAD_ERROR_LABEL[key] ?? key}加载失败，相关数据不可信`}
              description={detail}
              action={<Button size="small" onClick={loadAll}>重试</Button>}
              style={{ marginBottom: 12 }}
            />
          ))}
        <div className="dcc-toolbar" style={{ marginBottom: 12 }}>
          <Space wrap>
            <Typography.Text strong>{selectedLabel}</Typography.Text>
            <SearchInput
              placeholder="按编码 / 名称搜索"
              className="w-[240px]"
              ariaLabel="按编码或名称搜索检查项"
              value={keywordInput}
              onChange={setKeywordInput}
              onEnter={(value) => setKeyword((value ?? keywordInput).trim())}
              onEscape={() => { setKeywordInput(''); setKeyword(''); }}
            />
            <Select
              allowClear
              showSearch
              placeholder="全部数据源"
              style={{ width: 200 }}
              optionFilterProp="label"
              options={datasources.map((datasource) => ({
                value: datasource.id,
                label: datasource.name,
              }))}
              value={selectedDatasource}
              onChange={(value) => setSelectedDatasource(value)}
            />
            <Button icon={<RefreshCw />} onClick={loadAll}>
              刷新
            </Button>
          </Space>
          <Button
            type="primary"
            icon={<Plus />}
            disabled={!scanConfig}
            title={scanConfig ? undefined : '扫描配置加载失败，无法校验执行周期'}
            onClick={openCreate}
          >
            新增检查项
          </Button>
        </div>

        <SpecTable<DccCheckItemVo>
          importConfig={importConfig}
          pageKey="dcc-check-items"
          rowKey="id"
          loading={page.loading}
          dataSource={page.data.list}
          onReload={loadAll}
          sorts={sorts}
          onSortsChange={(next) => {
            setSorts(next);
            page.search({ ...page.filters, _orderBy: next.length > 0 ? orderByParam(next, "") : undefined });
          }}
          pagination={{
            current: page.pageNum,
            pageSize: page.pageSize,
            total: page.data.total,
            showSizeChanger: true,
            showTotal: (total) => `共 ${total} 条`,
            onChange: (pageNum, pageSize) => {
              page.setPageNum(pageNum);
              page.setPageSize(pageSize);
            },
          }}
          columns={columns}
          columnFilters={columnFilters}
          onColumnFiltersChange={(next) => {
            setColumnFilters(next);
            setColumnParams(specColumnFilterParams(columns, next));
            page.search({});
          }}
          loadColumnValues={loadColumnValues}
          locale={{ emptyText: <Empty description={selectedGroup || selectedDatasource || keyword ? '当前筛选条件下没有检查项' : '还没有检查项；先建一条只读 SQL 试试'} /> }}
        />
      </Card>

      <CheckItemFormModal
        open={formOpen}
        editing={editing}
        copyFrom={copyFrom}
        datasources={datasources}
        groupTree={groupTree}
        tickMs={Number(scanConfig?.tickMs ?? 30000) || 30000}
        submitting={submitting}
        notifySummary={editingNotifySummary}
        onCancel={() => setFormOpen(false)}
        onSubmit={(values) => void submit(values)}
      />

      <Modal
        open={!!testTarget}
        width={640}
        title={testTarget ? `试跑 · ${testTarget.name}` : '试跑'}
        footer={<Button onClick={() => setTestTarget(null)}>关闭</Button>}
        onCancel={() => setTestTarget(null)}
        destroyOnHidden
      >
        {testing && <Typography.Text>执行中…</Typography.Text>}
        {testResult && (
          <Descriptions column={2} size="small" bordered>
            <Descriptions.Item label="结果" span={2}><StatusTag status={testResult.status} /></Descriptions.Item>
            <Descriptions.Item label="SQL 结果行数">{testResult.rowCount}</Descriptions.Item>
            <Descriptions.Item label="耗时">{formatDurationMs(testResult.durationMs)}</Descriptions.Item>
            <Descriptions.Item label="实测值" span={2}><JsonView text={testResult.actualJson} /></Descriptions.Item>
            {testResult.sampleJson && <Descriptions.Item label="样本" span={2}><JsonView text={testResult.sampleJson} /></Descriptions.Item>}
            {testResult.errorMsg && <Descriptions.Item label="错误" span={2}><Typography.Text type="danger">{testResult.errorMsg}</Typography.Text></Descriptions.Item>}
          </Descriptions>
        )}
      </Modal>

      <Modal
        open={!!silenceTarget}
        title={silenceTarget ? `静默 · ${silenceTarget.name}` : '静默'}
        okText="设置静默"
        confirmLoading={busyId === silenceTarget?.id}
        onCancel={() => setSilenceTarget(null)}
        onOk={() => void submitSilence()}
        footer={[
          <Button key="cancel" onClick={() => setSilenceTarget(null)}>关闭</Button>,
          ...(silenceTarget && silenceTarget.silenceUntilMs && Number(silenceTarget.silenceUntilMs) > Date.now()
            ? [
                <Button
                  key="clear"
                  danger
                  loading={busyId === silenceTarget.id}
                  onClick={() => void cancelSilence(silenceTarget)}
                >
                  取消静默
                </Button>,
              ]
            : []),
          <Button key="ok" type="primary" loading={busyId === silenceTarget?.id} onClick={() => void submitSilence()}>
            设置静默
          </Button>,
        ]}
        destroyOnHidden
      >
        <Form form={silenceForm} layout="vertical">
          <Form.Item label="静默到" extra="到点前报警只落库不通知；恢复语义不变，窗口到期仍会自动销警。必须晚于当前时间。">
            <DatePicker
              showTime
              style={{ width: '100%' }}
              value={silenceUntil}
              disabledDate={(current) => current && current < dayjs().startOf('day')}
              disabledTime={(current) => {
                if (!current || !current.isSame(dayjs(), 'day')) return {};
                const now = dayjs();
                return {
                  disabledHours: () => Array.from({ length: now.hour() }, (_, index) => index),
                  disabledMinutes: (hour: number) =>
                    hour === now.hour() ? Array.from({ length: now.minute() }, (_, index) => index) : [],
                  disabledSeconds: (hour: number, minute: number) =>
                    hour === now.hour() && minute === now.minute()
                      ? Array.from({ length: now.second() }, (_, index) => index)
                      : [],
                };
              }}
              onChange={(value) => setSilenceUntil(value)}
            />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={groupFormOpen}
        title={editingGroup ? `编辑分组 · ${editingGroup.name}` : groupParentCode ? '新增子分组' : '新增根分组'}
        okText="保存"
        confirmLoading={groupSubmitting}
        onCancel={() => setGroupFormOpen(false)}
        onOk={() => void submitGroup()}
        destroyOnHidden
      >
        <Form form={groupForm} layout="vertical" requiredMark="optional">
          <Form.Item
            name="name"
            label="分组名称"
            rules={[{ required: true, message: '分组名称必填' }, { max: 50, message: '最多 50 字' }]}
          >
            <Input maxLength={50} placeholder="如 订单域 / 履约 / 超时检查" />
          </Form.Item>
          <Form.Item
            name="parentCode"
            label="父分组"
            extra="不选表示根分组；移动后服务端会自动重算整棵子树的路径编码。"
          >
            <TreeSelect
              allowClear
              treeDefaultExpandAll
              treeData={parentOptions}
              placeholder="根分组"
              onChange={(value) => setGroupParentCode(value ?? null)}
            />
          </Form.Item>
          <Form.Item name="remark" label="备注" rules={[{ max: 200, message: '最多 200 字' }]}>
            <Input.TextArea rows={2} maxLength={200} showCount placeholder="这个分组放哪类检查" />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
