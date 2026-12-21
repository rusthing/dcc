/**
 * # 概览
 *
 * 数字全部来自服务端聚合（`/dcc/check-item/overview`），不在前端二次统计，
 * 避免「页面数字和列表条数对不上」。
 */

import { AlertTriangle, Bell, CheckCircle2, Database, PauseCircle } from 'lucide-react';
import { Alert, Card, Col, Row, Statistic, Tag, Typography } from '@/components/ui/compat';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { checkItemApi } from '../api/check-item';
import { SpecTable } from '../components/SpecTable';
import { checkRunApi } from '../api/check-run';
import type { DccCheckItemVo, DccCheckRunVo, DccOverviewVo } from '../api/types';
import { StatusTag } from '../components/StatusTag';
import { formatDurationMs, formatMs } from '../dic';

const EMPTY: DccOverviewVo = {
  itemTotal: '0',
  itemEnabled: '0',
  datasourceTotal: '0',
  normalCount: '0',
  breachedCount: '0',
  errorCount: '0',
  silencedCount: '0',
};

export default function Dashboard() {
  const [overview, setOverview] = useState<DccOverviewVo>(EMPTY);
  const [runs, setRuns] = useState<DccCheckRunVo[]>([]);
  const [items, setItems] = useState<DccCheckItemVo[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([checkItemApi.overview(), checkRunApi.page({ _page: 1, _size: 8 }), checkItemApi.list()])
      .then(([counts, page, list]) => {
        if (!alive) return;
        setOverview(counts);
        setRuns(page.list);
        setItems(list);
      })
      .catch((reason: unknown) => {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const itemName = (id: string) => items.find((item) => item.id === id)?.name ?? id;

  return (
    <>
      {error && <Alert type="error" showIcon message={error} className="dcc-card" />}

      <Row gutter={[12, 12]} className="dcc-card">
        <Col xs={12} md={6} span={6}><Card loading={loading}><Statistic title="检查项总数" value={overview.itemTotal} prefix={<Database />} /></Card></Col>
        <Col xs={12} md={6} span={6}><Card loading={loading}><Statistic title="启用中" value={overview.itemEnabled} prefix={<CheckCircle2 />} /></Card></Col>
        <Col xs={12} md={6} span={6}><Card loading={loading}><Statistic title="静默中" value={overview.silencedCount} prefix={<PauseCircle />} /></Card></Col>
        <Col xs={12} md={6} span={6}><Card loading={loading}><Statistic title="数据源" value={overview.datasourceTotal} prefix={<Database />} /></Card></Col>
        <Col xs={12} md={8} span={8}><Card loading={loading}><Statistic title="正常" value={overview.normalCount} valueStyle={{ color: '#389e0d' }} prefix={<CheckCircle2 />} /></Card></Col>
        <Col xs={12} md={8} span={8}><Card loading={loading}><Statistic title="不符合预期" value={overview.breachedCount} valueStyle={{ color: '#d4380d' }} prefix={<AlertTriangle />} /></Card></Col>
        <Col xs={12} md={8} span={8}><Card loading={loading}><Statistic title="执行失败" value={overview.errorCount} valueStyle={{ color: '#cf1322' }} prefix={<Bell />} /></Card></Col>
      </Row>

      <Card
        className="dcc-card"
        title="最近运行"
        extra={<Link to="/runs">全部记录</Link>}
        loading={loading}
      >
        <SpecTable<DccCheckRunVo>
          pageKey="dcc-dashboard-runs"
          fill={false}
          seq={false}
          tools={["refresh"]}
          rowKey="id"
          pagination={false}
          dataSource={runs}
          locale={{ emptyText: '还没有运行记录；检查项到点后由 jobx 触发' }}
          columns={[
            { title: '检查项', dataIndex: 'itemId', render: (id: string) => itemName(id) },
            { title: '时间', dataIndex: 'checkMs', width: 170, render: (value: string) => formatMs(value) },
            { title: '结果', dataIndex: 'status', width: 110, render: (status) => <StatusTag status={status} /> },
            { title: '行数', dataIndex: 'rowCount', width: 80 },
            { title: '耗时', dataIndex: 'durationMs', width: 90, render: (value: number) => formatDurationMs(value) },
            {
              title: '错误',
              dataIndex: 'errorMsg',
              width: 240,
              render: (value?: string | null) =>
                value ? <Typography.Text type="danger" ellipsis={{ tooltip: value }}>{value}</Typography.Text> : <Tag color="default">无</Tag>,
            },
          ]}
        />
      </Card>
    </>
  );
}
