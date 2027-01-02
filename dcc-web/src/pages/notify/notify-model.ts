/**
 * # 通知设置 · 领域口径（纯函数）
 *
 * 严格复刻 msg-svr 的投递解析，供页面与单测共用：
 *
 * 1. 渠道：目标有显式绑定行就只用显式渠道（含停用/缺失的原始 id），**没有**回退类别默认；
 *    只有没显式绑定时才回退 `msg_target_category_channel` 的全量绑定。停用渠道
 *    （enabled=false）不会进入可用集合，但必须展示出来让用户修。
 * 2. 用户目标的固有 SSE：`target_category=user` 的目标会被 msg-svr 追加启用中的 sse
 *    渠道（`message_cache.rs:646-676`），不写绑定表；role/org 不自动加。
 * 3. 目标模式：targetId 非空 → pick（优先于 targetKeys）；空且类别配了 targetKeys →
 *    label（从消息 labels 取）；空且没有 targetKeys → all（仅非人员类别可广播）。
 *    人员类别（user/role/org）空目标不是广播，会被 msg-svr 记 Skipped，因此界面禁止留空。
 * 4. 消息状态：消息未登记（missing）与消息已停用（disabled）都不会投递；只有消息
 *    正常且目标数为 0 才是「未配置」。
 * 5. match_labels 是目标唯一键的一部分：dcc 新建目标固定空串，已有条件必须原样保留。
 */

import type { DirectoryIndex, DirectoryKind } from '../../api/directory';
import { lookupDirectory } from '../../api/directory';
import type {
  MsgChannelRow,
  MsgMessageRow,
  MsgMessageTargetChannelRow,
  MsgMessageTargetRow,
  MsgTargetCategoryChannelRow,
  MsgTargetCategoryRow,
} from '../../api/msg';
import type { DccCheckItemVo } from '../../api/types';

export type NotifyStatus = 'covered' | 'uncovered' | 'issue' | 'disabled';
export type MessageState = 'ok' | 'missing' | 'disabled';
export type RecipientMode = 'pick' | 'label' | 'all';

export interface ChannelView {
  id: string;
  name: string;
  channelType: string;
  enabled: boolean;
}

export interface NotifySnapshotInput {
  messages: MsgMessageRow[];
  targets: MsgMessageTargetRow[];
  bindings: MsgMessageTargetChannelRow[];
  categories: MsgTargetCategoryRow[];
  categoryChannels: MsgTargetCategoryChannelRow[];
  channels: MsgChannelRow[];
}

export interface NotifySnapshot {
  messages: MsgMessageRow[];
  messagesByEventCode: Map<string, MsgMessageRow>;
  targetsByMessageId: Map<string, MsgMessageTargetRow[]>;
  bindingsByTargetId: Map<string, string[]>;
  categories: MsgTargetCategoryRow[];
  categoriesById: Map<string, MsgTargetCategoryRow>;
  categoryDefaults: Map<string, string[]>;
  channels: ChannelView[];
  channelsById: Map<string, ChannelView>;
  /** 启用中的 sse 渠道（user 目标的固有实时通道） */
  sseChannel: ChannelView | null;
}

export interface ConfiguredChannel {
  id: string;
  channel: ChannelView | null;
  enabled: boolean;
}

export interface EffectiveChannels {
  inherited: boolean;
  configuredIds: string[];
  configured: ConfiguredChannel[];
  /** user 目标由系统追加、未写入绑定表的 sse */
  implicitSse: ChannelView | null;
  /** 实际会走的可用渠道（含固有 sse） */
  enabledChannels: ChannelView[];
  disabledChannels: ChannelView[];
  missingIds: string[];
  issues: string[];
  /** 没有任何可用渠道：该目标不会产生投递 */
  fatal: boolean;
}

export interface ItemNotifyState {
  status: NotifyStatus;
  messageState: MessageState;
  message: MsgMessageRow | null;
  targets: MsgMessageTargetRow[];
  reasons: string[];
  fatal: boolean;
}

export interface CoverageStats {
  total: number;
  enabled: number;
  disabled: number;
  covered: number;
  uncovered: number;
  issue: number;
}

export interface RecipientKind {
  key: string;
  label: string;
  category: MsgTargetCategoryRow;
  mode: RecipientMode;
  /** 人员目录种类（user/role/org） */
  subject?: DirectoryKind;
  targetIdPlaceholder?: string;
}

