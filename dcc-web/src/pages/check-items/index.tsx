/**
 * # 检查项
 *
 * 左侧是树形分组：选中父组按整棵子树筛，选中「未分组」只看没有 groupId 的项。
 * 状态不在检查项表里：列表按 `itemId` 关联 `check-state` 展示当前状态。
 * 四个动作：试跑（不落库）、立即执行、静默、编辑。
 */

import { ApartmentOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import {
  Alert,
  App,
  Button,
  Card,
  DatePicker,
  Descriptions,
  Empty,
  Form,
  Input,
  Space,
  Switch,
  Dropdown,
  Table,
  Tag,
  Tree,
  Typography,
} from 'antd';
import type { DataNode } from 'antd/es/tree';
import dayjs, { type Dayjs } from 'dayjs';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { checkGroupApi } from '../../api/check-group';
import { checkItemApi } from '../../api/check-item';
import type { QueryParams } from '../../api/client';
import { checkStateApi } from '../../api/check-state';
import { datasourceApi } from '../../api/datasource';
import type {
  DccCheckGroupTreeVo,
  DccCheckItemVo,
  DccCheckStateVo,
  DccCheckTestVo,
  DccDatasourceVo,
  DccScanConfigVo,
} from '../../api/types';
import { JsonView } from '../../components/JsonView';
import { StatusTag } from '../../components/StatusTag';
import {
  SEVERITY_COLOR,
  SEVERITY_LABEL,
  formatDurationMs,
  formatMs,
} from '../../dic';
import { usePaged } from '../../hooks/usePaged';
import { Modal } from '../../lib/federated-overlay';
import { CheckItemFormModal, toCheckItemInput, type CheckItemFormValues } from './CheckItemForm';

const UNGROUPED = '__ungrouped';

/** 把分组树拍平成 id -> 名称路径，列表里展示完整路径 */
function pathMap(list: DccCheckGroupTreeVo[], prefix: string[] = []): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const node of list) {
    const path = [...prefix, node.name];
    map.set(node.id, path);
    for (const [id, childPath] of pathMap(node.children, path)) map.set(id, childPath);
  }
  return map;
}

