/**
 * # 通知设置（按检查项维护报警接收目标）
 *
 * 主从结构：顶部覆盖统计（可点筛选）+ 左侧检查项列表（搜索 / 状态筛选 / 接收人摘要）
 * + 右侧选中项详情（上下文提示 + 接收人表 + 添加/复制入口）。
 *
 * 口径全部来自 `notify-model.ts`（与 msg-svr 投递解析一致）：显式渠道优先且不回退
 * 类别默认、user 目标固有 sse、消息未登记/已停用、match_labels 保留、停用项不纳入
 * 未配置统计。
 *
 * 通知目标不落 dcc 库，直接读写 msg-svr；人员目录只读 adm，拉不到时降级为按 ID 填写。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Bell,
  BellOff,
  CheckCircle2,
  Copy,
  ExternalLink,
  ListChecks,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import {
  Badge,
  Button,
  EmptyState,
  ErrorBlock,
  Hint,
  IconButton,
  LoadingBlock,
  PageHeader,
  Panel,
  PanelHeader,
  PanelState,
  SearchInput,
  Select,
  StatCard,
  StatCardRow,
  type Tone,
} from '@/components/ui/primitives';
import { useConfirm, useToast } from '@/components/ui/overlay';
import { cn } from '@/lib/utils';
import {
  EMPTY_DIRECTORY_STATE,
  indexOfDirectory,
  loadAllDirectory,
  lookupDirectory,
  type DirectoryState,
} from '../../api/directory';
import { msgApi, type MsgMessageTargetRow } from '../../api/msg';
import { checkItemApi } from '../../api/check-item';
import { checkGroupApi } from '../../api/check-group';
import type { DccCheckGroupTreeVo, DccCheckItemVo } from '../../api/types';
import { SEVERITY_LABEL, formatDurationMs } from '../../dic';
import { NotifyCopyDrawer } from './NotifyCopyDrawer';
import { NotifyTargetDrawer } from './NotifyTargetDrawer';
import {
  buildNotifySnapshot,
  coverageOf,
  describeMatchLabels,
  describeTarget,
  effectiveChannelsOf,
  summaryOfItem,
  statusOfItem,
  type CoverageStats,
  type ItemNotifyState,
  type NotifySnapshot,
  type NotifyStatus,
} from './notify-model';

type NotifyFilter = 'all' | 'covered' | 'uncovered' | 'issue' | 'disabled';

/** 分组筛选项：空串是全部，'__ungrouped__' 是没有 groupId 的项，其余是分组树节点的 treeCode。 */
const UNGROUPED_GROUP = '__ungrouped__';

interface GroupOption {
  value: string;
  label: string;
}

function groupOptionsOf(list: DccCheckGroupTreeVo[], depth = 0): GroupOption[] {
  return list.flatMap((node) => [
    { value: node.treeCode, label: `${'　'.repeat(depth)}${node.name}` },
    ...groupOptionsOf(node.children, depth + 1),
  ]);
}

/** 选中父组时覆盖整棵子树：递归收集命中节点及其子孙的 id，不依赖 treeCode 前缀。 */
function groupIdSetOf(list: DccCheckGroupTreeVo[], treeCode: string): Set<string> {
  const ids = new Set<string>();
  const walk = (nodes: DccCheckGroupTreeVo[], matched: boolean) => {
    for (const node of nodes) {
      const hit = matched || node.treeCode === treeCode;
      if (hit) ids.add(String(node.id));
      walk(node.children, hit);
    }
  };
  walk(list, false);
  return ids;
}

const FILTERS: Array<{ key: NotifyFilter; label: string }> = [
  { key: 'all', label: '全部' },
  { key: 'uncovered', label: '未配置' },
  { key: 'issue', label: '异常' },
  { key: 'covered', label: '已配置' },
  { key: 'disabled', label: '停用' },
];

const STATUS_LABEL: Record<NotifyStatus, string> = {
  covered: '已配置',
  uncovered: '未配置',
  issue: '配置异常',
  disabled: '已停用',
};

const STATUS_TONE: Record<NotifyStatus, Tone> = {
  covered: 'success',
  uncovered: 'danger',
  issue: 'warn',
  disabled: 'neutral',
};

const SUMMARY_TONE_CLASS = {
  default: 'text-ink-soft',
  danger: 'text-danger',
  warn: 'text-warn',
  muted: 'text-muted',
} as const;