export interface TargetDraft {
  kindKey: string;
  targetId: string;
  channelMode: 'inherit' | 'explicit';
  channelIds: string[];
  matchLabels: string;
}

export interface ChannelOption {
  id: string;
  name: string;
  enabled: boolean;
  missing?: boolean;
}

export interface CopyOperationAdd {
  kind: 'add';
  source: MsgMessageTargetRow;
}

export interface CopyOperationMerge {
  kind: 'merge';
  sourceTargetId: string;
  targetId: string;
  channelIds: string[];
}

export type CopyOperation = CopyOperationAdd | CopyOperationMerge;

export interface CopyPlan {
  added: number;
  existing: number;
  /** 补齐的渠道条数（不是目标条数） */
  mergeChannels: number;
  operations: CopyOperation[];
}

function str(value: unknown): string {
  return value === undefined || value === null ? '' : String(value);
}

function unique<T>(list: T[]): T[] {
  return [...new Set(list)];
}

function channelViewOf(row: MsgChannelRow): ChannelView {
  const id = str(row.id);
  return {
    id,
    name: str(row.name).trim() || str(row.channelType).trim() || `渠道 #${id}`,
    channelType: str(row.channelType).trim(),
    enabled: row.enabled !== false,
  };
}

export function buildNotifySnapshot(input: NotifySnapshotInput): NotifySnapshot {
  const channels = input.channels.map(channelViewOf);
  const channelsById = new Map(channels.map((channel) => [channel.id, channel]));
  const sseChannel = channels.find((channel) => channel.channelType === 'sse' && channel.enabled) ?? null;

  const messagesByEventCode = new Map<string, MsgMessageRow>();
  for (const message of input.messages) {
    const code = str(message.eventCode);
    if (!code || messagesByEventCode.has(code)) continue;
    messagesByEventCode.set(code, message);
  }

  const targetsByMessageId = new Map<string, MsgMessageTargetRow[]>();
  for (const target of input.targets) {
    const messageId = str(target.messageId);
    const list = targetsByMessageId.get(messageId) ?? [];
    list.push(target);
    targetsByMessageId.set(messageId, list);
  }

  const bindingsByTargetId = new Map<string, string[]>();
  for (const binding of input.bindings) {
    const targetId = str(binding.messageTargetId);
    const list = bindingsByTargetId.get(targetId) ?? [];
    const channelId = str(binding.channelId);
    if (!list.includes(channelId)) list.push(channelId);
    bindingsByTargetId.set(targetId, list);
  }

  const categoriesById = new Map(input.categories.map((category) => [str(category.id), category]));
  const categoryDefaults = new Map<string, string[]>();
  for (const link of input.categoryChannels) {
    const categoryId = str(link.targetCategoryId);
    const list = categoryDefaults.get(categoryId) ?? [];
    const channelId = str(link.channelId);
    if (!list.includes(channelId)) list.push(channelId);
    categoryDefaults.set(categoryId, list);
  }

  return {
    messages: input.messages,
    messagesByEventCode,
    targetsByMessageId,
    bindingsByTargetId,
    categories: input.categories,
    categoriesById,
    categoryDefaults,
    channels,
    channelsById,
    sseChannel,
  };
}

export function categoryDefaultsOf(snapshot: NotifySnapshot, categoryId: string): string[] {
  return snapshot.categoryDefaults.get(str(categoryId)) ?? [];
}

