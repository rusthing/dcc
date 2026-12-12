/**
 * # 数据源表单
 *
 * 默认图形化：类型 + 主机 + 端口 + 库名 + 账号 + 密码，由服务端拼连接串。
 * 「连接串」页签只作为高级方式，新增时可整串粘贴，编辑时留空表示不改。
 *
 * 编码已取消：数据源只做展示，检查项按 ID 引用。启用/停用也不在弹窗里，
 * 统一在列表的「状态」列切换。
 */

import { Alert, Button, Col, Form, Input, InputNumber, Row, Segmented, Select } from '@/components/ui/compat';
import { useEffect, useState } from 'react';
import { Modal } from '@/components/ui/compat';
import type {
  DccDatasourceInput,
  DccDatasourceModifyInput,
  DccDatasourceTestDraftInput,
  DccDatasourceVo,
} from '../../api/types';
import { DATASOURCE_KIND_OPTIONS } from '../../dic';

export type ConnectionMode = 'fields' | 'url';

export interface DatasourceFormValues {
  name: string;
  kind: number;
  host?: string;
  port?: number;
  databaseName?: string;
  username?: string;
  password?: string;
  url?: string;
  maxConns: number;
  acquireTimeoutMs: number;
  remark?: string;
  connectionMode: ConnectionMode;
}

const DEFAULT_PORT: Record<number, number> = { 0: 5432, 1: 3306, 2: 3306 };

/** 把表单值收敛成 Add / Modify 两种请求体 */
export function toDatasourceInput(
  values: DatasourceFormValues,
  editing: DccDatasourceVo | null,
): { add?: DccDatasourceInput; modify?: DccDatasourceModifyInput } {
  const base = {
    name: values.name.trim(),
    kind: values.kind as DccDatasourceInput['kind'],
    maxConns: values.maxConns,
    acquireTimeoutMs: String(values.acquireTimeoutMs),
    remark: values.remark?.trim() || null,
  };

  if (!editing) {
    if (values.connectionMode === 'url') {
      return { add: { ...base, enabled: true, url: (values.url ?? '').trim() } };
    }
    return {
      add: {
        ...base,
        enabled: true,
        host: values.host?.trim() || undefined,
        port: values.port,
        databaseName: values.databaseName?.trim() || undefined,
        username: values.username?.trim() || undefined,
        password: values.password?.trim() || undefined,
        url: '',
      },
    };
  }

  const modify: DccDatasourceModifyInput = { ...base, id: editing.id, enabled: editing.enabled };
  if (values.connectionMode === 'url') {
    const url = (values.url ?? '').trim();
    if (url) modify.url = url;
    return { modify };
  }
  modify.host = values.host?.trim() || undefined;
  modify.port = values.port;
  modify.databaseName = values.databaseName?.trim() || undefined;
  modify.username = values.username?.trim() || undefined;
  const password = values.password?.trim();
  if (password) modify.password = password;
  return { modify };
}

/** 把表单当前值收敛成「未保存试连」请求体 */
export function toDatasourceTestDraft(
  values: DatasourceFormValues,
  editing: DccDatasourceVo | null,
): DccDatasourceTestDraftInput {
  return {
    ...(editing ? { id: editing.id } : {}),
    name: values.name?.trim() || editing?.name || '',
    kind: values.kind as DccDatasourceInput['kind'],
    host: values.host?.trim() || undefined,
    port: values.port,
    databaseName: values.databaseName?.trim() || undefined,
    username: values.username?.trim() || undefined,
    password: values.password?.trim() || undefined,
    url: (values.url ?? '').trim(),
    maxConns: values.maxConns,
    acquireTimeoutMs: String(values.acquireTimeoutMs),
  };
}

/** 判断图形化连接字段是否被改过：只改名称/备注时，编辑态密码可以留空 */
function connectionChanged(values: DatasourceFormValues, editing: DccDatasourceVo | null): boolean {
  if (!editing) return true;
  return (
    values.kind !== editing.kind ||
    (values.host ?? '').trim() !== (editing.host ?? '') ||
    values.port !== (editing.port ?? undefined) ||
    (values.databaseName ?? '').trim() !== (editing.databaseName ?? '') ||
    (values.username ?? '').trim() !== (editing.username ?? '')
  );
}

