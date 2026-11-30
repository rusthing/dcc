/**
 * # 检查项
 *
 * 状态不在检查项表里：列表按 `itemId` 关联 `check-state` 展示当前状态。
 * 四个动作：试跑（不落库）、立即执行、静默、编辑。
 */

import { PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Card,
  DatePicker,
  Descriptions,
  Form,
  Input,
  Modal,
  Popconfirm,
  Space,
  Switch,
  Table,
  Tabs,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { useCallback, useEffect, useState } from 'react';
import { checkItemApi } from '../../api/check-item';
import { checkStateApi } from '../../api/check-state';
import { datasourceApi } from '../../api/datasource';
import type {
  CheckSeverity,
  ExpectKind,
  DccCheckItemVo,
  DccCheckStateVo,
  DccCheckTestVo,
  DccDatasourceVo,
  DccScanConfigVo,
} from '../../api/types';
import { JsonView } from '../../components/JsonView';
import { StatusTag } from '../../components/StatusTag';
import {
  EXPECT_KIND_LABEL,
  SEVERITY_COLOR,
  SEVERITY_LABEL,
  formatDurationMs,
  formatMs,
} from '../../dic';
import { usePaged } from '../../hooks/usePaged';
import { CheckItemFormModal, toCheckItemInput, type CheckItemFormValues } from './CheckItemForm';

export default function CheckItemPage() {
  const { message } = App.useApp();
  const [keyword, setKeyword] = useState('');
  const [groupName, setGroupName] = useState('');
  const [groups, setGroups] = useState<string[]>([]);
  const page = usePaged<DccCheckItemVo>(checkItemApi.page, {}, 10);
  const [states, setStates] = useState<Record<string, DccCheckStateVo>>({});
  const [datasources, setDatasources] = useState<DccDatasourceVo[]>([]);
  const [scanConfig, setScanConfig] = useState<DccScanConfigVo | null>(null);
  const [editing, setEditing] = useState<DccCheckItemVo | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  const [testTarget, setTestTarget] = useState<DccCheckItemVo | null>(null);
  const [testResult, setTestResult] = useState<DccCheckTestVo | null>(null);
  const [testing, setTesting] = useState(false);

  const [silenceTarget, setSilenceTarget] = useState<DccCheckItemVo | null>(null);
  const [silenceUntil, setSilenceUntil] = useState<Dayjs | null>(null);

  const loadGroups = useCallback(async () => {
    try {
      setGroups(await checkItemApi.groups());
    } catch {
      // 分组只是导航辅助，接口失败时退回「全部」即可
      setGroups([]);
    }
  }, []);

  const loadStates = useCallback(async () => {
    try {
      const list = await checkStateApi.list();
      const map: Record<string, DccCheckStateVo> = {};
      for (const state of list) map[state.itemId] = state;
      setStates(map);
    } catch {
      // 状态接口失败不影响列表本身；状态列显示「未执行」即可
    }
  }, []);

  useEffect(() => {
    void loadStates();
    void loadGroups();
    datasourceApi
      .page({ _page: 1, _size: 200, enabled: true })
      .then((result) => setDatasources(result.list))
      .catch(() => setDatasources([]));
    checkItemApi
      .scanConfig()
      .then(setScanConfig)
      .catch(() => setScanConfig(null));
  }, [loadStates]);

  const openCreate = () => {
    setEditing(null);
    setFormOpen(true);
  };

  const openEdit = (record: DccCheckItemVo) => {
    setEditing(record);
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

  return (
    <Card className="dcc-card">
      {page.error && <Alert type="error" showIcon message={page.error.message} style={{ marginBottom: 12 }} />}
      <div className="dcc-toolbar" style={{ marginBottom: 12 }}>
        <Space wrap>
          <Input.Search
            allowClear
            placeholder="按编码 / 名称搜索"
            style={{ width: 220 }}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            onSearch={(value) => page.search({ _keyword: value.trim() || undefined, groupName: groupName || undefined })}
          />
          <Button icon={<ReloadOutlined />} onClick={() => { page.reload(); void loadStates(); }}>刷新</Button>
        </Space>
        <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>新增检查项</Button>
      </div>

      {groups.length > 0 && (
        <Tabs
          activeKey={groupName}
          onChange={(key) => {
            setGroupName(key);
            page.search({ _keyword: keyword.trim() || undefined, groupName: key || undefined });
          }}
          items={[
            { key: '', label: '全部' },
            ...groups.map((group) => ({ key: group, label: group })),
          ]}
        />
      )}

      <Table<DccCheckItemVo>
        rowKey="id"
        loading={page.loading}
        dataSource={page.data.list}
        scroll={{ x: 1420 }}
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
        columns={[
          { title: '编码', dataIndex: 'code', width: 150, fixed: 'left', render: (value: string) => <Typography.Text className="dcc-mono" copyable>{value}</Typography.Text> },
          { title: '名称', dataIndex: 'name', width: 180, render: (value: string) => <Typography.Text ellipsis={{ tooltip: value }}>{value}</Typography.Text> },
          { title: '数据源', dataIndex: 'datasourceCode', width: 150, render: (value: string) => <Typography.Text className="dcc-mono">{value}</Typography.Text> },
          { title: '判据', dataIndex: 'expectKind', width: 110, render: (kind: ExpectKind) => EXPECT_KIND_LABEL[kind] },
          { title: '严重程度', dataIndex: 'severity', width: 100, render: (value: CheckSeverity) => <Tag color={SEVERITY_COLOR[value]}>{SEVERITY_LABEL[value]}</Tag> },
          {
            title: '当前状态',
            width: 150,
            render: (_, record) => {
              const state = stateOf(record.id);
              if (!record.enabled) return <Tag>已停用</Tag>;
              if (!state) return <Tag color="default">未执行</Tag>;
              return (
                <Space direction="vertical" size={0}>
                  <StatusTag status={state.status} />
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    连续 {state.breachCount} 次 · 上次 {formatMs(state.lastRunMs)}
                  </Typography.Text>
                </Space>
              );
            },
          },
          { title: '周期', dataIndex: 'intervalMs', width: 100, render: (value: string) => formatDurationMs(value) },
          {
            title: '下次执行',
            width: 170,
            render: (_, record) => (record.enabled ? formatMs(stateOf(record.id)?.nextCheckMs) : '—'),
          },
          {
            title: '启用',
            dataIndex: 'enabled',
            width: 70,
            render: (enabled: boolean, record) => (
              <Switch checked={enabled} loading={busyId === record.id} onChange={(next) => void toggleEnabled(record, next)} />
            ),
          },
          {
            title: '操作',
            width: 290,
            fixed: 'right',
            render: (_, record) => (
              <Space size={4} wrap>
                <Tooltip title="用已保存配置跑一次，不落库、不报警">
                  <Button size="small" onClick={() => void openTest(record)}>试跑</Button>
                </Tooltip>
                <Button size="small" loading={busyId === record.id} onClick={() => void runNow(record)}>执行</Button>
                <Button size="small" onClick={() => openSilence(record)}>静默</Button>
                <Button size="small" onClick={() => openEdit(record)}>编辑</Button>
                <Popconfirm title={`删除检查项 ${record.name}？`} description="删除后停止上报，报警窗口到期自动销警" onConfirm={() => void remove(record)}>
                  <Button size="small" danger>删除</Button>
                </Popconfirm>
              </Space>
            ),
          },
        ]}
        locale={{ emptyText: '还没有检查项；先建一条只读 SQL 试试' }}
      />

      <CheckItemFormModal
        open={formOpen}
        editing={editing}
        datasources={datasources}
        groups={groups}
        tickMs={Number(scanConfig?.tickMs ?? 30000) || 30000}
        submitting={submitting}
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
            <Descriptions.Item label="行数">{testResult.rowCount}</Descriptions.Item>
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
        destroyOnHidden
      >
        <Form layout="vertical">
          <Form.Item label="静默到" extra="到点前报警只落库不通知；恢复语义不变，窗口到期仍会自动销警">
            <DatePicker
              showTime
              style={{ width: '100%' }}
              value={silenceUntil}
              disabledDate={(current) => current && current < dayjs().startOf('day')}
              onChange={(value) => setSilenceUntil(value)}
            />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  );
}
