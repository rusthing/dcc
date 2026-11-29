/**
 * # 运行记录
 *
 * 只读：每次真正执行 SQL 落一条。试跑不落库，所以这里看不到试跑记录。
 */

import { ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Descriptions, Select, Space, Table, Tag, Typography } from 'antd';
import { useEffect, useState } from 'react';
import { checkItemApi } from '../../api/check-item';
import { checkRunApi } from '../../api/check-run';
import type { CheckStatus, DccCheckItemVo, DccCheckRunVo } from '../../api/types';
import { JsonView } from '../../components/JsonView';
import { StatusTag } from '../../components/StatusTag';
import { STATUS_OPTIONS, formatDurationMs, formatMs } from '../../dic';
import { usePaged } from '../../hooks/usePaged';

export default function RunPage() {
  const page = usePaged<DccCheckRunVo>(checkRunApi.page, {}, 20);
  const [items, setItems] = useState<DccCheckItemVo[]>([]);
  const [itemId, setItemId] = useState<string | undefined>();
  const [status, setStatus] = useState<CheckStatus | undefined>();

  useEffect(() => {
    checkItemApi.list().then(setItems).catch(() => setItems([]));
  }, []);

  const itemName = (id: string) => items.find((item) => item.id === id)?.name ?? id;

  const applyFilters = (nextItemId?: string, nextStatus?: CheckStatus) => {
    page.search({ itemId: nextItemId, status: nextStatus });
  };

  return (
    <Card className="dcc-card">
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
          <Button icon={<ReloadOutlined />} onClick={page.reload}>刷新</Button>
        </Space>
      </div>

      <Table<DccCheckRunVo>
        rowKey="id"
        loading={page.loading}
        dataSource={page.data.list}
        scroll={{ x: 1100 }}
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
  );
}
