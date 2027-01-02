/**
 * 复制接收人到其他检查项（批量套用抽屉）。
 *
 * 默认不勾选；提供「仅勾选未配置」；先展示影响预览（新增 / 已存在保持 / 补齐渠道数），
 * 套用只补不改：不删除、不覆盖已有接收人；带条件的源目标按同一条件原样复制。
 * 套用后在抽屉内逐项回执。
 */

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Copy } from 'lucide-react';
import { Badge, Button, Checkbox, Hint } from '@/components/ui/primitives';
import { Drawer, useToast } from '@/components/ui/overlay';
import { cn } from '@/lib/utils';
import { msgApi, type MsgMessageTargetRow } from '../../api/msg';
import type { DccCheckItemVo } from '../../api/types';
import type { DirectoryIndex } from '../../api/directory';
import {
  describeTarget,
  messageStateOf,
  planCopy,
  statusOfItem,
  summaryOfItem,
  type NotifySnapshot,
} from './notify-model';

export interface NotifyCopyDrawerProps {
  open: boolean;
  source: DccCheckItemVo;
  sourceTargets: MsgMessageTargetRow[];
  items: DccCheckItemVo[];
  snapshot: NotifySnapshot;
  directoryIndex: DirectoryIndex;
  onClose: () => void;
  onApplied: () => Promise<void>;
}

interface CopyResultRow {
  id: string;
  name: string;
  added: number;
  merged: number;
  error: string;
}

const STATUS_LABEL = {
  covered: '已配置',
  uncovered: '未配置',
  issue: '配置异常',
  disabled: '已停用',
} as const;

const STATUS_TONE = {
  covered: 'success',
  uncovered: 'danger',
  issue: 'warn',
  disabled: 'neutral',
} as const;

