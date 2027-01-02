/**
 * 添加 / 编辑接收人抽屉。
 *
 * 三段式：通知给谁 → 通知方式 → 生效预览。对象类型来自 msg 目标类别，人员类别
 * 用 adm 目录按名称选；渠道默认/指定显式化；保存前给出自然语言预览与内联校验。
 * `matchLabels` 不在 dcc 编辑，编辑已有带条件目标时原样带回。
 */

import { useEffect, useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import { DirectoryPicker } from '@/components/picker/DirectoryPicker';
import {
  Badge,
  Button,
  Checkbox,
  Field,
  Hint,
  Input,
  Select,
} from '@/components/ui/primitives';
import { Drawer, useToast } from '@/components/ui/overlay';
import { cn } from '@/lib/utils';
import {
  categoryDefaultsOf,
  channelOptionsFor,
  kindOfTarget,
  recipientKinds,
  validateTargetDraft,
  type NotifySnapshot,
} from './notify-model';
import type { DccCheckItemVo, Id } from '../../api/types';
import type { MsgMessageTargetInput, MsgMessageTargetRow } from '../../api/msg';
import { msgApi } from '../../api/msg';
import {
  entriesOfKind,
  indexOfDirectory,
  lookupDirectory,
  type DirectoryState,
} from '../../api/directory';

export interface NotifyTargetDrawerProps {
  open: boolean;
  item: DccCheckItemVo;
  snapshot: NotifySnapshot;
  directory: DirectoryState;
  directoryLoading: boolean;
  messageId: Id;
  existingTargets: MsgMessageTargetRow[];
  editingTarget: MsgMessageTargetRow | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}

export function NotifyTargetDrawer({
  open,
  item,
  snapshot,
  directory,
  directoryLoading,
  messageId,
  existingTargets,
  editingTarget,
  onClose,
  onSaved,
}: NotifyTargetDrawerProps) {
  const toast = useToast();
  const kinds = useMemo(() => recipientKinds(snapshot.categories), [snapshot.categories]);
  const directoryIndex = useMemo(() => indexOfDirectory(directory), [directory]);

  const [kindKey, setKindKey] = useState('');
  const [targetId, setTargetId] = useState('');
  const [channelMode, setChannelMode] = useState<'inherit' | 'explicit'>('inherit');
  const [channelIds, setChannelIds] = useState<string[]>([]);
  const [attempted, setAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  const editing = Boolean(editingTarget);

  useEffect(() => {
    if (!open) return;
    setAttempted(false);
    setSubmitError(null);
    setSaving(false);
    if (editingTarget) {
      const category = snapshot.categoriesById.get(String(editingTarget.targetCategoryId));
      const matched = kindOfTarget(editingTarget, category, kinds);
      setKindKey(matched?.key ?? '');
      setTargetId(editingTarget.targetId ?? '');
      const bound = snapshot.bindingsByTargetId.get(String(editingTarget.id)) ?? [];
      if (bound.length > 0) {
        setChannelMode('explicit');
        setChannelIds(bound);
      } else {
        setChannelMode('inherit');
        setChannelIds(categoryDefaultsOf(snapshot, String(editingTarget.targetCategoryId)));
      }
      return;
    }
    const first = kinds[0];
    const defaults = first ? categoryDefaultsOf(snapshot, String(first.category.id)) : [];
    setKindKey(first?.key ?? '');
    setTargetId('');
    setChannelMode(defaults.length > 0 ? 'inherit' : 'explicit');
    setChannelIds(defaults.filter((id) => snapshot.channelsById.get(id)?.enabled !== false));
    // 只在打开 / 切换编辑对象时重置草稿；快照刷新不打断输入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editingTarget]);

  const kind = useMemo(() => kinds.find((item) => item.key === kindKey) ?? null, [kinds, kindKey]);
  const defaults = kind ? categoryDefaultsOf(snapshot, String(kind.category.id)) : [];
  const defaultNames = defaults.map((id) => snapshot.channelsById.get(id)?.name ?? `渠道 #${id}`);

  const previewDraft = {
    kindKey,
    targetId,
    channelMode,
    channelIds,
    matchLabels: editingTarget?.matchLabels ?? '',
  };

  const liveError = kind
    ? validateTargetDraft(previewDraft, {
        kinds,
        existingTargets,
        editingTargetId: editingTarget?.id ?? null,
        snapshot,
      })
    : '请选择通知对象类型';
  const shownError = attempted ? (submitError ?? liveError) : submitError;

  const directoryKind = kind?.subject;
  const directoryEntries = directoryKind ? entriesOfKind(directory, directoryKind) : [];
  const directoryError = directoryKind ? directory.errors[directoryKind] : undefined;
  const manualDirectoryInput = Boolean(directoryKind)
    && (Boolean(directoryError) || (!directoryLoading && directoryEntries.length === 0));
  const selectedEntry = directoryKind ? lookupDirectory(directoryIndex, directoryKind, targetId) : undefined;
  const selectedMissing = Boolean(directoryKind)
    && !directoryError
    && !directoryLoading
    && Boolean(targetId)
    && directoryEntries.length > 0
    && !selectedEntry;

  const channelOptions = kind ? channelOptionsFor(String(kind.category.id), snapshot, channelIds) : [];
  const selectedChannelsAllDisabled = channelMode === 'explicit'
    && channelIds.length > 0
    && !channelIds.some((id) => snapshot.channelsById.get(id)?.enabled === true);

  const changeKind = (nextKey: string) => {
    setKindKey(nextKey);
    setTargetId('');
    setSubmitError(null);
    const next = kinds.find((item) => item.key === nextKey);
    const nextDefaults = next ? categoryDefaultsOf(snapshot, String(next.category.id)) : [];
    setChannelMode(nextDefaults.length > 0 ? 'inherit' : 'explicit');
    setChannelIds(nextDefaults.filter((id) => snapshot.channelsById.get(id)?.enabled !== false));
  };

  const changeChannelMode = (mode: 'inherit' | 'explicit') => {
    setChannelMode(mode);
    setSubmitError(null);
    if (mode === 'explicit' && channelIds.length === 0) {
      setChannelIds(defaults.filter((id) => snapshot.channelsById.get(id)?.enabled !== false));
    }
  };

  const toggleChannel = (channelId: string, checked: boolean) => {
    setSubmitError(null);
    setChannelIds((prev) => (checked ? [...new Set([...prev, channelId])] : prev.filter((id) => id !== channelId)));
  };

  const previewWho = (() => {
    if (!kind) return '未选择对象';
    if (kind.subject) {
      const entry = lookupDirectory(directoryIndex, kind.subject, targetId);
      const name = entry?.label || (targetId.trim() ? `#${targetId.trim()}` : '未选择');
      return `${kind.category.name}「${name}」`;
    }
    if (kind.mode === 'label') return `报警事件标签里的${kind.category.name}目标`;
    if (kind.mode === 'all') return `全部${kind.category.name}`;
    if (kind.mode === 'pick') return `${kind.category.name}「${targetId.trim() || '未填写'}」`;
    return kind.category.name;
  })();

  const previewChannels = channelMode === 'inherit'
    ? (defaultNames.length > 0 ? defaultNames.join('、') : '未配置默认渠道')
    : (channelIds.length > 0
        ? channelIds.map((id) => snapshot.channelsById.get(id)?.name ?? `渠道 #${id}`).join('、')
        : '未选择渠道');

  const submit = async () => {
    if (!kind) return;
    setAttempted(true);
    setSubmitError(null);
    const error = validateTargetDraft(previewDraft, {
      kinds,
      existingTargets,
      editingTargetId: editingTarget?.id ?? null,
      snapshot,
    });
    if (error) return;
    setSaving(true);
    try {
      const payload: MsgMessageTargetInput = {
        messageId,
        targetCategoryId: kind.category.id,
        targetId: kind.mode === 'pick' ? targetId.trim() : '',
        matchLabels: editingTarget?.matchLabels ?? '',
        channelIds: channelMode === 'inherit' ? [] : channelIds,
      };
      if (editingTarget) {
        await msgApi.modifyTarget({ ...payload, id: editingTarget.id });
      } else {
        await msgApi.addTarget(payload);
      }
      toast.success(editingTarget ? '接收人已更新' : '已添加接收人', item.name);
      await onSaved();
      onClose();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      setSubmitError(detail);
      toast.error('保存失败', detail);
    } finally {
      setSaving(false);
    }
  };

  const radioClass = (active: boolean, disabled = false) =>
    cn(
      'flex w-full items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left transition-colors',
      active ? 'border-accent/60 bg-accent-soft/60' : 'border-line bg-surface',
      disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:border-accent/40 hover:bg-sunken/60',
    );

  return (
    <Drawer
      open={open}
      onClose={() => {
        if (!saving) onClose();
      }}
      title={editing ? '编辑接收人' : '添加接收人'}
      description={`${item.name} · 改动立即生效`}
      width="w-full max-w-[560px]"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={saving}>
            取消
          </Button>
          <Button variant="primary" loading={saving} onClick={() => void submit()}>
            {editing ? '保存修改' : '保存接收人'}
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {/* 1. 通知给谁 */}
        <section className="flex flex-col gap-3">
          <div className="text-[12.5px] font-semibold text-ink-soft">1. 通知给谁</div>
          <Field label="对象类型" required>
            <Select value={kindKey} onChange={(event) => changeKind(event.target.value)}>
              {kinds.map((option) => (
                <option key={option.key} value={option.key}>
                  {option.label}
                </option>
              ))}
            </Select>
          </Field>

          {kind?.mode === 'pick' && !kind.subject ? (
            <Field
              label={kind.category.code.startsWith('locator') ? '定位卡号' : '目标标识'}
              required
              hint={kind.category.code.startsWith('locator') ? '只通知这一张定位卡，卡号需与设备侧登记一致。' : undefined}
            >
              <Input
                value={targetId}
                maxLength={100}
                placeholder={kind.targetIdPlaceholder ?? `输入${kind.category.name}目标标识`}
                onChange={(event) => {
                  setTargetId(event.target.value);
                  setSubmitError(null);
                }}
              />
            </Field>
          ) : null}

          {kind?.subject && directoryKind ? (
            manualDirectoryInput ? (
              <Field
                label={`${kind.category.name} ID`}
                required
                hint={
                  directoryError
                    ? `目录读取失败：${directoryError}。可按 ID 填写。`
                    : '目录里没有可选对象，可按 ID 填写。'
                }
              >
                <Input
                  value={targetId}
                  maxLength={64}
                  placeholder={`请输入${kind.category.name} ID`}
                  onChange={(event) => {
                    setTargetId(event.target.value.trim());
                    setSubmitError(null);
                  }}
                />
              </Field>
            ) : (
              <Field
                label={`选择${kind.category.name}`}
                required
                hint={
                  directoryKind === 'role'
                    ? '角色名只在分组内唯一，可按分组筛选或搜索名称。'
                    : directoryKind === 'org'
                      ? '组织目标包含其下级组织成员。'
                      : '显示昵称或登录名；可通过姓名、工号、ID 搜索。'
                }
                error={selectedMissing ? `当前值 #${targetId} 不在目录中（可能已停用或超出可见范围），可重新选择。` : undefined}
              >
                <DirectoryPicker
                  value={targetId}
                  onChange={(next) => {
                    setTargetId(next);
                    setSubmitError(null);
                  }}
                  entries={directoryEntries}
                  kind={directoryKind}
                  roleGroups={directory.roleGroups}
                  loading={directoryLoading}
                  placeholder={`请选择${kind.category.name}`}
                  title={`选择${kind.category.name}`}
                  emptyText={`目录里还没有${kind.category.name}`}
                />
              </Field>
            )
          ) : null}

          {kind?.mode === 'label' ? (
            <Hint tone="info">
              目标标识从报警事件标签读取：
              <span className="mx-1 font-mono text-[12px]">{kind.category.targetKeys?.trim() || '未配置 targetKeys'}</span>
              按顺序取第一个有值的键；一个都没带时这条目标不会投递。无需填写具体对象。
            </Hint>
          ) : null}

          {kind?.mode === 'all' ? (
            <Hint tone="info">
              发给全部{kind.category.name}，包括后续新增或动态接入的目标。
            </Hint>
          ) : null}

          {editingTarget && (editingTarget.matchLabels ?? '').trim() ? (
            <Hint tone="warn">
              这个接收人在消息中心带有生效条件，dcc 保存时原样保留，不在本页编辑条件：
              <span className="ml-1 font-mono text-[11.5px]">{editingTarget.matchLabels}</span>
            </Hint>
          ) : null}
        </section>

        <div className="h-px bg-line" />

        {/* 2. 通知方式 */}
        <section className="flex flex-col gap-2.5">
          <div className="text-[12.5px] font-semibold text-ink-soft">2. 通知方式</div>
          <button
            type="button"
            role="radio"
            aria-checked={channelMode === 'inherit'}
            disabled={defaults.length === 0}
            onClick={() => changeChannelMode('inherit')}
            className={radioClass(channelMode === 'inherit', defaults.length === 0)}
          >
            <span
              className={cn(
                'mt-0.5 grid size-3.5 shrink-0 place-items-center rounded-full border',
                channelMode === 'inherit' ? 'border-accent' : 'border-line-strong',
              )}
            >
              {channelMode === 'inherit' ? <span className="size-1.5 rounded-full bg-accent" /> : null}
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex flex-wrap items-center gap-1.5 text-[12.5px] font-medium text-ink">
                跟随「{kind?.category.name ?? '类别'}」类别默认渠道
                {defaults.length > 0 ? <Badge tone="accent">推荐</Badge> : null}
              </span>
              <span className="mt-0.5 block text-[11.5px] leading-5 text-muted">
                {defaults.length > 0
                  ? `${defaultNames.join('、')} · 由消息中心统一维护，调整后自动跟随`
                  : '该类别还没有默认渠道；请改选「指定渠道」。'}
              </span>
            </span>
          </button>

          <button
            type="button"
            role="radio"
            aria-checked={channelMode === 'explicit'}
            onClick={() => changeChannelMode('explicit')}
            className={radioClass(channelMode === 'explicit')}
          >
            <span
              className={cn(
                'mt-0.5 grid size-3.5 shrink-0 place-items-center rounded-full border',
                channelMode === 'explicit' ? 'border-accent' : 'border-line-strong',
              )}
            >
              {channelMode === 'explicit' ? <span className="size-1.5 rounded-full bg-accent" /> : null}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block text-[12.5px] font-medium text-ink">指定渠道</span>
              <span className="mt-0.5 block text-[11.5px] leading-5 text-muted">
                只通过下面勾选的渠道通知；之后类别默认渠道变化不影响这条接收人。
              </span>
            </span>
          </button>

          {channelMode === 'explicit' ? (
            <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-sunken/50 px-3 py-2.5">
              <div className="flex flex-wrap gap-2">
                {channelOptions.map((option) => {
                  const checked = channelIds.includes(option.id);
                  const disabled = !option.enabled && !checked;
                  return (
                    <div
                      key={option.id}
                      className={cn(
                        'inline-flex items-center gap-1.5 rounded-md border px-2 py-1 text-[12px] transition-colors',
                        checked ? 'border-accent/50 bg-accent-soft text-accent-strong' : 'border-line bg-surface',
                        disabled && 'cursor-not-allowed opacity-55',
                      )}
                      title={option.enabled ? undefined : '渠道已停用，保存后这条绑定不可用'}
                    >
                      <Checkbox
                        checked={checked}
                        disabled={disabled}
                        onChange={(next) => toggleChannel(option.id, next)}
                        label={
                          <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                            <span className={checked ? 'text-accent-strong' : 'text-ink-soft'}>{option.name}</span>
                            {option.enabled ? null : <Badge tone="danger">已停用</Badge>}
                          </span>
                        }
                      />
                    </div>
                  );
                })}
              </div>
              <p className="text-[11.5px] leading-5 text-muted">
                至少选择 1 个渠道。停用渠道不会投递；勾选它只会把问题保留在配置里。
              </p>
              {selectedChannelsAllDisabled ? (
                <p className="text-[11.5px] leading-5 text-danger">当前勾选的渠道均已停用，投递仍会失败。</p>
              ) : null}
              {directoryKind === 'user' || kind?.category.code === 'user' ? (
                <p className="text-[11.5px] leading-5 text-muted">用户目标另含站内 Web 提醒（系统固有）。</p>
              ) : null}
            </div>
          ) : null}
        </section>

        <div className="h-px bg-line" />

        {/* 3. 生效预览 */}
        <section className="flex flex-col gap-2">
          <div className="text-[12.5px] font-semibold text-ink-soft">3. 生效预览</div>
          <div className="rounded-lg border border-success/25 bg-success-soft px-3 py-2.5 text-[12px] leading-6 text-ink">
            <div className="mb-0.5 text-[11px] font-medium text-success">保存后实际效果</div>
            <span>
              当「{item.name}」发生报警时，通过 <b>{previewChannels}</b> 通知 <b>{previewWho}</b>。
            </span>
            {kind?.category.code === 'user' ? (
              <div className="mt-1 text-[11px] text-muted">用户目标始终会落到站内消息；启用中的 Web 客户端渠道还会实时提醒。</div>
            ) : null}
          </div>
          {shownError ? (
            <p role="alert" className="text-[12px] leading-5 text-danger">
              {shownError}
            </p>
          ) : null}
        </section>

        <div className="flex items-center gap-1.5 text-[11.5px] text-muted">
          <Check size={12} className="text-success" />
          保存后立即生效，和消息中心读写同一份数据
        </div>
      </div>
    </Drawer>
  );
}

