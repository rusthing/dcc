/**
 * # 运行记录
 *
 * 只读：每次真正执行 SQL 落一条。试跑不落库，所以这里看不到试跑记录。
 */

import { Alert, Card, Descriptions, Select, Space, Tag, Typography } from '@/components/ui/compat';
import { useEffect, useState } from 'react';
import { checkItemApi } from '../../api/check-item';
import { checkRunApi } from '../../api/check-run';
import type { CheckStatus, DccCheckItemVo, DccCheckRunVo } from '../../api/types';
import { JsonView } from '../../components/JsonView';
import { StatusTag } from '../../components/StatusTag';
import { STATUS_OPTIONS, formatDurationMs, formatMs } from '../../dic';
import { SpecTable, type SpecSort } from '../../components/SpecTable';
import { usePaged } from '../../hooks/usePaged';

export default function RunPage() {
  const [sort, setSort] = useState<SpecSort | null>(null);
  const page = usePaged<DccCheckRunVo>(checkRunApi.page, {}, 20);
  const [items, setItems] = useState<DccCheckItemVo[]>([]);
  const [itemId, setItemId] = useState<string | undefined>();
  const [status, setStatus] = useState<CheckStatus | undefined>();
  const [expandedKeys, setExpandedKeys] = useState<string[]>([]);

  useEffect(() => {
    checkItemApi.list().then(setItems).catch(() => setItems([]));
  }, []);

  const itemName = (id: string) => items.find((item) => item.id === id)?.name ?? id;

  const applyFilters = (nextItemId?: string, nextStatus?: CheckStatus) => {
    page.search({ itemId: nextItemId, status: nextStatus });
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
        <Space wrap>
          <Select
            allowClear
            showSearch
            placeholder="全部检查项"
            style={{ width: 240 }}
            optionFilterProp="label"
            options={items.map((item) => ({ value: item.id, label: `${item.name}（${item.code}）` }))}
            value={itemId}
            onChange={(value) => {
              setItemId(value);
              applyFilters(value, status);
            }}
          />
          <Select
            allowClear
            placeholder="全部状态"
            style={{ width: 140 }}
            options={STATUS_OPTIONS}
            value={status}
            onChange={(value) => {
              setStatus(value);
              applyFilters(itemId, value);
            }}
          />
        </Space>
      </div>

      <SpecTable<DccCheckRunVo>
        pageKey="dcc-runs"
        rowKey="id"
        loading={page.loading}
        dataSource={page.data.list}
        minWidth={1100}
        onReload={page.reload}
        sort={sort}
        onSortChange={(next) => {
          setSort(next);
          page.search({ ...page.filters, _orderBy: next ? `${next.field}:${next.dir}` : undefined });
        }}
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
        columns={[
          { title: '检查项', dataIndex: 'itemId', width: 240, render: (id: string) => itemName(id) },
          { title: '执行时间', dataIndex: 'checkMs', width: 180, render: (value: string) => formatMs(value) },
          { title: '结果', dataIndex: 'status', width: 110, render: (value) => <StatusTag status={value} /> },
          { title: '行数', dataIndex: 'rowCount', width: 90 },
          { title: '耗时', dataIndex: 'durationMs', width: 100, render: (value: number) => formatDurationMs(value) },
          {
            title: '错误',
            dataIndex: 'errorMsg',
            render: (value?: string | null) =>
              value ? <Typography.Text type="danger" ellipsis={{ tooltip: value }}>{value}</Typography.Text> : <Tag color="default">—</Tag>,
          },
        ]}
        locale={{ emptyText: '还没有运行记录；到点后由 jobx 触发扫描' }}
      />
    </Card>
    </div>
  );
}
