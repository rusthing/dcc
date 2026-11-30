/**
 * # 数据源表单
 *
 * 连接串只在「新增」或「显式重填」时提交：编辑态留空表示保持原密文，
 * 页面永远不回显旧连接串。
 */

import { Form, Input, InputNumber, Select, Switch } from 'antd';
import { Modal } from '../../lib/federated-overlay';
import type { DccDatasourceInput, DccDatasourceModifyInput, DccDatasourceVo } from '../../api/types';
import { DATASOURCE_KIND_OPTIONS } from '../../dic';

export interface DatasourceFormValues {
  code: string;
  name: string;
  kind: number;
  url?: string;
  maxConns: number;
  acquireTimeoutMs: number;
  enabled: boolean;
  remark?: string;
}

/** 把表单值收敛成 Add / Modify 两种请求体 */
export function toDatasourceInput(
  values: DatasourceFormValues,
  editing: DccDatasourceVo | null,
): { add?: DccDatasourceInput; modify?: DccDatasourceModifyInput } {
  const base = {
    code: values.code.trim(),
    name: values.name.trim(),
    kind: values.kind as DccDatasourceInput['kind'],
    maxConns: values.maxConns,
    acquireTimeoutMs: String(values.acquireTimeoutMs),
    enabled: values.enabled,
    remark: values.remark?.trim() || null,
  };
  if (!editing) {
    return { add: { ...base, url: (values.url ?? '').trim() } };
  }
  const url = (values.url ?? '').trim();
  return { modify: { ...base, id: editing.id, ...(url ? { url } : {}) } };
}

export function DatasourceFormModal({
  open,
  editing,
  submitting,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  editing: DccDatasourceVo | null;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (values: DatasourceFormValues) => void;
}) {
  const [form] = Form.useForm<DatasourceFormValues>();

  return (
    <Modal
      open={open}
      title={editing ? `编辑数据源 · ${editing.name}` : '新增数据源'}
      okText="保存"
      confirmLoading={submitting}
      destroyOnHidden
      afterOpenChange={(visible) => {
        if (!visible) return;
        form.setFieldsValue(
          editing
            ? {
                code: editing.code,
                name: editing.name,
                kind: editing.kind,
                url: '',
                maxConns: editing.maxConns,
                acquireTimeoutMs: Number(editing.acquireTimeoutMs),
                enabled: editing.enabled,
                remark: editing.remark ?? '',
              }
            : {
                code: '',
                name: '',
                kind: 0,
                url: '',
                maxConns: 5,
                acquireTimeoutMs: 3000,
                enabled: true,
                remark: '',
              },
        );
      }}
      onCancel={onCancel}
      onOk={() => form.submit()}
    >
      <Form form={form} layout="vertical" onFinish={onSubmit} requiredMark="optional">
        <Form.Item name="code" label="编码" rules={[{ required: true, message: '检查项按编码引用数据源' }]}>
          <Input maxLength={50} placeholder="如 biz-order-db" disabled={!!editing} />
        </Form.Item>
        <Form.Item name="name" label="名称" rules={[{ required: true, message: '给运维看的名字' }]}>
          <Input maxLength={50} placeholder="如 订单库（只读）" />
        </Form.Item>
        <Form.Item name="kind" label="类型" rules={[{ required: true }]}>
          <Select options={DATASOURCE_KIND_OPTIONS} />
        </Form.Item>
        <Form.Item
          name="url"
          label={editing ? '连接串（留空保持原值）' : '连接串'}
          rules={editing ? [] : [{ required: true, message: '必须使用只读账号' }]}
          extra="postgres:// / mysql:// / mariadb:// / sqlite://；保存后加密落库，界面不再回显"
        >
          <Input.Password autoComplete="new-password" placeholder={editing ? '不修改就留空' : 'postgres://readonly:****@host:5432/db'} />
        </Form.Item>
        <Form.Item name="maxConns" label="连接池上限" rules={[{ required: true }]}>
          <InputNumber min={1} max={50} style={{ width: '100%' }} />
        </Form.Item>
        <Form.Item name="acquireTimeoutMs" label="获取连接超时（毫秒）" rules={[{ required: true }]}>
          <InputNumber min={100} max={60000} step={100} style={{ width: '100%' }} />
        </Form.Item>
        <Form.Item name="enabled" label="启用" valuePropName="checked">
          <Switch />
        </Form.Item>
        <Form.Item name="remark" label="备注">
          <Input.TextArea rows={2} maxLength={200} showCount />
        </Form.Item>
      </Form>
    </Modal>
  );
}
