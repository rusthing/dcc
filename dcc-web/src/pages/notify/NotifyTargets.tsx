/**
 * # 报警通知目标（按检查项）
 *
 * 接收人属于消息中心，dcc 不存字段；这里只把 msg-svr 的「消息目标」入口搬到
 * 控制台，方便运营顺手维护。改动直接落 msg，和消息中心是同一份数据。
 *
 * 一条检查项 = 一个报警事件码 = 消息中心的一条消息（名称就是检查项名称），所以
 * 接收目标也是逐项一份：这一项配谁，只有这一项发给谁。想让全部检查项共用同一
 * 组人，用「复制到其它检查项」一次套用，不要指望有一处「全局目标」——那会变成
 * 「看着像某项自己的接收人，其实改了会影响所有人」。
 */

import { Pencil, Trash2 } from 'lucide-react';
import { SpecTable } from '../../components/SpecTable';
import { App, Alert, Button, Checkbox, Empty, Form, Input, Select, Space, Tag, Typography, useAuditConfirm } from '@/components/ui/compat';
import { Modal } from '@/components/ui/compat';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { checkItemApi } from '../../api/check-item';
import {
  msgApi,
  type MsgChannelRow,
  type MsgMessageRow,
  type MsgMessageTargetRow,
  type MsgTargetCategoryRow,
  type MsgTargetCategoryChannelRow,
  type MsgMessageTargetChannelRow,
} from '../../api/msg';
import type { DccCheckItemVo, Id } from '../../api/types';

interface FormValues {
  targetCategoryId: string;
  targetId: string;
  channelIds: string[];
}

