/**
 * # 报警通知目标
 *
 * 接收人属于消息中心，dcc 不存字段；这里只是把 msg-svr 的「消息目标」搬到检查项
 * 页面里，方便运营顺手维护。改动直接落 msg，和消息中心是同一份数据。
 *
 * 异常报警按严重程度映射到 4 条 msg 消息；执行失败固定走 `dcc.check.error`，
 * 所有检查项共用。因此同一严重程度的检查项共享一组目标，不是每条检查项一份。
 */

import { App, Alert, Button, Empty, Form, Input, Select, Space, Table, Tag, Typography } from 'antd';
import { Modal } from '../../lib/federated-overlay';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { msgApi, type MsgChannelRow, type MsgMessageRow, type MsgMessageTargetRow, type MsgTargetCategoryRow, type MsgTargetCategoryChannelRow, type MsgMessageTargetChannelRow } from '../../api/msg';
import { SEVERITY_LABEL } from '../../dic';

const BREACH_CODES = [
  'dcc.check.breach.general',
  'dcc.check.breach.major',
  'dcc.check.breach.severe',
  'dcc.check.breach.urgent',
] as const;
const ERROR_CODE = 'dcc.check.error';

interface FormValues {
  targetCategoryId: string;
  targetId: string;
  channelIds: string[];
}

interface Props {
  severity?: number;
}

