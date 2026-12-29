/**
 * # 概览（写死的固定首页）
 *
 * 面向数据检查业务：检查项健康度 + 最近运行 + 扫描计划。
 * 数字全部来自服务端聚合（`/dcc/check-item/overview`）与 `search/page` 计数，
 * 不在前端二次统计，避免「页面数字和列表条数对不上」。
 * 每个区块按自己的资源 GET 权限显隐，不再依赖任何首页配置。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import {
  AlertTriangle,
  CheckCircle2,
  Clock3,
  Database,
  ListChecks,
  PauseCircle,
  RefreshCw,
  XCircle,
} from 'lucide-react';
import {
  Button,
  EmptyState,
  Hint,
  PageHeader,
  Panel,
  StatCard,
  StatCardRow,
} from '@/components/ui/primitives';
import { SpecTable, type SpecColumn } from '@/components/SpecTable';
import { useAuth } from '@/auth/AuthContext';
import { checkItemApi } from '../api/check-item';
import { checkRunApi } from '../api/check-run';
import type { DccCheckItemVo, DccCheckRunVo, DccOverviewVo, DccScanConfigVo } from '../api/types';
import { StatusTag } from '../components/StatusTag';
import { formatDurationMs, formatMs } from '../dic';

const RECENT_SIZE = 8;

const EMPTY_OVERVIEW: DccOverviewVo = {
  itemTotal: '0',
  itemEnabled: '0',
  datasourceTotal: '0',
  normalCount: '0',
  breachedCount: '0',
  errorCount: '0',
  silencedCount: '0',
};

export default function Dashboard() {
  const navigate = useNavigate();
  const { authz, hasPerm } = useAuth();

  const canOverview = hasPerm('GET:/dcc/check-item/overview');
  const canItemList = hasPerm('GET:/dcc/check-item/list');
  const canScanConfig = hasPerm('GET:/dcc/check-item/scan-config');
  const canRuns = hasPerm('GET:/dcc/check-run/search/page');

  const [overview, setOverview] = useState<DccOverviewVo>(EMPTY_OVERVIEW);
  const [runs, setRuns] = useState<DccCheckRunVo[]>([]);
  const [items, setItems] = useState<DccCheckItemVo[]>([]);
  const [scanConfig, setScanConfig] = useState<DccScanConfigVo | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    if (!authz) return;
    let alive = true;
    setLoading(true);
    setError(null);
    const tasks: Array<Promise<unknown>> = [];
    if (canOverview) {
      tasks.push(checkItemApi.overview().then((value) => alive && setOverview(value)));
    }
    if (canRuns) {
      tasks.push(
        checkRunApi
          .page({ _page: 1, _size: RECENT_SIZE, _orderBy: 'check_ms:desc' })
          .then((page) => alive && setRuns(page.list)),
      );
    }
    if (canItemList) {
      tasks.push(checkItemApi.list().then((list) => alive && setItems(list)));
    }
    if (canScanConfig) {
      tasks.push(checkItemApi.scanConfig().then((value) => alive && setScanConfig(value)));
    }
    Promise.all(tasks)
      .catch((reason: unknown) => {
        if (alive) setError(reason instanceof Error ? reason.message : String(reason));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [authz, canOverview, canRuns, canItemList, canScanConfig]);

  useEffect(() => load(), [load]);

  const show = (value: string | number | undefined) => (loading ? '…' : (value ?? '--'));

  const itemNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of items) map.set(item.id, item.name);
    return map;
  }, [items]);

  const columns: SpecColumn<DccCheckRunVo>[] = [
    {
      title: '检查项',
      dataIndex: 'itemId',
      render: (id: string) => <span className="text-ink">{itemNameById.get(id) ?? id}</span>,
    },
    {
      title: '时间',
      dataIndex: 'checkMs',
      width: 170,
      render: (value: string) => (
        <span className="tnum whitespace-nowrap text-ink-soft">{formatMs(value)}</span>
      ),
    },
    {
      title: '结果',
      dataIndex: 'status',
      width: 120,
      render: (status) => <StatusTag status={status} />,
    },
    {
      title: '行数',
      dataIndex: 'rowCount',
      width: 80,
      render: (value: number) => <span className="tnum">{value}</span>,
    },
    {
      title: '耗时',
      dataIndex: 'durationMs',
      width: 90,
      render: (value: number) => <span className="tnum">{formatDurationMs(value)}</span>,
    },
    {
      title: '错误',
      dataIndex: 'errorMsg',
      ellipsis: true,
      render: (value?: string | null) =>
        value ? (
          <span className="text-danger" title={value}>
            {value}
          </span>
        ) : (
          <span className="text-muted">无</span>
        ),
    },
  ];

  const hasAnything = canOverview || canRuns || canItemList || canScanConfig;

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="检查总览"
        subtitle="数据检查的检查项健康度、最近运行与扫描计划。计数来自服务端聚合，静默检查项照常执行但不触发报警。"
        actions={
          <Button
            variant="secondary"
            size="md"
            loading={loading}
            icon={<RefreshCw size={14} />}
            onClick={load}
          >
            刷新
          </Button>
        }
      />

      {error && (
        <Hint tone="danger">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>概览加载失败：{error}</span>
            <Button size="xs" variant="secondary" onClick={load}>
              重试
            </Button>
          </div>
        </Hint>
      )}

      {canOverview && (
        <StatCardRow storageKey="dcc-dashboard-overview" title="检查概览">
          <StatCard
            label="检查项总数"
            value={show(overview.itemTotal)}
            suffix="个"
            icon={<ListChecks />}
            footer={`启用 ${overview.itemEnabled} 个 · 点击进入检查项`}
            onPress={() => navigate('/check-items')}
          />
          <StatCard
            label="正常"
            value={show(overview.normalCount)}
            suffix="个"
            icon={<CheckCircle2 />}
            accent="success"
            footer="最近一次检查符合预期"
          />
          <StatCard
            label="不符合预期"
            value={show(overview.breachedCount)}
            suffix="个"
            icon={<AlertTriangle />}
            accent="danger"
            footer="点击查看运行记录"
            onPress={() => navigate('/runs')}
          />
          <StatCard
            label="执行失败"
            value={show(overview.errorCount)}
            suffix="个"
            icon={<XCircle />}
            accent="warn"
            footer="SQL / 连接等执行失败；点击查看运行记录"
            onPress={() => navigate('/runs')}
          />
          <StatCard
            label="静默中"
            value={show(overview.silencedCount)}
            suffix="个"
            icon={<PauseCircle />}
            footer="静默期间照常执行，不触发报警"
          />
          <StatCard
            label="数据源"
            value={show(overview.datasourceTotal)}
            suffix="个"
            icon={<Database />}
            footer="点击进入数据源管理"
            onPress={() => navigate('/datasources')}
          />
        </StatCardRow>
      )}

      <div className={canRuns && canScanConfig ? 'grid gap-4 xl:grid-cols-3' : 'grid gap-4'}>
        {canRuns && (
          <Panel
            className={canScanConfig ? 'xl:col-span-2' : undefined}
            title="最近运行"
            description="按检查时间倒序，最多显示最近 8 条；完整筛选到运行记录。"
            actions={
              <Link to="/runs" className="text-[12px] font-medium text-accent hover:underline">
                全部运行记录
              </Link>
            }
          >
            <SpecTable<DccCheckRunVo>
              pageKey="dcc-dashboard-runs"
              fill={false}
              seq={false}
              sortable={false}
              autoSelect={false}
              autoExport={false}
              tools={['refresh']}
              rowKey="id"
              pagination={false}
              loading={loading}
              onReload={load}
              dataSource={runs}
              columns={columns}
              locale={{
                emptyText: (
                  <EmptyState
                    title="还没有运行记录"
                    description="检查项到点后由 jobx 触发，运行结果会出现在这里。"
                  />
                ),
              }}
            />
          </Panel>
        )}

        {canScanConfig && (
          <Panel title="扫描计划" description="由 jobx 按全局 tick 调度检查项。">
            {scanConfig ? (
              <dl className="grid grid-cols-2 gap-x-3 gap-y-2.5 text-[12.5px]">
                <div className="col-span-2">
                  <dt className="text-[11.5px] text-muted">调度任务</dt>
                  <dd className="mt-0.5 font-mono text-[12px] break-all text-ink">
                    {scanConfig.jobName || '--'}
                  </dd>
                </div>
                <div>
                  <dt className="text-[11.5px] text-muted">执行器</dt>
                  <dd className="mt-0.5 text-ink">{scanConfig.executorCode || '--'}</dd>
                </div>
                <div>
                  <dt className="text-[11.5px] text-muted">并发度</dt>
                  <dd className="mt-0.5 tnum text-ink">{scanConfig.concurrency}</dd>
                </div>
                <div>
                  <dt className="text-[11.5px] text-muted">全局 tick</dt>
                  <dd className="mt-0.5 inline-flex items-center gap-1 tnum text-ink">
                    <Clock3 size={13} className="text-muted" />
                    {formatDurationMs(Number(scanConfig.tickMs))}
                  </dd>
                </div>
                <div className="col-span-2 rounded-lg bg-sunken px-3 py-2 text-[12px] leading-relaxed text-muted">
                  检查项到点后由 jobx 触发；修改调度周期请到 jobx 的调度任务里调整。
                </div>
              </dl>
            ) : (
              <EmptyState title="没有扫描配置" description="没有取到 jobx 扫描计划配置，检查项不会被自动触发。" />
            )}
          </Panel>
        )}
      </div>

      {!hasAnything && (
        <Panel>
          <EmptyState
            title="当前账号没有可展示的检查数据"
            description="概览按角色权限显隐区块；请联系管理员分配检查项、数据源或运行记录查询权限。"
          />
        </Panel>
      )}
    </div>
  );
}