const SEVERITY_TONE: Record<DccCheckItemVo['severity'], Tone> = {
  0: 'neutral',
  1: 'info',
  2: 'warn',
  3: 'danger',
};

const MSG_WEB_BASE = String(import.meta.env.VITE_MSG_WEB_BASE ?? '').trim().replace(/\/+$/, '');

function messageCenterUrl(messageId?: string | null): string | null {
  if (!MSG_WEB_BASE || !messageId) return null;
  return `${MSG_WEB_BASE}/message/${encodeURIComponent(String(messageId))}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function groupPathMapOf(list: DccCheckGroupTreeVo[], prefix: string[] = []): Map<string, string> {
  const map = new Map<string, string>();
  for (const node of list) {
    const path = [...prefix, node.name];
    map.set(String(node.id), path.join(' / '));
    for (const [id, value] of groupPathMapOf(node.children, path)) map.set(id, value);
  }
  return map;
}

function categoryToneOf(code: string | undefined): Tone {
  switch (code) {
    case 'role':
      return 'success';
    case 'user':
      return 'info';
    case 'org':
      return 'warn';
    case 'screen':
      return 'violet';
    case 'locator-card-no':
      return 'info';
    default:
      return 'neutral';
  }
}

function isNotifyFilter(value: string | null): value is NotifyFilter {
  return value === 'all' || value === 'covered' || value === 'uncovered' || value === 'issue' || value === 'disabled';
}

export function NotifyTargets() {
  const toast = useToast();
  const confirm = useConfirm();
  const [searchParams, setSearchParams] = useSearchParams();

  const [items, setItems] = useState<DccCheckItemVo[]>([]);
  const [snapshot, setSnapshot] = useState<NotifySnapshot | null>(null);
  const [itemsError, setItemsError] = useState<string | null>(null);
  const [msgError, setMsgError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const [directory, setDirectory] = useState<DirectoryState>(EMPTY_DIRECTORY_STATE);
  const [directoryLoading, setDirectoryLoading] = useState(true);
  const [groupPaths, setGroupPaths] = useState<Map<string, string>>(() => new Map());
  const [groupTree, setGroupTree] = useState<DccCheckGroupTreeVo[]>([]);
  const [groupFilter, setGroupFilter] = useState(() => searchParams.get('group') ?? '');

  const [filter, setFilter] = useState<NotifyFilter>(() => {
    const value = searchParams.get('filter');
    return isNotifyFilter(value) ? value : 'all';
  });
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState(() => searchParams.get('item') ?? '');
  const [busyTargetId, setBusyTargetId] = useState<string | null>(null);

  const [targetDrawer, setTargetDrawer] = useState<{ editing: MsgMessageTargetRow | null } | null>(null);
  const [copyOpen, setCopyOpen] = useState(false);
  const requestRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const loadAll = useCallback(async (mode: 'initial' | 'refresh' = 'refresh'): Promise<void> => {
    const token = ++requestRef.current;
    if (mode === 'initial') setLoading(true);
    else setRefreshing(true);
    try {
      const results = await Promise.allSettled([
        checkItemApi.list(),
        msgApi.messages(),
        msgApi.targets(),
        msgApi.bindings(),
        msgApi.categories(),
        msgApi.categoryChannels(),
        msgApi.channels(),
      ]);
      if (token !== requestRef.current || !mountedRef.current) return;
      const [itemsResult, messagesResult, targetsResult, bindingsResult, categoriesResult, catChannelsResult, channelsResult] = results;

      if (itemsResult.status === 'fulfilled') {
        setItems(itemsResult.value);
        setItemsError(null);
      } else {
        setItemsError(errorText(itemsResult.reason));
      }

      if (
        messagesResult.status === 'fulfilled'
        && targetsResult.status === 'fulfilled'
        && bindingsResult.status === 'fulfilled'
        && categoriesResult.status === 'fulfilled'
        && catChannelsResult.status === 'fulfilled'
        && channelsResult.status === 'fulfilled'
      ) {
        setSnapshot(buildNotifySnapshot({
          messages: messagesResult.value,
          targets: targetsResult.value,
          bindings: bindingsResult.value,
          categories: categoriesResult.value,
          categoryChannels: catChannelsResult.value,
          channels: channelsResult.value,
        }));
        setMsgError(null);
      } else {
        const rejected = [messagesResult, targetsResult, bindingsResult, categoriesResult, catChannelsResult, channelsResult]
          .find((result): result is PromiseRejectedResult => result.status === 'rejected');
        setMsgError(rejected ? errorText(rejected.reason) : '消息中心配置读取失败');
      }
    } finally {
      if (token === requestRef.current && mountedRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  const loadDirectoryData = useCallback(async (): Promise<void> => {
    setDirectoryLoading(true);
    try {
      const state = await loadAllDirectory();
      if (mountedRef.current) setDirectory(state);
    } finally {
      if (mountedRef.current) setDirectoryLoading(false);
    }
  }, []);

  const loadGroupPaths = useCallback(async (): Promise<void> => {
    try {
      const tree = await checkGroupApi.tree();
      if (mountedRef.current) {
        setGroupTree(tree);
        setGroupPaths(groupPathMapOf(tree));
      }
    } catch {
      // 分组名与分组下拉只是筛选辅助：失败时退回「分组 #id」，不干扰通知配置
      if (mountedRef.current) {
        setGroupTree([]);
        setGroupPaths(new Map());
      }
    }
  }, []);

  useEffect(() => {
    void loadAll('initial');
    void loadDirectoryData();
    void loadGroupPaths();
  }, [loadAll, loadDirectoryData, loadGroupPaths]);

  // 列表拿到后确保有选中项（深链指定的项优先；非法则回退第一项）
  useEffect(() => {
    if (items.length === 0) return;
    setSelectedId((prev) => (items.some((item) => String(item.id) === prev) ? prev : String(items[0].id)));
  }, [items]);

  // 地址栏深链变化（浏览器前进后退 / 手动改 url）时同步选中项
  useEffect(() => {
    const id = searchParams.get('item');
    if (!id) return;
    if (!items.some((item) => String(item.id) === id)) return;
    setSelectedId((prev) => (prev === id ? prev : id));
  }, [searchParams, items]);

  // 分组筛选同样进深链，前进后退时同步；非法分组值退回全部
  useEffect(() => {
    const next = searchParams.get('group') ?? '';
    setGroupFilter((prev) => (prev === next ? prev : next));
  }, [searchParams]);

  const directoryIndex = useMemo(() => indexOfDirectory(directory), [directory]);
  const stateById = useMemo(() => {
    const map = new Map<string, ItemNotifyState>();
    if (!snapshot) return map;
    for (const item of items) map.set(String(item.id), statusOfItem(item, snapshot));
    return map;
  }, [items, snapshot]);
  const coverage: CoverageStats | null = useMemo(
    () => (snapshot ? coverageOf(items, snapshot) : null),
    [items, snapshot],
  );

  const groupOptions = useMemo(
    () => groupOptionsOf(groupTree),
    [groupTree],
  );

  const selectedGroupIds = useMemo(
    () => (groupFilter && groupFilter !== UNGROUPED_GROUP ? groupIdSetOf(groupTree, groupFilter) : null),
    [groupTree, groupFilter],
  );

  const visibleItems = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    return items.filter((item) => {
      const st = stateById.get(String(item.id));
      if (filter !== 'all' && st?.status !== filter) return false;
      if (groupFilter === UNGROUPED_GROUP) {
        if (item.groupId) return false;
      } else if (selectedGroupIds && !selectedGroupIds.has(String(item.groupId ?? ''))) {
        return false;
      }
      if (!keyword) return true;
      // 分组改为下拉点选，关键字只匹配检查项自身字段，不再拿 groupId 数字凑数
      const text = `${item.name}\n${item.code}\n${item.eventCode}`.toLowerCase();
      return text.includes(keyword);
    });
  }, [items, stateById, filter, search, groupFilter, selectedGroupIds]);

  const selectedItem = useMemo(
    () => items.find((item) => String(item.id) === selectedId) ?? null,
    [items, selectedId],
  );
  const selectedState = selectedItem ? stateById.get(String(selectedItem.id)) ?? null : null;

  const selectItem = (id: string) => {
    setSelectedId(id);
    const next = new URLSearchParams(searchParams);
    next.set('item', id);
    setSearchParams(next, { replace: true });
  };

  const changeFilter = (next: NotifyFilter) => {
    setFilter(next);
    const params = new URLSearchParams(searchParams);
    if (next === 'all') params.delete('filter');
    else params.set('filter', next);
    setSearchParams(params, { replace: true });
  };

  const changeGroupFilter = (next: string) => {
    setGroupFilter(next);
    const params = new URLSearchParams(searchParams);
    if (!next) params.delete('group');
    else params.set('group', next);
    setSearchParams(params, { replace: true });
  };

  const removeTarget = async (item: DccCheckItemVo, target: MsgMessageTargetRow) => {
    if (!snapshot) return;
    const category = snapshot.categoriesById.get(String(target.targetCategoryId));
    const desc = describeTarget(target, category, directoryIndex);
    const label = `${desc.categoryName} · ${desc.primary}`;
    await confirm({
      title: '确认删除这个接收人？',
      description: `将从「${item.name}」删除 ${label}。删除后立即生效，这项检查项的报警将不再通知该对象。`,
      tone: 'danger',
      confirmText: '删除',
      audit: true,
      onConfirm: async () => {
        setBusyTargetId(String(target.id));
        try {
          await msgApi.removeTarget(target.id);
          await loadAll('refresh');
          if (mountedRef.current) toast.success('接收人已删除', `${label} · ${item.name}`);
        } catch (cause) {
          if (mountedRef.current) toast.error('删除失败', errorText(cause));
          throw cause;
        } finally {
          if (mountedRef.current) setBusyTargetId(null);
        }
      },
    });
  };

  const filterCount = (key: NotifyFilter): number | null => {
    if (!coverage) return key === 'all' ? items.length : null;
    if (key === 'all') return coverage.total;
    if (key === 'covered') return coverage.covered;
    if (key === 'uncovered') return coverage.uncovered;
    if (key === 'issue') return coverage.issue;
    return coverage.disabled;
  };

  const showBanner = Boolean(snapshot && coverage && (coverage.uncovered > 0 || coverage.issue > 0));

  const renderDetail = () => {
    if (!selectedItem) {
      return (
        <Panel className="min-w-0">
          <EmptyState
            icon={<Bell size={16} />}
            title="请选择左侧的检查项"
            description="选中后可以查看并配置它的报警接收人。"
          />
        </Panel>
      );
    }
    if (!snapshot) {
      return (
        <Panel className="min-w-0">
          {msgError ? (
            <ErrorBlock
              title="消息中心配置读取失败"
              error={msgError}
              onRetry={() => void loadAll('refresh')}
            />
          ) : (
            <LoadingBlock label="正在读取消息中心配置…" />
          )}
        </Panel>
      );
    }
    if (!selectedState) return null;

    const item = selectedItem;
    const state = selectedState;
    const messageOk = state.messageState === 'ok';
    const messageLink = messageCenterUrl(state.message?.id);
    const groupLabel = item.groupId ? (groupPaths.get(String(item.groupId)) ?? `分组 #${item.groupId}`) : '未分组';
    const silenceLeftMs = Number(item.silenceUntilMs ?? 0) - Date.now();
    const silenceActive = silenceLeftMs > 0;
    const canCopy = messageOk && state.targets.length > 0 && items.length > 1;

    return (
      <Panel className="min-w-0">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-line px-4 py-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <h2 className="text-[16px] font-semibold leading-tight text-ink">{item.name}</h2>
              <Badge tone={SEVERITY_TONE[item.severity]}>{SEVERITY_LABEL[item.severity]}</Badge>
              <Badge tone={item.enabled ? 'success' : 'neutral'}>{item.enabled ? '启用' : '已停用'}</Badge>
              {silenceActive ? <Badge tone="warn">静默剩余 {formatDurationMs(silenceLeftMs)}</Badge> : null}
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-muted">
              <span>{groupLabel}</span>
              <span className="font-mono">编码 {item.code}</span>
              <span className="font-mono">事件码 {item.eventCode}</span>
            </div>
          </div>
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
            {messageLink ? (
              <a
                href={messageLink}
                target="_blank"
                rel="noreferrer"
                className="inline-flex h-8 items-center gap-1 rounded-md px-2 text-[12px] font-medium text-accent hover:bg-accent-soft"
              >
                在消息中心查看
                <ExternalLink size={12} />
              </a>
            ) : null}
            <span title={!canCopy ? (state.targets.length === 0 ? '当前检查项还没有接收人，没有可复制的配置' : '当前无法复制') : undefined}>
              <Button
                variant="secondary"
                size="sm"
                icon={<Copy size={13} />}
                disabled={!canCopy}
                onClick={() => setCopyOpen(true)}
              >
                复制到其他检查项
              </Button>
            </span>
            <span title={!messageOk ? '消息中心未登记或已停用这条消息，请先处理消息状态' : undefined}>
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={13} />}
                disabled={!messageOk}
                onClick={() => setTargetDrawer({ editing: null })}
              >
                添加接收人
              </Button>
            </span>
          </div>
        </div>

        <div className="flex flex-col gap-3 px-4 py-3.5">
          {!item.enabled ? (
            <Hint tone="neutral">检查项已停用，不会触发报警；接收人配置会保留，重新启用后生效。</Hint>
          ) : null}
          {item.enabled && silenceActive ? (
            <Hint tone="warn">
              静默中（剩余 {formatDurationMs(silenceLeftMs)}）：静默期内报警只落库不通知，到期后按以下接收人通知。
            </Hint>
          ) : null}

          {state.messageState === 'missing' ? (
            <Hint tone="warn">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-medium">消息中心还没有事件 {item.eventCode} 的消息记录</div>
                  <div className="mt-0.5 leading-5">
                    报警中心启动时会按事件策略登记这条消息（名称取检查项名称）。没有它，这项报警发不出去，也暂时无法配置接收人。
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="secondary"
                  icon={<RefreshCw size={12} />}
                  loading={refreshing}
                  onClick={() => void loadAll('refresh')}
                >
                  刷新状态
                </Button>
              </div>
            </Hint>
          ) : null}

          {state.messageState === 'disabled' ? (
            <Hint tone="warn">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-medium">消息中心里这条消息被停用了，投递会找不到消息模板</div>
                  <div className="mt-0.5 leading-5">请到消息中心启用这条消息；已有接收人保留并只读，启用后恢复通知。</div>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {messageLink ? (
                    <a
                      href={messageLink}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex h-7 items-center gap-1 rounded-md border border-line bg-surface px-2 text-[12px] font-medium text-accent hover:bg-accent-soft"
                    >
                      去消息中心启用
                      <ExternalLink size={12} />
                    </a>
                  ) : null}
                  <Button
                    size="xs"
                    variant="secondary"
                    icon={<RefreshCw size={12} />}
                    loading={refreshing}
                    onClick={() => void loadAll('refresh')}
                  >
                    刷新状态
                  </Button>
                </div>
              </div>
            </Hint>
          ) : null}

          {state.messageState === 'ok' ? (
            <Hint tone="neutral">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span>异常与执行失败共用这条消息；报警模板、合并窗口与级别路由由报警中心维护。</span>
                {messageLink ? (
                  <a
                    href={messageLink}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-accent hover:underline"
                  >
                    在消息中心查看
                    <ExternalLink size={12} />
                  </a>
                ) : null}
              </div>
            </Hint>
          ) : null}

          {state.messageState !== 'missing' ? (
            <div className="flex flex-col gap-2">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="text-[13px] font-semibold text-ink">
                  接收人 <span className="font-normal text-muted">（{state.targets.length}）</span>
                </h3>
                <span className="text-[11px] text-muted">改动立即生效</span>
              </div>

              {state.targets.length === 0 ? (
                messageOk ? (
                  !item.enabled ? (
                    <PanelState
                      compact
                      icon={<Bell size={16} />}
                      title="已停用，暂未配置接收人"
                      description="重新启用前可以先补上接收人，启用后立即生效。"
                      action={
                        <Button variant="primary" size="sm" icon={<Plus size={13} />} onClick={() => setTargetDrawer({ editing: null })}>
                          添加接收人
                        </Button>
                      }
                    />
                  ) : (
                    <div className="flex flex-col items-center rounded-lg border border-danger/25 bg-danger-soft/40 px-4 py-7 text-center">
                      <div className="mb-2 grid size-9 place-items-center rounded-full bg-danger-soft text-danger">
                        <BellOff size={17} />
                      </div>
                      <div className="text-[13px] font-medium text-ink">这条检查项还没有接收人</div>
                      <p className="mt-1 max-w-[420px] text-[12px] leading-5 text-muted">
                        启用状态下，一旦检查异常或执行失败，<b className="text-danger">不会通知任何人</b>。
                      </p>
                      <div className="mt-3">
                        <Button variant="primary" size="sm" icon={<Plus size={13} />} onClick={() => setTargetDrawer({ editing: null })}>
                          添加接收人
                        </Button>
                      </div>
                    </div>
                  )
                ) : (
                  <p className="rounded-lg border border-line bg-sunken/50 px-3 py-4 text-center text-[12px] text-muted">
                    消息未启用，暂无接收人。
                  </p>
                )
              ) : (
                <div className="overflow-x-auto rounded-lg border border-line">
                  <table className="w-full border-separate border-spacing-0 text-left text-[12.5px]">
                    <thead>
                      <tr className="border-b border-line bg-sunken/70 text-[11.5px] text-muted">
                        <th className="px-3 py-2 font-medium">接收对象</th>
                        <th className="px-3 py-2 font-medium">通知方式</th>
                        <th className="w-[76px] px-3 py-2 text-right font-medium">操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {state.targets.map((target) => {
                        const category = snapshot.categoriesById.get(String(target.targetCategoryId)) ?? null;
                        const desc = describeTarget(target, category, directoryIndex);
                        const effective = effectiveChannelsOf(target, snapshot);
                        const subjectEntry = desc.subject
                          ? lookupDirectory(directoryIndex, desc.subject, target.targetId)
                          : undefined;
                        const categoryLabel = desc.categorySub
                          ? `${desc.categoryName} · ${desc.categorySub}`
                          : desc.categoryName;
                        const conditionText = describeMatchLabels(target.matchLabels);
                        const actionDisabled = state.messageState !== 'ok' || busyTargetId === String(target.id);
                        return (
                          <tr key={target.id} className="border-b border-line/60 last:border-b-0 hover:bg-sunken/35">
                            <td className="px-3 py-2.5 align-top">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <Badge tone={categoryToneOf(category?.code)}>{categoryLabel}</Badge>
                                <span className="font-medium text-ink">{desc.primary}</span>
                                {desc.secondary ? <span className="text-[11px] text-muted">{desc.secondary}</span> : null}
                                {subjectEntry?.enabled === false ? <Badge tone="warn">目录中已停用</Badge> : null}
                              </div>
                              {conditionText ? (
                                <div className="mt-1 text-[11px] leading-4 text-muted" title={target.matchLabels}>
                                  条件：{conditionText}
                                </div>
                              ) : null}
                            </td>
                            <td className="px-3 py-2.5 align-top">
                              <div className="flex flex-wrap items-center gap-1">
                                {effective.inherited ? <Badge tone="accent">默认</Badge> : null}
                                {effective.configured.map((entry) => (
                                  entry.channel ? (
                                    <Badge key={entry.id} tone={entry.enabled ? 'neutral' : 'danger'}>
                                      {entry.channel.name}
                                      {entry.enabled ? '' : '（已停用）'}
                                    </Badge>
                                  ) : (
                                    <Badge key={entry.id} tone="danger">渠道 #{entry.id}（不存在）</Badge>
                                  )
                                ))}
                                {effective.implicitSse ? (
                                  <Badge tone="info">{effective.implicitSse.name}（固有）</Badge>
                                ) : null}
                                {effective.inherited && effective.configured.length === 0 ? (
                                  <span className="text-[11.5px] text-danger">类别未配置默认渠道</span>
                                ) : null}
                              </div>
                              <div
                                className={cn(
                                  'mt-1 text-[11px] leading-4',
                                  effective.issues.length > 0 ? 'text-danger' : 'text-muted',
                                )}
                                title={effective.issues.length > 0 ? effective.issues.join('；') : undefined}
                              >
                                {effective.issues.length > 0
                                  ? effective.issues.slice(0, 2).join('；')
                                    + (effective.issues.length > 2 ? ` 等 ${effective.issues.length} 项` : '')
                                  : effective.inherited
                                    ? `跟随「${category?.name ?? '类别'}」类别默认渠道`
                                    : '仅指定渠道'}
                                {effective.issues.length === 0 && category?.code === 'user'
                                  ? ' · 用户另含站内 Web 提醒（系统固有）'
                                  : ''}
                              </div>
                            </td>
                            <td className="px-3 py-2.5 text-right align-top">
                              <div className="inline-flex items-center gap-0.5">
                                <IconButton
                                  label={`编辑接收人：${desc.primary}`}
                                  disabled={actionDisabled}
                                  onClick={() => setTargetDrawer({ editing: target })}
                                >
                                  <Pencil size={14} />
                                </IconButton>
                                <IconButton
                                  label={`删除接收人：${desc.primary}`}
                                  tone="danger"
                                  disabled={actionDisabled}
                                  onClick={() => void removeTarget(item, target)}
                                >
                                  <Trash2 size={14} />
                                </IconButton>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : null}
        </div>
      </Panel>
    );
  };

  return (
    <div className="flex flex-col gap-1">
      <PageHeader
        title="通知设置"
        subtitle="每条检查项对应一条报警消息；在这里为它配置「报警时通知谁」。改动立即生效，和消息中心读写同一份数据。"
        actions={
          <Button
            variant="secondary"
            size="md"
            icon={<RefreshCw size={14} />}
            loading={loading || refreshing}
            onClick={() => void loadAll('refresh')}
          >
            刷新
          </Button>
        }
      />

      <StatCardRow storageKey="dcc-notify-coverage" title="通知覆盖">
        <StatCard
          label="检查项"
          value={coverage ? coverage.total : '—'}
          suffix="个"
          icon={<ListChecks />}
          footer={coverage ? `启用 ${coverage.enabled} · 停用 ${coverage.disabled}` : '正在读取覆盖情况'}
          active={filter === 'all'}
          onPress={() => changeFilter('all')}
        />
        <StatCard
          label="已配置"
          value={coverage ? coverage.covered : '—'}
          suffix="个"
          icon={<CheckCircle2 />}
          accent="success"
          footer="启用且接收方式可用"
          active={filter === 'covered'}
          onPress={() => changeFilter('covered')}
        />
        <StatCard
          label="未配置"
          value={coverage ? coverage.uncovered : '—'}
          suffix="个"
          icon={<BellOff />}
          accent="danger"
          footer="启用但没有任何接收人"
          active={filter === 'uncovered'}
          onPress={() => changeFilter('uncovered')}
        />
        <StatCard
          label="配置异常"
          value={coverage ? coverage.issue : '—'}
          suffix="个"
          icon={<AlertTriangle />}
          accent="warn"
          footer="消息未登记/停用或渠道不可用"
          active={filter === 'issue'}
          onPress={() => changeFilter('issue')}
        />
      </StatCardRow>

      {showBanner && coverage ? (
        <Hint tone={coverage.uncovered > 0 ? 'danger' : 'warn'} className="mb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-start gap-2">
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
              <span>
                {coverage.uncovered > 0 ? (
                  <>
                    有 <b>{coverage.uncovered}</b> 个启用的检查项还没有接收人，报警不会通知任何人
                  </>
                ) : null}
                {coverage.uncovered > 0 && coverage.issue > 0 ? '；另有 ' : ''}
                {coverage.issue > 0 ? (
                  <>
                    <b>{coverage.issue}</b> 个检查项配置异常
                  </>
                ) : null}
                。
              </span>
            </div>
            <div className="flex items-center gap-3 text-[12px]">
              {coverage.uncovered > 0 ? (
                <button type="button" className="font-medium text-accent hover:underline" onClick={() => changeFilter('uncovered')}>
                  查看未配置
                </button>
              ) : null}
              {coverage.issue > 0 ? (
                <button type="button" className="font-medium text-accent hover:underline" onClick={() => changeFilter('issue')}>
                  查看异常
                </button>
              ) : null}
            </div>
          </div>
        </Hint>
      ) : null}

      {msgError && snapshot ? (
        <Hint tone="danger" className="mb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>消息中心配置刷新失败，当前展示的是上次读取结果：{msgError}</span>
            <Button size="xs" variant="secondary" onClick={() => void loadAll('refresh')}>
              重试
            </Button>
          </div>
        </Hint>
      ) : null}

      {/* 始终左右分栏：左窄右宽，左列随容器收缩但不小于 240px；详情自身 min-w-0 + 表格横向滚动 */}
      <div className="grid items-start gap-4 grid-cols-[minmax(240px,300px)_minmax(0,1fr)]">
        <Panel className="min-w-0 overflow-hidden">
          <PanelHeader
            title="检查项"
            subtitle={
              loading && items.length === 0
                ? '正在加载…'
                : `${visibleItems.length} 项${filter !== 'all' || groupFilter ? '（已筛选）' : ''}`
            }
          />
          <div className="border-b border-line px-3 py-2.5">
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="搜索检查项名称 / 编码 / 事件编码"
              ariaLabel="搜索检查项"
              className="w-full"
            />
            <div className="mt-2">
              <Select
                value={groupFilter}
                onChange={(event) => changeGroupFilter(event.target.value)}
                aria-label="按分组筛选"
                className="w-full"
              >
                <option value="">全部分组</option>
                <option value={UNGROUPED_GROUP}>未分组</option>
                {groupOptions.map((option) => (
                  <option key={option.value} value={option.value}>{option.label}</option>
                ))}
              </Select>
            </div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {FILTERS.map((entry) => {
                const count = filterCount(entry.key);
                const active = filter === entry.key;
                return (
                  <button
                    key={entry.key}
                    type="button"
                    aria-pressed={active}
                    onClick={() => changeFilter(entry.key)}
                    className={cn(
                      'inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11.5px] transition-colors',
                      active
                        ? 'border-accent/40 bg-accent-soft font-medium text-accent-strong'
                        : 'border-line bg-surface text-ink-soft hover:bg-sunken',
                    )}
                  >
                    {entry.label}
                    {count !== null ? <span className="text-[10.5px] opacity-70">{count}</span> : null}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="max-h-[620px] overflow-y-auto p-1.5">
            {itemsError && items.length === 0 ? (
              <ErrorBlock title="检查项读取失败" error={itemsError} onRetry={() => void loadAll('initial')} />
            ) : loading && items.length === 0 ? (
              <LoadingBlock label="正在加载检查项…" />
            ) : items.length === 0 ? (
              <EmptyState title="还没有检查项" description="先在检查项页创建规则，再回来配置通知接收人。" />
            ) : visibleItems.length === 0 ? (
              <div className="px-3 py-8 text-center text-[12px] leading-5 text-muted">
                没有符合条件的检查项
                <br />
                换个关键字或筛选条件试试
              </div>
            ) : (
              visibleItems.map((item) => {
                const st = stateById.get(String(item.id));
                const selected = selectedId === String(item.id);
                const summary = snapshot
                  ? summaryOfItem(item, snapshot)
                  : { text: msgError ? '消息配置读取失败' : '消息配置未加载', tone: 'muted' as const };
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => selectItem(String(item.id))}
                    className={cn(
                      'mb-1 block w-full rounded-lg border px-2.5 py-2 text-left transition-colors',
                      selected
                        ? 'border-accent/40 bg-accent-soft/60'
                        : 'border-transparent hover:bg-sunken',
                    )}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <div className="break-words text-[12.5px] font-medium leading-5 text-ink">{item.name}</div>
                        <div className="mt-0.5 truncate text-[11px] text-muted">
                          {item.groupId ? (groupPaths.get(String(item.groupId)) ?? `分组 #${item.groupId}`) : '未分组'} · {item.code}
                        </div>
                      </div>
                      {st ? (
                        <Badge tone={STATUS_TONE[st.status]}>{STATUS_LABEL[st.status]}</Badge>
                      ) : (
                        <Badge tone="neutral">{loading ? '加载中' : '待加载'}</Badge>
                      )}
                    </div>
                    <div className={cn('mt-1.5 text-[11.5px] leading-4', SUMMARY_TONE_CLASS[summary.tone])}>
                      {summary.text}
                    </div>
                  </button>
                );
              })
            )}
          </div>
        </Panel>

        {renderDetail()}
      </div>

      {targetDrawer && selectedItem && snapshot && selectedState && selectedState.message && selectedState.messageState === 'ok' ? (
        <NotifyTargetDrawer
          open
          item={selectedItem}
          snapshot={snapshot}
          directory={directory}
          directoryLoading={directoryLoading}
          messageId={selectedState.message.id}
          existingTargets={selectedState.targets}
          editingTarget={targetDrawer.editing}
          onClose={() => setTargetDrawer(null)}
          onSaved={() => loadAll('refresh')}
        />
      ) : null}

      {copyOpen && selectedItem && snapshot && selectedState ? (
        <NotifyCopyDrawer
          open
          source={selectedItem}
          sourceTargets={selectedState.targets}
          items={items}
          snapshot={snapshot}
          directoryIndex={directoryIndex}
          onClose={() => setCopyOpen(false)}
          onApplied={() => loadAll('refresh')}
        />
      ) : null}
    </div>
  );
}