export function NotifyTargets() {
  const { message: toast } = App.useApp();
  const auditConfirm = useAuditConfirm();
  const [form] = Form.useForm<FormValues>();
  const [items, setItems] = useState<DccCheckItemVo[]>([]);
  const [itemId, setItemId] = useState<string>('');
  const [message, setMessage] = useState<MsgMessageRow | null>(null);
  const [targets, setTargets] = useState<MsgMessageTargetRow[]>([]);
  const [categories, setCategories] = useState<MsgTargetCategoryRow[]>([]);
  const [channels, setChannels] = useState<MsgChannelRow[]>([]);
  const [categoryChannels, setCategoryChannels] = useState<MsgTargetCategoryChannelRow[]>([]);
  const [bindings, setBindings] = useState<MsgMessageTargetChannelRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<{ message: MsgMessageRow; target?: MsgMessageTargetRow } | null>(null);
  const [saving, setSaving] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copyOpen, setCopyOpen] = useState(false);
  const [copyTargets, setCopyTargets] = useState<string[]>([]);
  const [copyOverwrite, setCopyOverwrite] = useState(true);
  const targetRequestRef = useRef(0);
  const itemIdRef = useRef('');

  const item = useMemo(
    () => items.find((row) => String(row.id) === itemId) ?? null,
    [items, itemId],
  );

  // 基础配置只在进页面时取一次：类别、渠道、类别默认渠道、目标→渠道绑定
  const loadBase = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [cats, chans, catChans, binds, rows] = await Promise.all([
        msgApi.categories(),
        msgApi.channels(),
        msgApi.categoryChannels(),
        msgApi.bindings(),
        checkItemApi.list(),
      ]);
      setCategories(cats);
      setChannels(chans);
      setCategoryChannels(catChans);
      setBindings(binds);
      setItems(rows);
      const nextId = itemIdRef.current || (rows[0] ? String(rows[0].id) : '');
      itemIdRef.current = nextId;
      setItemId(nextId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadBase();
  }, [loadBase]);

  // 选中检查项后只查它自己那条消息与目标。快速切换时，旧项的消息、目标和
  // 失败结果都不能覆盖新项；保存后的延迟刷新若已切走，也直接放弃。
  const loadTargets = useCallback(async (current: DccCheckItemVo | null) => {
    if (!current) {
      targetRequestRef.current += 1;
      setMessage(null);
      setTargets([]);
      setError('');
      return;
    }
    if (String(current.id) !== itemIdRef.current) return;

    const requestId = ++targetRequestRef.current;
    const isCurrent = () =>
      requestId === targetRequestRef.current && String(current.id) === itemIdRef.current;
    setLoading(true);
    setError('');
    try {
      const msg = await msgApi.messageByEventCode(current.eventCode);
      if (!isCurrent()) return;
      const rows = msg ? await msgApi.targets(msg.id) : [];
      if (!isCurrent()) return;
      setMessage(msg);
      setTargets(rows);
    } catch (e) {
      if (isCurrent()) setError(e instanceof Error ? e.message : String(e));
    } finally {
      if (isCurrent()) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadTargets(item);
    return () => {
      targetRequestRef.current += 1;
    };
  }, [item, loadTargets]);

  const selectItem = (nextId?: string) => {
    const id = nextId ?? '';
    itemIdRef.current = id;
    targetRequestRef.current += 1;
    setMessage(null);
    setTargets([]);
    setError('');
    setLoading(Boolean(id));
    setItemId(id);
  };

  const categoryById = useMemo(() => new Map(categories.map((row) => [String(row.id), row])), [categories]);
  const channelById = useMemo(() => new Map(channels.map((row) => [String(row.id), row])), [channels]);

  const channelsOfTarget = useCallback(
    (targetId: string) =>
      bindings
        .filter((row) => String(row.messageTargetId) === String(targetId))
        .map((row) => channelById.get(String(row.channelId)))
        .filter((row): row is MsgChannelRow => !!row),
    [bindings, channelById],
  );

  const openAdd = () => {
    if (!message) return;
    setEditing({ message });
    form.resetFields();
    form.setFieldsValue({ targetCategoryId: '', targetId: '', channelIds: [] });
  };

  const openEdit = (target: MsgMessageTargetRow) => {
    if (!message) return;
    setEditing({ message, target });
    form.resetFields();
    form.setFieldsValue({
      targetCategoryId: String(target.targetCategoryId),
      targetId: target.targetId,
      channelIds: bindings
        .filter((row) => String(row.messageTargetId) === String(target.id))
        .map((row) => String(row.channelId)),
    });
  };

  /** 该目标类别的默认渠道：目标没单独指定渠道时，msg 投递就按这几条走（只认显式标了默认的，可多条） */
  const defaultChannelsOf = (categoryId: string) => {
    const defaults = categoryChannels
      .filter((row) => String(row.targetCategoryId) === String(categoryId) && row.isDefault)
      .map((row) => String(row.channelId));
    return [...new Set(defaults)];
  };

  /** 目标实际会走的渠道：显式绑定优先；没绑定就是类别默认渠道 */
  const effectiveChannelsOfTarget = (targetId: string, categoryId: string) => {
    const bound = channelsOfTarget(targetId);
    if (bound.length) return { channels: bound, inherited: false };
    const inherited = defaultChannelsOf(categoryId)
      .map((id) => channelById.get(String(id)))
      .filter((row): row is MsgChannelRow => !!row);
    return { channels: inherited, inherited: true };
  };

  const selectedCategoryId = Form.useWatch('targetCategoryId', form);
  const selectedCategory = categoryById.get(String(selectedCategoryId ?? ''));
  const dynamicTarget = Boolean(selectedCategory?.targetKeys?.trim());

  const submitTarget = async () => {
    if (!editing) return;
    const values = await form.validateFields();
    setSaving(true);
    try {
      const payload = {
        messageId: editing.message.id,
        targetCategoryId: values.targetCategoryId,
        targetId: dynamicTarget ? '' : values.targetId.trim(),
        channelIds: values.channelIds,
      };
      if (editing.target) {
        await msgApi.modifyTarget({ ...payload, id: editing.target.id });
      } else {
        await msgApi.addTarget(payload);
      }
      toast.success(editing.target ? '消息目标已更新' : '消息目标已新增');
      setEditing(null);
      await loadTargets(item);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  const removeTarget = async (target: MsgMessageTargetRow) => {
    try {
      await msgApi.removeTarget(target.id);
      toast.success('消息目标已删除');
      await loadTargets(item);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const openCopy = () => {
    if (!targets.length) {
      toast.warning('当前检查项还没有目标，没有可复制的配置');
      return;
    }
    setCopyTargets(items.filter((row) => String(row.id) !== itemId).map((row) => String(row.id)));
    setCopyOverwrite(true);
    setCopyOpen(true);
  };

  /** 把当前检查项的目标整组抄给选中的检查项：抄「类别 + 标识 + 渠道」 */
  const submitCopy = async () => {
    const source = targets.map((row) => ({
      targetCategoryId: String(row.targetCategoryId),
      targetId: row.targetId,
      channelIds: bindings
        .filter((bind) => String(bind.messageTargetId) === String(row.id))
        .map((bind) => String(bind.channelId)),
    }));
    const destIds = copyTargets.filter((id) => id !== itemId);
    if (!destIds.length) {
      toast.warning('请选择要套用的检查项');
      return;
    }
    setCopying(true);
    let okItems = 0;
    const failures: string[] = [];
    try {
      for (const id of destIds) {
        const dest = items.find((row) => String(row.id) === id);
        if (!dest) continue;
        try {
          const destMessage = await msgApi.messageByEventCode(dest.eventCode);
          if (!destMessage) {
            failures.push(`${dest.name}：消息中心还没有它的消息记录`);
            continue;
          }
          const existing = await msgApi.targets(destMessage.id);
          for (const row of source) {
            const hit = existing.find(
              (current) =>
                String(current.targetCategoryId) === row.targetCategoryId && current.targetId === row.targetId,
            );
            if (hit) {
              if (!copyOverwrite) continue;
              const have = bindings
                .filter((bind) => String(bind.messageTargetId) === String(hit.id))
                .map((bind) => String(bind.channelId));
              const merged = Array.from(new Set([...have, ...row.channelIds]));
              if (merged.length !== have.length) {
                await msgApi.modifyTarget({
                  id: hit.id,
                  messageId: destMessage.id as Id,
                  targetCategoryId: row.targetCategoryId,
                  targetId: row.targetId,
                  channelIds: merged,
                });
              }
              continue;
            }
            await msgApi.addTarget({
              messageId: destMessage.id,
              targetCategoryId: row.targetCategoryId,
              targetId: row.targetId,
              channelIds: row.channelIds,
            });
          }
          okItems += 1;
        } catch (e) {
          failures.push(`${dest.name}：${e instanceof Error ? e.message : String(e)}`);
        }
      }
      if (failures.length) {
        toast.warning(`已套用 ${okItems} 项，${failures.length} 项失败：${failures.slice(0, 3).join('；')}`);
      } else {
        toast.success(`已套用到 ${okItems} 个检查项`);
      }
      setCopyOpen(false);
      await loadTargets(item);
    } finally {
      setCopying(false);
    }
  };

  const allDestSelected = items.length > 1 && copyTargets.filter((id) => id !== itemId).length === items.length - 1;

  return (
    <div>
      <Alert
        type="info"
        showIcon
        className="dcc-form-note"
        message="一条检查项一条消息，接收目标逐项配置。"
        description="消息中心里这条消息的事件编码就是检查项的报警事件码，名称就是检查项名称。异常与执行失败共用这一条消息，严重程度由报警中心的级别规则路由到不同队列；模板与合并窗口请到报警中心修改。"
      />
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      <div style={{ marginBottom: 20 }}>
        <Space style={{ marginBottom: 8 }} wrap>
          <Select
            style={{ minWidth: 320 }}
            placeholder="选择检查项"
            value={itemId || undefined}
            onChange={(value) => selectItem(value)}
            options={items.map((row) => ({
              value: String(row.id),
              label: `${row.name}（${row.code}）`,
            }))}
            showSearch
            optionFilterProp="label"
          />
          {message && (
            <Typography.Text type="secondary" className="dcc-mono" style={{ fontSize: 12 }}>
              {message.eventCode}
            </Typography.Text>
          )}
          {message && <Button size="small" onClick={openAdd}>新增目标</Button>}
          {message && (
            <Button size="small" onClick={openCopy} disabled={!targets.length || items.length < 2}>
              复制到其它检查项
            </Button>
          )}
        </Space>
        {!item ? (
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description={loading ? "正在加载检查项…" : error ? "检查项加载失败" : "还没有检查项"}
          >
            {error && <Button size="small" onClick={() => void loadBase()}>重试</Button>}
          </Empty>
        ) : !message && !error && !loading ? (
          <Alert
            type="warning"
            showIcon
            message={`消息中心还没有事件 ${item.eventCode} 的消息`}
            description="报警中心启动时会按事件策略登记这条消息（名称取检查项名称）。没有它，这一项的报警发不出去。"
          />
        ) : (
          <SpecTable<MsgMessageTargetRow>
            pageKey="dcc-notify-targets"
            fill={false}
            seq={false}
            tools={["refresh"]}
            rowKey="id"
            loading={loading}
            pagination={false}
            dataSource={targets}
            onReload={() => void loadTargets(item)}
            locale={{ emptyText: error ? "消息目标加载失败，请点击工具栏刷新重试" : "这一项还没有消息目标，报警不会发给任何人" }}
            columns={[
              {
                title: '目标类别',
                width: 120,
                render: (_, row) => categoryById.get(String(row.targetCategoryId))?.name ?? row.targetCategoryId,
              },
              {
                title: '目标',
                render: (_, row) => {
                  const category = categoryById.get(String(row.targetCategoryId));
                  if (category?.targetKeys?.trim()) return <Tag>按事件标签</Tag>;
                  return row.targetId ? <Typography.Text className="dcc-mono">{row.targetId}</Typography.Text> : <Tag>全部</Tag>;
                },
              },
              {
                title: '渠道',
                width: 180,
                render: (_, row) => {
                  const { channels: effective, inherited } = effectiveChannelsOfTarget(String(row.id), String(row.targetCategoryId));
                  if (!effective.length) return <Typography.Text type="danger">类别未配默认渠道</Typography.Text>;
                  return (
                    <Space size={4} wrap>
                      {inherited ? <Tag color="blue">默认</Tag> : null}
                      {effective.map((channel) => <Tag key={channel.id}>{channel.name}</Tag>)}
                    </Space>
                  );
                },
              },
              {
                title: '操作',
                width: 140,
                fixed: 'right',
                render: (_, row) => (
                  <Space size={4}>
                    <Button size="small" icon={<Pencil size={13} />} onClick={() => openEdit(row)} aria-label="编辑" title="编辑" />
                    <Button size="small" danger icon={<Trash2 size={13} />} onClick={() => void auditConfirm({
                      title: '确认删除这个消息目标？',
                      content: '删除后立即生效，这一项的报警会少一个接收目标。请输入审核口令。',
                      okText: '删除',
                      onOk: () => removeTarget(row),
                    }).catch((error) => toast.error(error instanceof Error ? error.message : String(error)))} aria-label="删除" title="删除" />
                  </Space>
                ),
              },
            ]}
          />
        )}
      </div>
      <Modal
        open={!!editing}
        title={editing?.target ? '编辑消息目标' : '新增消息目标'}
        okText="保存"
        confirmLoading={saving}
        onCancel={() => setEditing(null)}
        onOk={() => void submitTarget()}
        destroyOnHidden
      >
        <Form form={form} layout="vertical">
          <Form.Item
            name="targetCategoryId"
            label="目标类别"
            rules={[{ required: true, message: '选择目标类别' }]}
          >
            <Select
              options={categories.map((row) => ({ value: String(row.id), label: `${row.name}（${row.code}）` }))}
              onChange={(value) => {
                const category = categoryById.get(String(value));
                form.setFieldValue('targetId', category?.targetKeys?.trim() ? '' : form.getFieldValue('targetId') ?? '');
                // 不预填默认渠道：留空就是「未指定」，投递时按类别默认渠道走
                form.setFieldValue('channelIds', []);
              }}
            />
          </Form.Item>
          <Form.Item
            name="targetId"
            label="目标标识"
            required={!dynamicTarget}
            rules={[
              {
                validator: (_, value) => {
                  if (dynamicTarget) return Promise.resolve();
                  if (!value?.trim() && !selectedCategory?.allowBroadcast) {
                    return Promise.reject(new Error('该类别不允许广播，必须填写目标标识'));
                  }
                  return Promise.resolve();
                },
              },
            ]}
            extra={dynamicTarget ? '该类别从事件标签取目标标识，这里不用填。' : '用户/角色/组织填对应 ID；大屏等填业务标识；留空表示该类别全部（仅允许广播的类别）。'}
          >
            <Input disabled={dynamicTarget} placeholder={dynamicTarget ? '按事件标签' : '如 2'} />
          </Form.Item>
          <Form.Item
            name="channelIds"
            label="渠道"
            extra="留空表示不单独指定渠道，投递时按目标类别的默认渠道走；勾了就只走勾选的。"
          >
            <Select
              mode="multiple"
              options={channels.map((row) => ({ value: String(row.id), label: row.name }))}
              placeholder="留空 = 按类别默认渠道"
            />
          </Form.Item>
        </Form>
      </Modal>
      <Modal
        open={copyOpen}
        title={`把「${item?.name ?? ''}」的目标套用到其它检查项`}
        okText="套用"
        confirmLoading={copying}
        onCancel={() => setCopyOpen(false)}
        onOk={() => void submitCopy()}
        destroyOnHidden
      >
        <Space direction="vertical" style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            共 {targets.length} 个目标、{Math.max(items.length - 1, 0)} 个候选检查项；已有的同类目标只补缺的渠道。
          </Typography.Text>
          <Select
            mode="multiple"
            style={{ width: '100%' }}
            placeholder="选择检查项"
            value={copyTargets}
            onChange={(value) => setCopyTargets(value)}
            options={items
              .filter((row) => String(row.id) !== itemId)
              .map((row) => ({ value: String(row.id), label: `${row.name}（${row.code}）` }))}
            showSearch
            optionFilterProp="label"
          />
          <Checkbox
            checked={allDestSelected}
            onChange={(e) =>
              setCopyTargets(
                e.target.checked
                  ? items.filter((row) => String(row.id) !== itemId).map((row) => String(row.id))
                  : [],
              )
            }
          >
            全选
          </Checkbox>
          <Checkbox checked={copyOverwrite} onChange={(e) => setCopyOverwrite(e.target.checked)}>
            目标已存在时补齐渠道（不勾选则整条跳过）
          </Checkbox>
        </Space>
      </Modal>
    </div>
  );
}