export function effectiveChannelsOf(target: MsgMessageTargetRow, snapshot: NotifySnapshot): EffectiveChannels {
  const category = snapshot.categoriesById.get(str(target.targetCategoryId)) ?? null;
  const explicitIds = snapshot.bindingsByTargetId.get(str(target.id)) ?? [];
  const inherited = explicitIds.length === 0;
  const categoryDefaults = category ? categoryDefaultsOf(snapshot, str(category.id)) : [];
  const configuredIds = inherited ? categoryDefaults : explicitIds;
  const configured: ConfiguredChannel[] = configuredIds.map((id) => {
    const channel = snapshot.channelsById.get(id) ?? null;
    return { id, channel, enabled: channel?.enabled === true };
  });
  const disabledChannels = configured
    .map((item) => item.channel)
    .filter((channel): channel is ChannelView => Boolean(channel) && !channel!.enabled);
  const missingIds = configured.filter((item) => !item.channel).map((item) => item.id);
  const enabledConfigured = configured
    .filter((item) => item.enabled && item.channel)
    .map((item) => item.channel as ChannelView);

  let implicitSse: ChannelView | null = null;
  if (category?.code === 'user' && snapshot.sseChannel) {
    const already = configured.some((item) => item.channel?.id === snapshot.sseChannel!.id);
    if (!already) implicitSse = snapshot.sseChannel;
  }
  const enabledChannels = implicitSse ? [...enabledConfigured, implicitSse] : enabledConfigured;

  const issues: string[] = [];
  if (!category) {
    issues.push('目标类别不存在');
  } else {
    if (inherited && categoryDefaults.length === 0) {
      issues.push(`「${category.name}」类别未配置默认渠道`);
    }
    for (const channel of disabledChannels) {
      issues.push(`渠道「${channel.name}」已停用`);
    }
    for (const id of missingIds) {
      issues.push(`渠道 #${id} 不存在`);
    }
    if (enabledChannels.length === 0) {
      issues.push('没有可用渠道，不会投递');
    }
  }
  const uniqueIssues = unique(issues);
  return {
    inherited,
    configuredIds,
    configured,
    implicitSse,
    enabledChannels,
    disabledChannels: unique(disabledChannels),
    missingIds,
    issues: uniqueIssues,
    fatal: !category || enabledChannels.length === 0,
  };
}

export function activeConfiguredChannelsOf(
  target: MsgMessageTargetRow,
  snapshot: NotifySnapshot,
): { target: MsgMessageTargetRow; effective: EffectiveChannels } {
  return { target, effective: effectiveChannelsOf(target, snapshot) };
}

export function modeOfTarget(target: MsgMessageTargetRow, category: MsgTargetCategoryRow | null | undefined): RecipientMode {
  if (str(target.targetId).trim()) return 'pick';
  if (category?.targetKeys && category.targetKeys.trim()) return 'label';
  return 'all';
}

export function targetKeyOf(categoryId: unknown, targetId: unknown, matchLabels: unknown): string {
  return [str(categoryId), str(targetId), str(matchLabels)].join('\u001f');
}

export function sameTargetKey(
  target: Pick<MsgMessageTargetRow, 'targetCategoryId' | 'targetId' | 'matchLabels'>,
  other: Pick<MsgMessageTargetRow, 'targetCategoryId' | 'targetId' | 'matchLabels'>,
): boolean {
  return targetKeyOf(target.targetCategoryId, target.targetId, target.matchLabels)
    === targetKeyOf(other.targetCategoryId, other.targetId, other.matchLabels);
}

export function messageStateOf(item: DccCheckItemVo, snapshot: NotifySnapshot): {
  state: MessageState;
  message: MsgMessageRow | null;
} {
  const message = snapshot.messagesByEventCode.get(str(item.eventCode)) ?? null;
  if (!message) return { state: 'missing', message: null };
  return { state: message.enabled === false ? 'disabled' : 'ok', message };
}

export function statusOfItem(item: DccCheckItemVo, snapshot: NotifySnapshot): ItemNotifyState {
  const { state: messageState, message } = messageStateOf(item, snapshot);
  const targets = message ? (snapshot.targetsByMessageId.get(str(message.id)) ?? []) : [];

  if (!item.enabled) {
    return { status: 'disabled', messageState, message, targets, reasons: [], fatal: false };
  }
  if (messageState === 'missing') {
    return {
      status: 'issue',
      messageState,
      message,
      targets: [],
      reasons: ['消息中心尚未登记这条消息'],
      fatal: true,
    };
  }
  if (messageState === 'disabled') {
    return {
      status: 'issue',
      messageState,
      message,
      targets,
      reasons: ['消息中心已停用这条消息，投递会找不到消息模板'],
      fatal: true,
    };
  }
  if (targets.length === 0) {
    return { status: 'uncovered', messageState, message, targets, reasons: [], fatal: false };
  }

  const reasons: string[] = [];
  let fatal = false;
  for (const target of targets) {
    const effective = effectiveChannelsOf(target, snapshot);
    if (effective.fatal) fatal = true;
    for (const issue of effective.issues) reasons.push(issue);
  }
  const uniqueReasons = unique(reasons);
  return {
    status: uniqueReasons.length > 0 ? 'issue' : 'covered',
    messageState,
    message,
    targets,
    reasons: uniqueReasons,
    fatal,
  };
}