export function NotifyTargets({ severity }: Props) {
  const { message: toast } = App.useApp();
  const [form] = Form.useForm<FormValues>();
  const [messages, setMessages] = useState<Record<string, MsgMessageRow | null>>({});
  const [targets, setTargets] = useState<Record<string, MsgMessageTargetRow[]>>({});
  const [categories, setCategories] = useState<MsgTargetCategoryRow[]>([]);
  const [channels, setChannels] = useState<MsgChannelRow[]>([]);
  const [categoryChannels, setCategoryChannels] = useState<MsgTargetCategoryChannelRow[]>([]);
  const [bindings, setBindings] = useState<MsgMessageTargetChannelRow[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<{ message: MsgMessageRow; target?: MsgMessageTargetRow } | null>(null);
  const [saving, setSaving] = useState(false);

  const sev = Math.min(3, Math.max(0, severity ?? 2));
  const breachCode = BREACH_CODES[sev];
  const activeCodes = useMemo(() => [breachCode, ERROR_CODE], [breachCode]);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [cats, chans, catChans, binds, messageRows] = await Promise.all([
        msgApi.categories(),
        msgApi.channels(),
        msgApi.categoryChannels(),
        msgApi.bindings(),
        Promise.all(activeCodes.map((code) => msgApi.messageByEventCode(code))),
      ]);
      setCategories(cats);
      setChannels(chans);
      setCategoryChannels(catChans);
      setBindings(binds);
      const messageMap: Record<string, MsgMessageRow | null> = {};
      activeCodes.forEach((code, index) => {
        messageMap[code] = messageRows[index];
      });
      setMessages(messageMap);
      const targetPairs = await Promise.all(
        activeCodes.map(async (code) => {
          const msg = messageMap[code];
          if (!msg) return [code, []] as const;
          return [code, await msgApi.targets(msg.id)] as const;
        }),
      );
      const targetMap: Record<string, MsgMessageTargetRow[]> = {};
      for (const [code, rows] of targetPairs) targetMap[code] = [...rows];
      setTargets(targetMap);
      if (activeCodes.some((code) => !messageMap[code])) {
        setError('msg 里缺少对应的事件消息，先确认 msg 的初始化数据是否已登记 dcc 事件。');
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, [activeCodes]);

  useEffect(() => {
    void load();
  }, [load]);

  const categoryById = useMemo(() => new Map(categories.map((row) => [String(row.id), row])), [categories]);
  const channelById = useMemo(() => new Map(channels.map((row) => [String(row.id), row])), [channels]);

  const channelsOfTarget = useCallback(
    (targetId: string) =>
      bindings
        .filter((row) => String(row.messageTargetId) === targetId)
        .map((row) => channelById.get(String(row.channelId)))
        .filter((row): row is MsgChannelRow => !!row),
    [bindings, channelById],
  );

  const openAdd = (msg: MsgMessageRow) => {
    setEditing({ message: msg });
    form.resetFields();
    form.setFieldsValue({ targetCategoryId: '', targetId: '', channelIds: [] });
  };

  const openEdit = (msg: MsgMessageRow, target: MsgMessageTargetRow) => {
    setEditing({ message: msg, target });
    form.resetFields();
    form.setFieldsValue({
      targetCategoryId: String(target.targetCategoryId),
      targetId: target.targetId,
      channelIds: bindings
        .filter((row) => String(row.messageTargetId) === String(target.id))
        .map((row) => String(row.channelId)),
    });
  };

  const defaultChannelsOf = (categoryId: string) => {
    const rows = categoryChannels.filter((row) => String(row.targetCategoryId) === String(categoryId));
    if (!rows.length) return channels.map((row) => String(row.id));
    const defaults = rows.filter((row) => row.isDefault).map((row) => String(row.channelId));
    return defaults.length ? defaults : rows.map((row) => String(row.channelId));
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
      await load();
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
      await load();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    }
  };

  const section = (title: string, code: string, note: string) => {
    const msg = messages[code];
    const rows = targets[code] ?? [];
    return (
      <div style={{ marginBottom: 20 }}>
        <Space style={{ marginBottom: 8 }} wrap>
          <Typography.Text strong>{title}</Typography.Text>
          <Typography.Text type="secondary" className="dcc-mono" style={{ fontSize: 12 }}>{code}</Typography.Text>
          {msg && <Button size="small" onClick={() => openAdd(msg)}>新增目标</Button>}
        </Space>
        <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 8, fontSize: 12 }}>{note}</Typography.Text>
        {!msg ? (
          <Alert type="warning" showIcon message={`msg 中找不到事件 ${code}`} />
        ) : rows.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有消息目标，这条报警不会发给任何人" />
        ) : (
          <Table<MsgMessageTargetRow>
            rowKey="id"
            size="small"
            loading={loading}
            pagination={false}
            dataSource={rows}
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
                render: (_, row) => (
                  <Space size={4} wrap>
                    {channelsOfTarget(String(row.id)).map((channel) => <Tag key={channel.id}>{channel.name}</Tag>)}
                  </Space>
                ),
              },
              {
                title: '操作',
                width: 120,
                render: (_, row) => (
                  <Space size={4}>
                    <Button size="small" onClick={() => openEdit(msg, row)}>编辑</Button>
                    <Button size="small" danger onClick={() => void removeTarget(row)}>删除</Button>
                  </Space>
                ),
              },
            ]}
          />
        )}
      </div>
    );
  };

  return (
    <div>
      <Alert
        type="info"
        showIcon
        className="dcc-form-note"
        message="接收人配置在消息中心，dcc 不另存一份。"
        description="下面直接读写 msg-svr 的消息目标；同一严重程度的检查项共用一组目标，改完立即生效，不需要保存检查项。"
      />
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      {section(
        `异常报警 · ${SEVERITY_LABEL[sev as 0 | 1 | 2 | 3]}`,
        breachCode,
        '该严重程度的检查项共享这组目标。',
      )}
      {section(
        '执行失败 · 固定严重',
        ERROR_CODE,
        'SQL 报错、连接失败、超时都会走这条；所有检查项共享，单独配一份。',
      )}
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
                form.setFieldValue('channelIds', defaultChannelsOf(String(value)));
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
            required
            rules={[
              {
                validator: (_, value) =>
                  Array.isArray(value) && value.length > 0
                    ? Promise.resolve()
                    : Promise.reject(new Error('至少选一条渠道')),
              },
            ]}
          >
            <Select
              mode="multiple"
              options={channels.map((row) => ({ value: String(row.id), label: row.name }))}
              placeholder="短信 / 邮件 / 大屏…"
            />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}