export default function CheckItemPage() {
  const { message, modal } = App.useApp();
  const [keywordInput, setKeywordInput] = useState('');
  const [keyword, setKeyword] = useState('');
  const [groupTree, setGroupTree] = useState<DccCheckGroupTreeVo[]>([]);
  const [selectedGroup, setSelectedGroup] = useState<string | null>(null);
  const fetchPage = useCallback(
    (params: QueryParams) =>
      checkItemApi.pageByGroup({
        treeCode: selectedGroup ?? undefined,
        keyword: keyword || undefined,
        pageNum: Number(params._page ?? 1),
        pageSize: Number(params._size ?? 10),
      }),
    [selectedGroup, keyword],
  );
  const page = usePaged<DccCheckItemVo>(fetchPage, {}, 10);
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
      setGroupTree(await checkGroupApi.tree());
    } catch {
      // 分组只是导航辅助，接口失败时退回「全部」即可
      setGroupTree([]);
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
      .page({ _page: 1, _size: 200 })
      .then((result) => setDatasources(result.list))
      .catch(() => setDatasources([]));
    checkItemApi
      .scanConfig()
      .then(setScanConfig)
      .catch(() => setScanConfig(null));
  }, [loadStates, loadGroups]);

  // 选中分组或提交关键字后重新分页；fetchPage 闭包已经拿到最新条件
  useEffect(() => {
    page.search({});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedGroup, keyword]);

  const groupPaths = useMemo(() => pathMap(groupTree), [groupTree]);
  const datasourceNames = useMemo(
    () => new Map(datasources.map((datasource) => [datasource.id, datasource.name])),
    [datasources],
  );
  const groupNameByCode = useMemo(() => {
    const map = new Map<string, string>();
    const walk = (list: DccCheckGroupTreeVo[]) => {
      for (const node of list) {
        map.set(node.treeCode, node.name);
        walk(node.children);
      }
    };
    walk(groupTree);
    return map;
  }, [groupTree]);

  const treeData = useMemo<DataNode[]>(() => {
    const build = (list: DccCheckGroupTreeVo[]): DataNode[] =>
      list.map((node) => ({
        key: node.treeCode,
        title: (
          <span className="dcc-tree-title">
            <span>{node.name}</span>
            <Tag bordered={false}>{node.totalItemCount}</Tag>
          </span>
        ),
        children: build(node.children),
      }));
    return [
      {
        key: '',
        title: <span className="dcc-tree-title"><span>全部检查项</span></span>,
        children: [
          {
            key: UNGROUPED,
            title: <span className="dcc-tree-title"><span>未分组</span></span>,
          },
          ...build(groupTree),
        ],
      },
    ];
  }, [groupTree]);

  const selectedLabel =
    selectedGroup === UNGROUPED
      ? '未分组'
      : selectedGroup
        ? groupNameByCode.get(selectedGroup) ?? '分组'
        : '全部检查项';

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
  const groupPathOf = (record: DccCheckItemVo) =>
    record.groupId ? groupPaths.get(record.groupId)?.join(' / ') ?? '—' : '未分组';

  const confirmRemove = (record: DccCheckItemVo) => {
    modal.confirm({
      title: `删除检查项 ${record.name}？`,
      content: '删除后停止上报，已有报警窗口到期自动销警。',
      okText: '删除',
      okButtonProps: { danger: true },
      onOk: () => remove(record),
    });
  };

  const moreMenu = (record: DccCheckItemVo) => ({
    items: [
      { key: 'test', label: '试跑（不落库）' },
      { key: 'silence', label: '静默' },
      { key: 'edit', label: '编辑' },
      { type: 'divider' as const },
      { key: 'delete', label: '删除', danger: true },
    ],
    onClick: ({ key }: { key: string }) => {
      if (key === 'test') void openTest(record);
      else if (key === 'silence') openSilence(record);
      else if (key === 'edit') openEdit(record);
      else if (key === 'delete') confirmRemove(record);
    },
  });

  return (
    <div className="dcc-split">
      <Card className="dcc-card dcc-group-panel" title="分组树" size="small">
        <Tree
          blockNode
          showLine
          defaultExpandAll
          treeData={treeData}
          selectedKeys={[selectedGroup ?? '']}
          onSelect={(keys) => {
            if (!keys.length) return;
            setSelectedGroup(keys[0] === '' ? null : String(keys[0]));
          }}
        />
        <div className="dcc-group-panel-footer">
          <Link to="/check-groups">
            <Button type="link" size="small" icon={<ApartmentOutlined />}>
              管理分组
            </Button>
          </Link>
        </div>
      </Card>

      <Card className="dcc-card">
        {page.error && <Alert type="error" showIcon message={page.error.message} style={{ marginBottom: 12 }} />}
        <div className="dcc-toolbar" style={{ marginBottom: 12 }}>
          <Space wrap>
            <Typography.Text strong>{selectedLabel}</Typography.Text>
            <Input.Search
              allowClear
              placeholder="按编码 / 名称搜索"
              style={{ width: 240 }}
              value={keywordInput}
              onChange={(event) => setKeywordInput(event.target.value)}
              onSearch={(value) => setKeyword(value.trim())}
            />
            <Button
              icon={<ReloadOutlined />}
              onClick={() => {
                page.reload();
                void loadStates();
                void loadGroups();
              }}
            >
              刷新
            </Button>
          </Space>
          <Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
            新增检查项
          </Button>
        </div>

        <Table<DccCheckItemVo>
          rowKey="id"
          loading={page.loading}
          dataSource={page.data.list}
          tableLayout="fixed"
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
            {
              title: '名称 / 编码',
              width: 170,
              render: (_, record) => (
                <Space direction="vertical" size={0} style={{ maxWidth: 155 }}>
                  <Typography.Text strong ellipsis={{ tooltip: record.name }}>{record.name}</Typography.Text>
                  <Typography.Text type="secondary" className="dcc-mono" copyable={{ text: record.code }} style={{ fontSize: 12 }}>
                    {record.code}
                  </Typography.Text>
                </Space>
              ),
            },
            {
              title: '分组路径',
              width: 110,
              render: (_, record) => <Typography.Text ellipsis={{ tooltip: groupPathOf(record) }}>{groupPathOf(record)}</Typography.Text>,
            },
            {
              title: '当前状态',
              width: 138,
              render: (_, record) => {
                const state = stateOf(record.id);
                if (!record.enabled) return <Tag>已停用</Tag>;
                if (!state) return <Tag color="default">未执行</Tag>;
                return (
                  <Space direction="vertical" size={2} style={{ maxWidth: 125 }}>
                    <Space size={6} wrap>
                      <StatusTag status={state.status} />
                      <Tag color={SEVERITY_COLOR[record.severity]} bordered={false}>{SEVERITY_LABEL[record.severity]}</Tag>
                    </Space>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }} ellipsis={{ tooltip: `${datasourceNames.get(record.datasourceId) ?? '数据源已删除'} · ${formatDurationMs(record.intervalMs)} · 下次 ${formatMs(state.nextCheckMs)}` }}>
                      {datasourceNames.get(record.datasourceId) ?? '数据源已删除'} · {formatDurationMs(record.intervalMs)} · 连续 {state.breachCount} 次
                    </Typography.Text>
                  </Space>
                );
              },
            },
            {
              title: '启用',
              dataIndex: 'enabled',
              width: 60,
              onHeaderCell: () => ({ style: { whiteSpace: 'nowrap' } }),
              render: (enabled: boolean, record) => (
                <Switch checked={enabled} loading={busyId === record.id} onChange={(next) => void toggleEnabled(record, next)} />
              ),
            },
            {
              title: '操作',
              width: 112,
              render: (_, record) => (
                <Space size={4}>
                  <Button size="small" loading={busyId === record.id} onClick={() => void runNow(record)}>执行</Button>
                  <Dropdown menu={moreMenu(record)} trigger={['click']}>
                    <Button size="small">更多</Button>
                  </Dropdown>
                </Space>
              ),
            },
          ]}
          locale={{ emptyText: <Empty description={selectedGroup ? '这个分组下还没有检查项' : '还没有检查项；先建一条只读 SQL 试试'} /> }}
        />
      </Card>

      <CheckItemFormModal
        open={formOpen}
        editing={editing}
        datasources={datasources}
        groupTree={groupTree}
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
            <Descriptions.Item label="SQL 结果行数">{testResult.rowCount}</Descriptions.Item>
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
    </div>
  );
}