export function coverageOf(items: DccCheckItemVo[], snapshot: NotifySnapshot): CoverageStats {
  const stats: CoverageStats = {
    total: items.length,
    enabled: 0,
    disabled: 0,
    covered: 0,
    uncovered: 0,
    issue: 0,
  };
  for (const item of items) {
    if (!item.enabled) {
      stats.disabled += 1;
      continue;
    }
    stats.enabled += 1;
    const status = statusOfItem(item, snapshot).status;
    if (status === 'covered') stats.covered += 1;
    else if (status === 'uncovered') stats.uncovered += 1;
    else if (status === 'issue') stats.issue += 1;
  }
  return stats;
}

export interface ItemSummary {
  text: string;
  tone: 'default' | 'danger' | 'warn' | 'muted';
}

export function summaryOfItem(item: DccCheckItemVo, snapshot: NotifySnapshot): ItemSummary {
  const state = statusOfItem(item, snapshot);
  if (state.status === 'disabled') return { text: '已停用，不触发报警', tone: 'muted' };
  if (state.messageState === 'missing') return { text: '消息中心未登记这条消息', tone: 'warn' };
  if (state.messageState === 'disabled') return { text: '消息已停用，不会通知任何人', tone: 'warn' };
  if (state.status === 'uncovered') return { text: '报警不会通知任何人', tone: 'danger' };
  if (state.status === 'issue') {
    const reason = state.fatal
      ? '没有可用渠道'
      : (state.reasons[0] ?? '接收人配置异常');
    const suffix = state.reasons.length > 1 ? ` 等 ${state.reasons.length} 项` : '';
    return { text: `${state.targets.length} 个接收人 · ${reason}${suffix}`, tone: 'danger' };
  }
  const channelNames: string[] = [];
  for (const target of state.targets) {
    for (const channel of effectiveChannelsOf(target, snapshot).enabledChannels) {
      if (!channelNames.includes(channel.name)) channelNames.push(channel.name);
    }
  }
  return {
    text: `${state.targets.length} 个接收人 · ${channelNames.join('、') || '无可用渠道'}`,
    tone: 'default',
  };
}

/* ------------------------------------------------------------------ 展示口径 */

export function subjectKindOf(category: MsgTargetCategoryRow | null | undefined): DirectoryKind | undefined {
  if (!category) return undefined;
  const code = str(category.code);
  if (code === 'user' || code === 'role' || code === 'org') return code;
  return undefined;
}

export interface TargetDescription {
  categoryName: string;
  categorySub?: string;
  primary: string;
  secondary?: string;
  subject?: DirectoryKind;
  mode: RecipientMode;
}

export function describeTarget(
  target: MsgMessageTargetRow,
  category: MsgTargetCategoryRow | null | undefined,
  directory?: DirectoryIndex | null,
): TargetDescription {
  const mode = modeOfTarget(target, category);
  const targetId = str(target.targetId).trim();
  if (!category) {
    return {
      categoryName: `类别 #${str(target.targetCategoryId)}`,
      primary: targetId || '—',
      mode,
    };
  }
  const subject = subjectKindOf(category);
  if (subject) {
    const entry = lookupDirectory(directory, subject, targetId);
    return {
      categoryName: category.name,
      primary: entry?.label ?? (targetId ? `${category.name} #${targetId}` : '未指定对象'),
      secondary: targetId ? `ID ${targetId}` : undefined,
      subject,
      mode,
    };
  }
  if (mode === 'label') {
    return {
      categoryName: category.name,
      categorySub: '按事件标签',
      primary: '按事件标签',
      secondary: category.targetKeys?.trim() || undefined,
      mode,
    };
  }
  if (mode === 'all') {
    return {
      categoryName: category.name,
      primary: `全部${category.name}`,
      secondary: '类别广播',
      mode,
    };
  }
  if (str(category.code).startsWith('locator')) {
    return {
      categoryName: category.name,
      categorySub: '指定卡号',
      primary: targetId || '—',
      secondary: '卡号',
      mode,
    };
  }
  return {
    categoryName: category.name,
    primary: targetId || '—',
    secondary: '目标标识',
    mode,
  };
}

