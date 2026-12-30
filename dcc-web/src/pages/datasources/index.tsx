/**
 * # 数据源
 *
 * 连接信息按图形字段保存，连接串与密码加密落库、接口不回显；地址列展示
 * 主机/端口/库名，试连是验证「改完还能不能连上」的入口。启停直接在状态列切换。
 */

import { Pencil, Plus, Trash2 } from 'lucide-react';
import { Alert, App, Button, Card, Space, Switch, Tag, Typography, useAuditConfirm } from '@/components/ui/compat';
import { SearchInput } from '@/components/ui/primitives';
import { useState } from 'react';
import { datasourceApi } from '../../api/datasource';
import type { DatasourceKind, DccDatasourceVo } from '../../api/types';
import { DATASOURCE_KIND_LABEL, DATASOURCE_KIND_OPTIONS } from '../../dic';
import { SpecTable, specColumnFilterParams, type SpecColumn, type SpecSort } from '../../components/SpecTable';
import { columnValuesLoader } from '@/lib/crud-api';

const loadColumnValues = columnValuesLoader('/dcc/datasource');
import { orderByParam } from '../../lib/table-sort';
import type { ColumnFilterValues } from '../../components/crud/column-filter';
import { usePagedQuery } from '@/lib/usePagedQuery';
import {
  DatasourceFormModal,
  toDatasourceInput,
  toDatasourceTestDraft,
  type DatasourceFormValues,
} from './DatasourceForm';

import { listImportConfig } from "@/lib/list-import";

/** 列表导入：经 adm 代理走 IEH，逐行调用 `POST /dcc/datasource`（完整连接串方式）。 */
const importConfig = listImportConfig({
  prefix: "/dcc/datasource",
  title: "数据源",
  columns: [
    { label: "名称", field: "name", required: true },
    { label: "类型", field: "kind", kind: 1, required: true },
    { label: "完整连接串", field: "url", required: true },
    { label: "连接池上限", field: "maxConns", kind: 1, required: true },
    { label: "获取连接超时（毫秒）", field: "acquireTimeoutMs", kind: 1, required: true },
    { label: "备注", field: "remark" },
  ],
});

/** 地址列：SQLite 显示文件路径，其余显示 host:port/database */
function addressOf(record: DccDatasourceVo): string {
  if (record.kind === 3) return record.databaseName || '未填写文件';
  if (!record.host) return '旧版连接串';
  const port = record.port ? `:${record.port}` : '';
  const database = record.databaseName ? `/${record.databaseName}` : '';
  return `${record.host}${port}${database}`;
}

