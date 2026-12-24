/**
 * # 运行记录
 *
 * 只读：每次真正执行 SQL 落一条。试跑不落库，所以这里看不到试跑记录。
 */

import { Alert, Card, Descriptions, Tag, Typography } from '@/components/ui/compat';
import { useEffect, useState } from 'react';
import { checkItemApi } from '../../api/check-item';
import { checkRunApi } from '../../api/check-run';
import type { DccCheckItemVo, DccCheckRunVo } from '../../api/types';
import { JsonView } from '@/components/ui/JsonView';
import { StatusTag } from '../../components/StatusTag';
import { STATUS_OPTIONS, formatDurationMs, formatMs } from '../../dic';
import { SpecTable, specColumnFilterParams, type SpecColumn, type SpecSort } from '../../components/SpecTable';
import { orderByParam } from '../../lib/table-sort';
import type { ColumnFilterValues } from '../../components/crud/column-filter';
import { usePagedQuery } from '@/lib/usePagedQuery';
import { activeRecords } from "@/lib/active";

export default function RunPage() {
  const [sorts, setSorts] = useState<SpecSort[]>([]);
  const page = usePagedQuery<DccCheckRunVo>(checkRunApi.page, {}, 20, 'dcc-runs-page');
  const [items, setItems] = useState<DccCheckItemVo[]>([]);
  /** 表头列筛选：检查项、结果两列各自可筛，参数随分页请求下发 */
  const [columnFilters, setColumnFilters] = useState<ColumnFilterValues>({});
  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);

  useEffect(() => {
    checkItemApi.list().then(setItems).catch(() => setItems([]));
  }, []);

  const itemName = (id: string) => items.find((item) => item.id === id)?.name ?? id;

  /**
   * 列声明要早于回调：排序与列筛选都要用它拼参数、算可筛字段。
   * 回调写成普通函数，避免 useCallback 依赖数组在渲染时求值踩到 columns 的 TDZ。
   */
  const columns: SpecColumn<DccCheckRunVo>[] = [
    {
      title: '检查项',
      dataIndex: 'itemId',
      width: 240,
      filter: {
        type: 'id',
        required: true,
        field: 'item_id',
        options: activeRecords(items).map((item) => ({ value: item.id, label: `${item.name}（${item.code}）` })),
      },
      render: (id: string) => itemName(id),
    },
    {
      title: '执行时间',
      dataIndex: 'checkMs',
      width: 180,
      filter: { type: 'datetime', required: true, field: 'check_ms' },
      render: (value: string) => formatMs(value),
    },
    {
      title: '结果',
      dataIndex: 'status',
      width: 110,
      filter: {
        type: 'number',
        required: true,
        field: 'status',
        options: STATUS_OPTIONS.map((option) => ({ value: String(option.value), label: option.label })),
      },
      render: (value) => <StatusTag status={value} />,
    },
    { title: '行数', dataIndex: 'rowCount', width: 90, filter: { type: 'number', required: false, field: 'row_count' } },
    {
      title: '耗时',
      dataIndex: 'durationMs',
      width: 100,
      filter: { type: 'number', required: false, field: 'duration_ms' },
      render: (value: number) => formatDurationMs(value),
    },
    {
      title: '错误',
      dataIndex: 'errorMsg',
      filter: { required: false, field: 'error_msg', placeholder: '包含匹配' },
      render: (value?: string | null) =>
        value ? <Typography.Text type="danger" ellipsis={{ tooltip: value }}>{value}</Typography.Text> : <Tag color="default">—</Tag>,
    },
  ];

  const applySort = (next: SpecSort[]) => {
    setSorts(next);
    page.search({
      _orderBy: next.length > 0 ? orderByParam(next, "") : undefined,
      ...specColumnFilterParams(columns, columnFilters),
    });
  };

  /** 列筛选变化：只重发分页请求 */
  const changeColumnFilters = (next: ColumnFilterValues) => {
    setColumnFilters(next);
    page.search({
      _orderBy: sorts.length > 0 ? orderByParam(sorts, "") : undefined,
      ...specColumnFilterParams(columns, next),
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
    <Card
      className="dcc-card dcc-fill-card"
      style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}
      styles={{ body: { flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' } }}
    >
      {page.error && <Alert type="error" showIcon message={page.error.message} style={{ marginBottom: 12 }} />}
      <SpecTable<DccCheckRunVo>
        pageKey="dcc-runs"
        rowKey="id"
        loading={page.loading}
        dataSource={page.data.list}
        minWidth={1100}
        onReload={page.reload}
        sorts={sorts}
        onSortsChange={applySort}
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
        expandable={{
          expandedRowKeys: expandedKeys,
          onExpandedRowsChange: (keys) => setExpandedKeys(keys.map(String)),
          expandedRowRender: (record) => (
            <Descriptions column={1} size="small" bordered>
              <Descriptions.Item label="实测值"><JsonView text={record.actualJson} /></Descriptions.Item>
              {record.sampleJson && <Descriptions.Item label="样本"><JsonView text={record.sampleJson} /></Descriptions.Item>}
              {record.errorMsg && <Descriptions.Item label="错误"><Typography.Text type="danger">{record.errorMsg}</Typography.Text></Descriptions.Item>}
            </Descriptions>
          ),
        }}
        columns={columns}
        columnFilters={columnFilters}
        onColumnFiltersChange={changeColumnFilters}
        locale={{ emptyText: '还没有运行记录；到点后由 jobx 触发扫描' }}
      />
    </Card>
    </div>
  );
}