/** 把 match_labels 原始串转成可读文本；非法 JSON 原样返回 */
export function describeMatchLabels(raw: string | null | undefined): string {
  const text = str(raw).trim();
  if (!text) return '';
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return text;
    return Object.entries(parsed as Record<string, unknown>)
      .map(([key, value]) => `${key}=${value === null || value === undefined ? '' : String(value)}`)
      .join('，');
  } catch {
    return text;
  }
}

/* ------------------------------------------------------------------ 对象类型与校验 */

export function kindKeyOf(categoryId: unknown, mode: RecipientMode): string {
  return `${str(categoryId)}:${mode}`;
}

function kindOf(
  category: MsgTargetCategoryRow,
  mode: RecipientMode,
  label: string,
  extra: { subject?: DirectoryKind; targetIdPlaceholder?: string } = {},
): RecipientKind {
  return {
    key: kindKeyOf(category.id, mode),
    label,
    category,
    mode,
    subject: extra.subject,
    targetIdPlaceholder: extra.targetIdPlaceholder,
  };
}

/**
 * 把 msg 目标类别翻译成业务可选类型：
 * - 角色 / 用户 / 组织：目录选择，必须指定具体对象（空目标不是广播）；
 * - 大屏：全部在线大屏（类别广播）；
 * - 定位卡-卡号：按事件标签 / 指定卡号；
 * - 其他类别按 targetKeys / allowBroadcast 兜底。
 */
export function recipientKinds(categories: MsgTargetCategoryRow[]): RecipientKind[] {
  const byCode = new Map(categories.map((category) => [str(category.code), category]));
  const used = new Set<string>();
  const kinds: RecipientKind[] = [];

  const personOrder: Array<{ code: DirectoryKind; label: string; placeholder: string }> = [
    { code: 'role', label: '角色 · 通知角色下的全部成员', placeholder: '请选择角色' },
    { code: 'user', label: '用户 · 通知单个用户', placeholder: '请选择用户' },
    { code: 'org', label: '组织 · 通知组织及下级成员', placeholder: '请选择组织' },
  ];
  for (const def of personOrder) {
    const category = byCode.get(def.code);
    if (!category) continue;
    used.add(str(category.id));
    kinds.push(kindOf(category, 'pick', def.label, { subject: def.code, targetIdPlaceholder: def.placeholder }));
  }

  const screen = byCode.get('screen');
  if (screen) {
    used.add(str(screen.id));
    kinds.push(kindOf(screen, 'all', `大屏 · 全部在线大屏`));
  }

  for (const category of categories) {
    if (used.has(str(category.id))) continue;
    used.add(str(category.id));
    const code = str(category.code);
    const targetKeys = str(category.targetKeys).trim();
    const isLocator = code.startsWith('locator');
    if (targetKeys) {
      kinds.push(kindOf(category, 'label', isLocator ? `${category.name} · 按事件标签取卡号` : `${category.name} · 按事件标签`));
      kinds.push(kindOf(
        category,
        'pick',
        isLocator ? `${category.name} · 指定具体卡号` : `${category.name} · 指定目标`,
        { targetIdPlaceholder: isLocator ? '如 C00123' : `输入${category.name}目标标识` },
      ));
    } else if (category.allowBroadcast) {
      kinds.push(kindOf(category, 'all', `${category.name} · 全部`));
    } else {
      kinds.push(kindOf(category, 'pick', `${category.name} · 指定目标`, {
        targetIdPlaceholder: `输入${category.name}目标标识`,
      }));
    }
  }
  return kinds;
}

export function kindOfTarget(
  target: MsgMessageTargetRow,
  category: MsgTargetCategoryRow | null | undefined,
  kinds: RecipientKind[],
): RecipientKind | undefined {
  if (!category) return undefined;
  const mode = modeOfTarget(target, category);
  const exact = kinds.find((kind) => str(kind.category.id) === str(category.id) && kind.mode === mode);
  if (exact) return exact;
  return kinds.find((kind) => str(kind.category.id) === str(category.id));
}

export function defaultKindKey(kinds: RecipientKind[]): string {
  return kinds[0]?.key ?? '';
}