export function NotifyCopyDrawer({
  open,
  source,
  sourceTargets,
  items,
  snapshot,
  directoryIndex,
  onClose,
  onApplied,
}: NotifyCopyDrawerProps) {
  const toast = useToast();
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [addChannels, setAddChannels] = useState(false);
  const [applying, setApplying] = useState(false);
  const [results, setResults] = useState<CopyResultRow[] | null>(null);

  useEffect(() => {
    if (!open) return;
    setSelected(new Set());
    setAddChannels(false);
    setApplying(false);
    setResults(null);
  }, [open]);

  const candidates = useMemo(
    () => items.filter((item) => String(item.id) !== String(source.id)),
    [items, source.id],
  );

  const candidateInfo = useMemo(() => {
    const map = new Map<string, {
      selectable: boolean;
      disabledReason: string;
      status: ReturnType<typeof statusOfItem>['status'];
      summary: string;
    }>();
    for (const item of candidates) {
      const messageState = messageStateOf(item, snapshot).state;
      const status = statusOfItem(item, snapshot).status;
      map.set(String(item.id), {
        selectable: messageState === 'ok',
        disabledReason: messageState === 'missing'
          ? '消息中心未登记，无法套用'
          : messageState === 'disabled'
            ? '消息已停用，无法套用'
            : '',
        status,
        summary: summaryOfItem(item, snapshot).text,
      });
    }
    return map;
  }, [candidates, snapshot]);

  const selectableIds = useMemo(
    () => candidates.filter((item) => candidateInfo.get(String(item.id))?.selectable).map((item) => String(item.id)),
    [candidates, candidateInfo],
  );
  const uncoveredIds = useMemo(
    () => candidates
      .filter((item) => {
        const info = candidateInfo.get(String(item.id));
        return info?.selectable && info.status === 'uncovered';
      })
      .map((item) => String(item.id)),
    [candidates, candidateInfo],
  );

  const selectedValid = useMemo(
    () => candidates.filter((item) => selected.has(String(item.id)) && candidateInfo.get(String(item.id))?.selectable),
    [candidates, selected, candidateInfo],
  );

  const preview = useMemo(() => {
    let added = 0;
    let existing = 0;
    let mergeChannels = 0;
    for (const dest of selectedValid) {
      const message = messageStateOf(dest, snapshot).message;
      if (!message) continue;
      const plan = planCopy(
        sourceTargets,
        snapshot.targetsByMessageId.get(String(message.id)) ?? [],
        snapshot.bindingsByTargetId,
        addChannels,
      );
      added += plan.added;
      existing += plan.existing;
      mergeChannels += plan.mergeChannels;
    }
    return { added, existing, mergeChannels, count: selectedValid.length };
  }, [selectedValid, sourceTargets, snapshot, addChannels]);

  const toggle = (id: string, checked: boolean) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const selectOnlyUncovered = () => setSelected(new Set(uncoveredIds));
  const selectAll = () => setSelected(new Set(selectableIds));
  const clear = () => setSelected(new Set());

  const sourceSummary = useMemo(
    () => sourceTargets.map((target) => {
      const category = snapshot.categoriesById.get(String(target.targetCategoryId));
      const desc = describeTarget(target, category, directoryIndex);
      const mode = desc.categorySub ? `${desc.categoryName}·${desc.categorySub}` : desc.categoryName;
      return `${mode} ${desc.primary}`;
    }),
    [sourceTargets, snapshot, directoryIndex],
  );

  const apply = async () => {
    if (selectedValid.length === 0 || applying) return;
    setApplying(true);
    const rows: CopyResultRow[] = [];
    try {
      for (const dest of selectedValid) {
        const message = messageStateOf(dest, snapshot).message;
        if (!message) continue;
        const destTargets = snapshot.targetsByMessageId.get(String(message.id)) ?? [];
        const plan = planCopy(sourceTargets, destTargets, snapshot.bindingsByTargetId, addChannels);
        let added = 0;
        let merged = 0;
        try {
          for (const operation of plan.operations) {
            if (operation.kind === 'add') {
              const src = operation.source;
              await msgApi.addTarget({
                messageId: message.id,
                targetCategoryId: src.targetCategoryId,
                targetId: src.targetId ?? '',
                matchLabels: src.matchLabels ?? '',
                channelIds: snapshot.bindingsByTargetId.get(String(src.id)) ?? [],
              });
              added += 1;
            } else {
              const hit = destTargets.find((target) => String(target.id) === operation.targetId);
              if (!hit) continue;
              await msgApi.modifyTarget({
                id: hit.id,
                messageId: message.id,
                targetCategoryId: hit.targetCategoryId,
                targetId: hit.targetId ?? '',
                matchLabels: hit.matchLabels ?? '',
                channelIds: operation.channelIds,
              });
              merged += Math.max(0, operation.channelIds.length - (snapshot.bindingsByTargetId.get(String(hit.id))?.length ?? 0));
            }
          }
          rows.push({ id: String(dest.id), name: dest.name, added, merged, error: '' });
        } catch (cause) {
          const detail = cause instanceof Error ? cause.message : String(cause);
          rows.push({ id: String(dest.id), name: dest.name, added, merged, error: detail });
        }
      }
      setResults(rows);
      await onApplied();
      const failed = rows.filter((row) => row.error).length;
      if (failed > 0) toast.error(`已套用 ${rows.length - failed} 项，${failed} 项失败`);
      else toast.success(`已套用到 ${rows.length} 个检查项`);
    } finally {
      setApplying(false);
    }
  };

  if (results) {
    const failed = results.filter((row) => row.error);
    const totalAdded = results.reduce((total, row) => total + row.added, 0);
    const totalMerged = results.reduce((total, row) => total + row.merged, 0);
    return (
      <Drawer
        open={open}
        onClose={onClose}
        title="套用完成"
        description={`来源：${source.name} · ${sourceTargets.length} 个接收人`}
        width="w-full max-w-[560px]"
        footer={
          <Button variant="primary" onClick={onClose}>
            完成
          </Button>
        }
      >
        <div className="flex flex-col gap-3">
          <Hint tone={failed.length > 0 ? 'warn' : 'success'}>
            <div className="flex items-start gap-2">
              {failed.length > 0 ? (
                <AlertTriangle size={15} className="mt-0.5 shrink-0" />
              ) : (
                <CheckCircle2 size={15} className="mt-0.5 shrink-0" />
              )}
              <div>
                已处理 {results.length} 个检查项，共新增 <b>{totalAdded}</b> 个接收人
                {totalMerged > 0 ? `，补齐 ${totalMerged} 处渠道` : ''}。
                失败项未改动原配置。
              </div>
            </div>
          </Hint>
          <div className="divide-y divide-line rounded-lg border border-line bg-surface">
            {results.map((row) => (
              <div key={row.id} className="flex items-start gap-2 px-3 py-2.5">
                {row.error ? (
                  <AlertTriangle size={14} className="mt-0.5 shrink-0 text-warn" />
                ) : (
                  <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-success" />
                )}
                <div className="min-w-0">
                  <div className="text-[12.5px] font-medium text-ink">{row.name}</div>
                  <div className={cn('mt-0.5 text-[11.5px] leading-5', row.error ? 'text-danger' : 'text-muted')}>
                    {row.error
                      ? `失败：${row.error}`
                      : row.added > 0 || row.merged > 0
                        ? `已新增 ${row.added} 个接收人${row.merged > 0 ? `，补齐 ${row.merged} 处渠道` : ''}`
                        : '接收人已存在，没有变化'}
                  </div>
                </div>
              </div>
            ))}
          </div>
          <p className="text-[11.5px] leading-5 text-muted">
            已有的接收人和渠道不会被删除或覆盖；如某个检查项需要不同的接收人，请单独编辑它。
          </p>
        </div>
      </Drawer>
    );
  }

  return (
    <Drawer
      open={open}
      onClose={() => {
        if (!applying) onClose();
      }}
      title="复制接收人到其他检查项"
      description={`来源：${source.name} · ${sourceTargets.length} 个接收人`}
      width="w-full max-w-[560px]"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={applying}>
            取消
          </Button>
          <Button
            variant="primary"
            loading={applying}
            disabled={selectedValid.length === 0}
            onClick={() => void apply()}
          >
            套用 ({selectedValid.length})
          </Button>
        </>
      }
    >
      <div className="flex flex-col gap-3">
        <Hint tone="info">
          <div className="flex items-start gap-2">
            <Copy size={14} className="mt-0.5 shrink-0" />
            <div>
              将复制这 {sourceTargets.length} 组「对象 + 渠道 +（如有）生效条件」：
              <span className="text-ink">{sourceSummary.join('、')}</span>
              。消息中心未登记或已停用的检查项不可选。
            </div>
          </div>
        </Hint>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[12px] font-medium text-ink-soft">目标检查项（{candidates.length}）</span>
          <div className="flex items-center gap-2 text-[11.5px]">
            <button
              type="button"
              className="text-accent hover:underline disabled:cursor-not-allowed disabled:text-muted disabled:no-underline"
              disabled={uncoveredIds.length === 0 || applying}
              onClick={selectOnlyUncovered}
            >
              仅勾选未配置 ({uncoveredIds.length})
            </button>
            <button
              type="button"
              className="text-accent hover:underline disabled:cursor-not-allowed disabled:text-muted disabled:no-underline"
              disabled={selectableIds.length === 0 || applying}
              onClick={selectAll}
            >
              全选
            </button>
            <button
              type="button"
              className="text-accent hover:underline disabled:cursor-not-allowed disabled:text-muted disabled:no-underline"
              disabled={selected.size === 0 || applying}
              onClick={clear}
            >
              清空
            </button>
          </div>
        </div>

        <div className="max-h-[320px] overflow-y-auto rounded-lg border border-line bg-surface">
          {candidates.length === 0 ? (
            <p className="px-3 py-6 text-center text-[12px] text-muted">没有其它检查项可套用</p>
          ) : (
            candidates.map((item, index) => {
              const info = candidateInfo.get(String(item.id));
              if (!info) return null;
              const disabled = !info.selectable;
              return (
                <div
                  key={item.id}
                  className={cn(
                    'px-3 py-2',
                    index > 0 && 'border-t border-line/70',
                    disabled && 'bg-sunken/50',
                    selected.has(String(item.id)) && !disabled && 'bg-accent-soft/40',
                  )}
                >
                  <Checkbox
                    checked={selected.has(String(item.id))}
                    disabled={disabled || applying}
                    onChange={(checked) => toggle(String(item.id), checked)}
                    className="w-full items-start"
                    label={
                      <span className="flex min-w-0 flex-1 items-start justify-between gap-2">
                        <span className="min-w-0">
                          <span className="block truncate text-[12.5px] font-medium text-ink">{item.name}</span>
                          <span className="mt-0.5 block text-[11px] text-muted">
                            {disabled ? info.disabledReason : info.summary}
                          </span>
                        </span>
                        <Badge tone={STATUS_TONE[info.status]}>{STATUS_LABEL[info.status]}</Badge>
                      </span>
                    }
                  />
                </div>
              );
            })
          )}
        </div>

        <Checkbox
          checked={addChannels}
          disabled={applying}
          onChange={setAddChannels}
          label={
            <span className="text-[12px] leading-5 text-ink-soft">
              为<b>已存在</b>的接收人补齐缺失渠道（不会移除已有渠道；不勾选则已存在的整条保持原样）
            </span>
          }
        />

        <div
          className={cn(
            'rounded-lg border px-3 py-2.5 text-[12px] leading-6',
            preview.count > 0
              ? 'border-success/25 bg-success-soft text-ink'
              : 'border-line bg-sunken/60 text-ink-soft',
          )}
        >
          <div className={cn('mb-0.5 text-[11px] font-medium', preview.count > 0 ? 'text-success' : 'text-muted')}>
            套用预览
          </div>
          {preview.count > 0 ? (
            <span>
              将向 {preview.count} 个检查项新增 <b>{preview.added}</b> 个接收人，
              {preview.existing} 个已存在的保持原样
              {preview.mergeChannels > 0 ? `，补齐 ${preview.mergeChannels} 处渠道` : ''}
              ；不会删除或修改已有接收人。
            </span>
          ) : (
            '请选择要套用的检查项。'
          )}
        </div>

      </div>
    </Drawer>
  );
}
