/**
 * # 报警通知目标
 *
 * 接收人属于消息中心，dcc 不存字段；这里只把 msg-svr 的「消息目标」入口搬到
 * 控制台，方便运营顺手维护。改动直接落 msg，和消息中心是同一份数据。
 *
 * 报警侧逐检查项一个事件码，但消息目标仍统一挂在 `dcc.check.breach` 这条消息
 * 上（报警策略写 `template_code`）；四档严重程度由报警中心的级别规则路由到队列。
 * **所有检查项共享同一组目标**，不是每条检查项、也不是每个严重程度一份。
 */

import { SpecTable } from '../../components/SpecTable';
import { App, Alert, Button, Empty, Form, Input, Popconfirm, Select, Space, Tag, Typography } from 'antd';
import { Modal } from '../../lib/federated-overlay';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { msgApi, type MsgChannelRow, type MsgMessageRow, type MsgMessageTargetRow, type MsgTargetCategoryRow, type MsgTargetCategoryChannelRow, type MsgMessageTargetChannelRow } from '../../api/msg';
import { DCC_BREACH_EVENT_CODE } from '../../dic';

interface FormValues {
  targetCategoryId: string;
  targetId: string;
  channelIds: string[];
}

export function NotifyTargets() {
  const { message: toast } = App.useApp();
  const [form] = Form.useForm<FormValues>();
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

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [cats, chans, catChans, binds, msg] = await Promise.all([
        msgApi.categories(),
        msgApi.channels(),
        msgApi.categoryChannels(),
        msgApi.bindings(),
        msgApi.messageByEventCode(DCC_BREACH_EVENT_CODE),
      ]);
      setCategories(cats);
      setChannels(chans);
      setCategoryChannels(catChans);
      setBindings(binds);
      setMessage(msg);
      setTargets(msg ? await msgApi.targets(msg.id) : []);
      if (!msg) {
        setError(`msg 里缺少事件 ${DCC_BREACH_EVENT_CODE} 的消息，请先执行 msg 的 20261206000000_dcc_check_event.sql 迁移。`);
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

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

  return (
    <div>
      <Alert
        type="info"
        showIcon
        className="dcc-form-note"
        message="这组目标影响所有检查项，不只是当前这一条。"
        description="异常报警与执行失败共用同一条消息；严重程度由报警中心的级别规则路由到不同队列。这里只维护接收目标，模板与合并窗口请到报警中心修改。"
      />
      {error && <Alert type="error" showIcon message={error} style={{ marginBottom: 12 }} />}
      <div style={{ marginBottom: 20 }}>
        <Space style={{ marginBottom: 8 }} wrap>
          <Typography.Text strong>数据检查异常 · 全部严重程度共用</Typography.Text>
          <Typography.Text type="secondary" className="dcc-mono" style={{ fontSize: 12 }}>{DCC_BREACH_EVENT_CODE}</Typography.Text>
          {message && <Button size="small" onClick={openAdd}>新增目标</Button>}
        </Space>
        {!message ? (
          <Alert type="warning" showIcon message={`msg 中找不到事件 ${DCC_BREACH_EVENT_CODE}`} />
        ) : targets.length === 0 ? (
          <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有消息目标，这条报警不会发给任何人" />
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
                width: 140,
                render: (_, row) => (
                  <Space size={4}>
                    <Button size="small" onClick={() => openEdit(row)}>编辑</Button>
                    <Popconfirm title="确认删除这个消息目标？" description="删除后立即生效，所有检查项都会少一个接收目标。" onConfirm={() => void removeTarget(row)}>
                      <Button size="small" danger>删除</Button>
                    </Popconfirm>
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