export function validateTargetDraft(
  draft: TargetDraft,
  context: {
    kinds: RecipientKind[];
    existingTargets: MsgMessageTargetRow[];
    editingTargetId?: string | null;
    snapshot: NotifySnapshot;
  },
): string | null {
  const kind = context.kinds.find((item) => item.key === draft.kindKey);
  if (!kind) return '请选择通知对象类型';
  const targetId = kind.mode === 'pick' ? draft.targetId.trim() : '';
  if (kind.mode === 'pick' && !targetId) {
    if (kind.subject) return `请选择要通知的${kind.category.name}`;
    if (str(kind.category.code).startsWith('locator')) return '请填写定位卡号';
    return `请填写${kind.category.name}的目标标识`;
  }
  if (targetId.length > 100) return '目标标识最长 100 个字符';
  const matchLabels = str(draft.matchLabels);
  const duplicate = context.existingTargets.find((target) => {
    if (context.editingTargetId && str(target.id) === str(context.editingTargetId)) return false;
    return str(target.targetCategoryId) === str(kind.category.id)
      && str(target.targetId).trim() === targetId
      && str(target.matchLabels).trim() === matchLabels.trim();
  });
  if (duplicate) {
    return str(duplicate.matchLabels).trim()
      ? '已存在带条件的目标，请直接编辑原行或到消息中心调整条件。'
      : '这条检查项已经配置了这个接收人，直接编辑原行即可。';
  }
  if (draft.channelMode === 'inherit') {
    if (categoryDefaultsOf(context.snapshot, str(kind.category.id)).length === 0) {
      return '该类别没有默认渠道，请改为「指定渠道」。';
    }
  } else if (draft.channelIds.length === 0) {
    return '「指定渠道」至少选择 1 个渠道。';
  }
  return null;
}

export function channelOptionsFor(
  categoryId: string,
  snapshot: NotifySnapshot,
  currentIds: string[] = [],
): ChannelOption[] {
  const defaults = categoryDefaultsOf(snapshot, categoryId);
  const relevant = unique([...defaults, ...currentIds]);
  let ids = relevant;
  const hasUsable = relevant.some((id) => snapshot.channelsById.get(id)?.enabled);
  if (!ids.length || !hasUsable) {
    // 类别没有默认渠道或默认全部停用时，放开到全部启用渠道，避免无渠道可选
    const enabledAll = snapshot.channels.filter((channel) => channel.enabled).map((channel) => channel.id);
    ids = unique([...ids, ...enabledAll]);
  }
  return ids.map((id) => {
    const channel = snapshot.channelsById.get(id);
    if (!channel) return { id, name: `渠道 #${id}`, enabled: false, missing: true };
    return { id: channel.id, name: channel.name, enabled: channel.enabled };
  });
}

/* ------------------------------------------------------------------ 批量套用 */

export function planCopy(
  sourceTargets: MsgMessageTargetRow[],
  destTargets: MsgMessageTargetRow[],
  bindingsByTargetId: Map<string, string[]>,
  addMissingChannels: boolean,
): CopyPlan {
  const operations: CopyOperation[] = [];
  let added = 0;
  let existing = 0;
  let mergeChannels = 0;

  for (const source of sourceTargets) {
    const hit = destTargets.find((target) => sameTargetKey(target, source));
    if (!hit) {
      operations.push({ kind: 'add', source });
      added += 1;
      continue;
    }
    existing += 1;
    if (!addMissingChannels) continue;
    const sourceChannels = bindingsByTargetId.get(str(source.id)) ?? [];
    const destChannels = bindingsByTargetId.get(str(hit.id)) ?? [];
    // 只对两边都显式绑定的目标补渠道：继承默认的目标改成显式会冻结跟随关系
    if (sourceChannels.length === 0 || destChannels.length === 0) continue;
    const extra = sourceChannels.filter((id) => !destChannels.includes(id));
    if (extra.length === 0) continue;
    mergeChannels += extra.length;
    operations.push({
      kind: 'merge',
      sourceTargetId: str(source.id),
      targetId: str(hit.id),
      channelIds: [...destChannels, ...extra],
    });
  }

  return { added, existing, mergeChannels, operations };
}

export function channelsTextOf(effective: EffectiveChannels): string {
  return effective.configured
    .map((item) => `${item.channel?.name ?? `渠道 #${item.id}`}${item.enabled ? '' : '（停用）'}`)
    .join('、');
}

export function targetChannelIdsOf(
  target: MsgMessageTargetRow,
  bindingsByTargetId: Map<string, string[]>,
): string[] {
  return bindingsByTargetId.get(str(target.id)) ?? [];
}