export default function DatasourcePage() {
  const { message } = App.useApp();
  const auditConfirm = useAuditConfirm();
  const [keyword, setKeyword] = useState('');
  /** 表头列筛选：与搜索框的关键字并存，参数一起随分页请求下发 */
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const page = usePagedQuery<DccDatasourceVo>(datasourceApi.page, {}, 10, 'dcc-datasources-page');
  const [editing, setEditing] = useState<DccDatasourceVo | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [testingDraft, setTestingDraft] = useState(false);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [toggleId, setToggleId] = useState<string | null>(null);
  /** 列头三态排序（服务端 `_orderBy`） */
  const [sorts, setSorts] = useState<SpecSort[]>([]);

  /**
   * 列声明要提到排序 / 筛选之前：这两个回调都要用它拼列筛选参数与可筛字段表。
   * 回调写成普通函数而不是 useCallback —— 依赖数组在渲染时求值会踩到 columns 的 TDZ。
   */
  const columns: SpecColumn<DccDatasourceVo>[] = [
    { title: '名称', dataIndex: 'name', filter: { required: true, placeholder: '包含匹配' } },
    {
      title: '类型',
      dataIndex: 'kind',
      width: 110,
      filter: {
        type: 'number',
        required: true,
        dbValues: true,
        field: 'kind',
        options: DATASOURCE_KIND_OPTIONS.map((option) => ({ value: String(option.value), label: option.label })),
      },
      render: (kind: DatasourceKind) => <Tag>{DATASOURCE_KIND_LABEL[kind]}</Tag>,
    },
    {
      title: '地址',
      width: 220,
      render: (_, record) => {
        const address = addressOf(record);
        return (
          <Typography.Text className="dcc-mono" ellipsis={{ tooltip: address }} style={{ fontSize: 12 }}>
            {address}
          </Typography.Text>
        );
      },
    },
    { title: '连接池', dataIndex: 'maxConns', width: 90, filter: { type: 'number', required: false, field: 'max_conns' } },
    {
      title: '状态',
      dataIndex: 'enabled',
      fixed: 'right',
      toggle: {},
      width: 100,
      filter: true,
      render: (enabled: boolean, record) => (
        <Switch
          checked={enabled}
          loading={toggleId === record.id}
          onChange={(next) => void toggleEnabled(record, next)}
        />
      ),
    },
    {
      title: '备注',
      dataIndex: 'remark',
      filter: { required: false, placeholder: '包含匹配' },
      render: (value?: string | null) => value || '—',
    },
    {
      title: '操作',
      width: 220,
      fixed: 'right',
      render: (_, record) => (
        <Space size={4}>
          <Button size="small" loading={testingId === record.id} onClick={() => void testConnection(record)}>试连</Button>
          <Button size="small" icon={<Pencil size={13} />} onClick={() => openEdit(record)} aria-label="编辑" title="编辑" />
          <Button size="small" danger icon={<Trash2 size={13} />} onClick={() => void auditConfirm({
            title: `删除数据源 ${record.name}？`,
            content: '引用它的检查项会执行失败。请输入审核口令确认删除。',
            okText: '删除',
            onOk: () => remove(record),
          }).catch((error) => message.error(error instanceof Error ? error.message : String(error)))} aria-label="删除" title="删除" />
        </Space>
      ),
    },
  ];

  const changeSort = (next: SpecSort[]) => {
    setSorts(next);
    page.search({
      _keyword: keyword.trim() || undefined,
      ...specColumnFilterParams(columns, columnFilters),
      _orderBy: next.length > 0 ? orderByParam(next, "") : undefined,
    });
  };

  /** 列筛选变化：只重发分页请求，不动搜索框 */
  const changeColumnFilters = (next: ColumnFilterValues) => {
    setColumnFilters(next);
    page.search({
      _keyword: keyword.trim() || undefined,
      ...specColumnFilterParams(columns, next),
      _orderBy: sorts.length > 0 ? orderByParam(sorts, "") : undefined,
    });
  };

  /** 关键字输入即查：输入停顿 350ms 自动提交（不用按回车），回车 / 清除立即提交。 */
  const applyKeyword = (value?: string) => {
    const next = (value ?? keyword).trim();
    setKeyword(next);
    page.search({
      _keyword: next || undefined,
      ...specColumnFilterParams(columns, columnFilters),
      _orderBy: sorts.length > 0 ? orderByParam(sorts, "") : undefined,
    });
  };

  const openCreate = () => {
    setEditing(null);
    setFormOpen(true);
  };

  const openEdit = (record: DccDatasourceVo) => {
    setEditing(record);
    setFormOpen(true);
  };

  const submit = async (values: DatasourceFormValues) => {
    const payload = toDatasourceInput(values, editing);
    setSubmitting(true);
    try {
      if (payload.add) {
        await datasourceApi.add(payload.add);
        message.success('数据源已新增');
      } else if (payload.modify) {
        await datasourceApi.modify(payload.modify);
        message.success('数据源已更新');
      }
      setFormOpen(false);
      page.reload();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const testDraft = async (values: DatasourceFormValues) => {
    setTestingDraft(true);
    try {
      const result = await datasourceApi.testDraft(toDatasourceTestDraft(values, editing));
      message.success(result || '连接正常');
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setTestingDraft(false);
    }
  };

  const testConnection = async (record: DccDatasourceVo) => {
    setTestingId(record.id);
    try {
      const result = await datasourceApi.testConnection(record.id);
      message.success(result || `${record.name} 连接正常`);
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setTestingId(null);
    }
  };

  const toggleEnabled = async (record: DccDatasourceVo, enabled: boolean) => {
    setToggleId(record.id);
    try {
      await datasourceApi.modify({ id: record.id, enabled });
      message.success(enabled ? '已启用，扫描会重新纳入该数据源' : '已停用，正在使用该数据源的检查项将不再扫描');
      page.reload();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setToggleId(null);
    }
  };

  const remove = async (record: DccDatasourceVo) => {
    try {
      await datasourceApi.remove(record.id);
      message.success('已删除');
      page.reload();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
    <Card
      className="dcc-card dcc-fill-card"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
      styles={{ body: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } }}
    >
      {page.error && <Alert type="error" showIcon message={page.error.message} style={{ marginBottom: 12 }} />}
      <div className="dcc-toolbar" style={{ marginBottom: 12 }}>
        <Space>
          <SearchInput
            placeholder="按名称搜索"
            className="w-[240px]"
            ariaLabel="按名称搜索数据源"
            value={keyword}
            onChange={setKeyword}
            onEnter={applyKeyword}
            onEscape={() => applyKeyword('')}
          />
        </Space>
        <Button type="primary" icon={<Plus />} onClick={openCreate}>新增数据源</Button>
      </div>

      <SpecTable<DccDatasourceVo>
        importConfig={importConfig}
        pageKey="dcc-datasources"
        rowKey="id"
        loading={page.loading}
        dataSource={page.data.list}
        onReload={page.reload}
        sorts={sorts}
        onSortsChange={changeSort}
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
        columns={columns}
        columnFilters={columnFilters}
        onColumnFiltersChange={changeColumnFilters}
        loadColumnValues={loadColumnValues}
        locale={{ emptyText: '还没有数据源；先加一个只读账号的连接' }}
      />

      <DatasourceFormModal
        open={formOpen}
        editing={editing}
        submitting={submitting}
        testing={testingDraft}
        onTest={testDraft}
        onCancel={() => setFormOpen(false)}
        onSubmit={(values) => void submit(values)}
      />
    </Card>
    </div>
  );
}