export function DatasourceFormModal({
  open,
  editing,
  submitting,
  testing,
  onCancel,
  onSubmit,
  onTest,
}: {
  open: boolean;
  editing: DccDatasourceVo | null;
  submitting: boolean;
  testing: boolean;
  onCancel: () => void;
  onSubmit: (values: DatasourceFormValues) => void;
  onTest: (values: DatasourceFormValues) => Promise<void>;
}) {
  const [form] = Form.useForm<DatasourceFormValues>();
  const [mode, setMode] = useState<ConnectionMode>('fields');
  const kind = Form.useWatch('kind', form) as number | undefined;
  const isSqlite = kind === 3;

  useEffect(() => {
    if (!open) return;
    setMode('fields');
    form.setFieldsValue(
      editing
        ? {
            name: editing.name,
            kind: editing.kind,
            host: editing.host ?? '',
            port: editing.port ?? DEFAULT_PORT[editing.kind],
            databaseName: editing.databaseName ?? '',
            username: editing.username ?? '',
            password: '',
            url: '',
            maxConns: editing.maxConns,
            acquireTimeoutMs: Number(editing.acquireTimeoutMs),
            remark: editing.remark ?? '',
            connectionMode: 'fields',
          }
        : {
            name: '',
            kind: 0,
            host: '',
            port: 5432,
            databaseName: '',
            username: '',
            password: '',
            url: '',
            maxConns: 5,
            acquireTimeoutMs: 3000,
            remark: '',
            connectionMode: 'fields',
          },
    );
  }, [open, editing, form]);

  const validatePassword = (value?: string) => {
    if (isSqlite) return Promise.resolve();
    if (!value?.trim() && connectionChanged(form.getFieldsValue(), editing)) {
      return Promise.reject(
        new Error(editing ? '修改连接信息必须重新输入密码' : '必须使用只读账号密码'),
      );
    }
    return Promise.resolve();
  };

  return (
    <Modal
      open={open}
      width={680}
      title={editing ? `编辑数据源 · ${editing.name}` : '新增数据源'}
      okText="保存"
      confirmLoading={submitting}
      destroyOnHidden
      onCancel={onCancel}
      onOk={() => form.submit()}
      footer={[
        <Button key="cancel" onClick={onCancel}>
          取消
        </Button>,
        <Button
          key="test"
          loading={testing}
          disabled={testing || submitting}
          onClick={() => {
            form
              .validateFields()
              .then((values) => onTest({ ...values, connectionMode: mode }))
              .catch(() => undefined);
          }}
        >
          测试连接
        </Button>,
        <Button
          key="save"
          type="primary"
          loading={submitting}
          disabled={testing}
          onClick={() => form.submit()}
        >
          保存
        </Button>,
      ]}
    >
      <Form
        form={form}
        layout="vertical"
        requiredMark="optional"
        onFinish={(values) => onSubmit({ ...values, connectionMode: mode })}
      >
        {editing && mode === 'fields' && (isSqlite ? !editing.databaseName : !editing.host) && (
          <Alert
            type="warning"
            showIcon
            style={{ marginBottom: 12 }}
            message="这是旧版连接串保存的数据源"
            description={
              isSqlite
                ? '请重新填写 SQLite 文件路径后保存，之后就能按图形化方式编辑。'
                : '请重新填写主机、端口、库名和账号，并输入密码后保存，之后就能按图形化方式编辑。'
            }
          />
        )}

        <Row gutter={12}>
          <Col span={12}>
            <Form.Item name="name" label="名称" rules={[{ required: true, message: '给运维看的名字' }]}>
              <Input maxLength={50} placeholder="如 订单库（只读）" />
            </Form.Item>
          </Col>
          <Col span={12}>
            <Form.Item name="kind" label="类型" rules={[{ required: true }]}>
              <Select
                options={DATASOURCE_KIND_OPTIONS}
                onChange={(value: number) => {
                  form.setFieldValue('port', DEFAULT_PORT[value]);
                  if (value === 3) form.setFieldValue('password', '');
                }}
              />
            </Form.Item>
          </Col>
        </Row>

        <Form.Item label="连接方式">
          <Segmented<ConnectionMode>
            value={mode}
            onChange={(value) => setMode(value)}
            options={[
              { value: 'fields', label: '图形化' },
              { value: 'url', label: '连接串（高级）' },
            ]}
          />
        </Form.Item>

        {mode === 'fields' ? (
          <>
            {!isSqlite && (
              <Row gutter={12}>
                <Col span={16}>
                  <Form.Item
                    name="host"
                    label="主机"
                    rules={[{ required: true, message: '填数据库地址或容器服务名' }]}
                  >
                    <Input maxLength={255} placeholder="如 10.0.0.20 或 pgsql" autoComplete="off" />
                  </Form.Item>
                </Col>
                <Col span={8}>
                  <Form.Item name="port" label="端口" rules={[{ required: true, message: '填端口' }]}>
                    <InputNumber min={1} max={65535} style={{ width: '100%' }} />
                  </Form.Item>
                </Col>
              </Row>
            )}
            <Form.Item
              name="databaseName"
              label={isSqlite ? 'SQLite 文件路径' : '数据库名'}
              rules={[{ required: true, message: isSqlite ? '填文件路径' : '填数据库名' }]}
            >
              <Input maxLength={200} placeholder={isSqlite ? '/data/check.db' : '如 dcc'} />
            </Form.Item>
            {!isSqlite && (
              <Row gutter={12}>
                <Col span={12}>
                  <Form.Item
                    name="username"
                    label="用户名"
                    rules={[{ required: true, message: '必须使用只读账号' }]}
                  >
                    <Input maxLength={100} placeholder="如 readonly" autoComplete="off" />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item
                    name="password"
                    label="密码"
                    rules={[{ validator: (_, value) => validatePassword(value) }]}
                    extra={
                      editing
                        ? '编辑时留空表示沿用原密码；修改主机/端口/库/账号时必须重新输入。'
                        : '密码加密落库，界面不再回显。'
                    }
                  >
                    <Input.Password
                      autoComplete="new-password"
                      placeholder={editing ? '留空沿用原密码' : '只读账号密码'}
                    />
                  </Form.Item>
                </Col>
              </Row>
            )}
          </>
        ) : (
          <>
            <Alert
              type="info"
              showIcon
              style={{ marginBottom: 12 }}
              message="连接串方式会覆盖图形化字段"
              description="新增时必填；编辑时留空保持原连接串。旧连接串不会回显，需要整体重新粘贴。"
            />
            <Form.Item
              name="url"
              label="完整连接串"
              rules={editing ? [] : [{ required: true, message: '必须使用只读账号' }]}
            >
              <Input.TextArea
                rows={3}
                className="dcc-mono"
                autoComplete="off"
                placeholder={
                  editing
                    ? '留空保持原连接串，或粘贴新的完整连接串'
                    : 'postgres://readonly:****@host:5432/db'
                }
              />
            </Form.Item>
          </>
        )}

        <Row gutter={12}>
          <Col span={12}>
            <Form.Item name="maxConns" label="连接池上限" rules={[{ required: true }]}>
              <InputNumber min={1} max={50} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
          <Col span={12}>
            <Form.Item name="acquireTimeoutMs" label="获取连接超时（毫秒）" rules={[{ required: true }]}>
              <InputNumber min={100} max={60000} step={100} style={{ width: '100%' }} />
            </Form.Item>
          </Col>
        </Row>
        <Form.Item name="remark" label="备注">
          <Input.TextArea rows={2} maxLength={200} showCount />
        </Form.Item>
      </Form>
    </Modal>
  );
}
