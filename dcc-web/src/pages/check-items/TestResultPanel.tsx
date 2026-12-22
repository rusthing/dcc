/**
 * # 草稿试跑结果
 *
 * 把服务端判定时生成的指标和样本翻译成人话；原始 JSON 只放在高级详情里。
 * 这里只负责展示，不提供状态开关，也不参与试跑配置。
 */
import { Alert, Collapse, Descriptions, Space, Tag, Typography } from '@/components/ui/compat';
import { SpecTable, type SpecColumn } from '@/components/SpecTable';

import dayjs from "@/lib/dayjs";
import type { ReactNode } from 'react';
import type { DccCheckTestVo, ExpectKind } from '../../api/types';
import { JsonView } from '@/components/ui/JsonView';
import { StatusTag } from '../../components/StatusTag';
import { EXPECT_KIND_LABEL, TIME_FORMAT_LABEL, formatDurationMs } from '../../dic';
import { describeRule, type RuleFormValues } from './rule';

type SampleRow = Record<string, unknown>;

type JsonParseResult =
  | { state: 'empty' }
  | { state: 'ok'; value: unknown }
  | { state: 'invalid' };

interface MetricItem {
  key: string;
  label: string;
  children: ReactNode;
  span?: number;
}

const FIELD_LABELS: Record<string, string> = {
  value: '实测值',
  rowCount: '结果行数',
  lastMs: '最新数据时间',
  ageMs: '数据年龄',
  maxAgeMs: '最大年龄',
  actualCount: '实际 key 数',
  expectedCount: '期望 key 数',
  missingCount: '缺失 key 数',
  extraCount: '多余 key 数',
  min: '下限',
  max: '上限',
  expected: '期望值',
  timeFormat: '时间戳单位',
};

const FIELD_ORDER = [
  'value',
  'rowCount',
  'lastMs',
  'ageMs',
  'maxAgeMs',
  'timeFormat',
  'actualCount',
  'expectedCount',
  'missingCount',
  'extraCount',
  'min',
  'max',
  'expected',
];

const LONG_FIELDS = new Set(['value', 'lastMs', 'expected']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasOwn(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key);
}

function parseJson(raw: string | null | undefined): JsonParseResult {
  if (raw === null || raw === undefined || raw.trim() === '') return { state: 'empty' };
  try {
    return { state: 'ok', value: JSON.parse(raw) as unknown };
  } catch {
    return { state: 'invalid' };
  }
}

/** 复杂值保持紧凑 JSON；样本表格里不展开成多层卡片。 */
function compactText(value: unknown): string {
  if (value === null) return 'NULL';
  if (value === undefined) return '—';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function scalarNode(value: unknown): ReactNode {
  if (value === null) return <Typography.Text type="secondary">NULL</Typography.Text>;
  if (value === undefined) return '—';
  if (value === '') {
    return <Typography.Text type="secondary">（空字符串）</Typography.Text>;
  }
  if (isRecord(value) || Array.isArray(value)) {
    return (
      <span style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace' }}>
        {compactText(value)}
      </span>
    );
  }
  return compactText(value);
}

function finiteNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value.trim());
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function decimalText(value: number): string {
  return String(Number(value.toFixed(1)));
}

function durationText(ms: number): string {
  const sign = ms < 0 ? '-' : '';
  const abs = Math.abs(ms);
  if (abs < 1000) return `${sign}${decimalText(abs)} ms`;
  if (abs < 60_000) return `${sign}${decimalText(abs / 1000)} 秒`;
  if (abs < 3_600_000) return `${sign}${decimalText(abs / 60_000)} 分钟`;
  if (abs < 86_400_000) return `${sign}${decimalText(abs / 3_600_000)} 小时`;
  return `${sign}${decimalText(abs / 86_400_000)} 天`;
}

function durationNode(value: unknown, negativeIsClockSkew = false): ReactNode {
  if (value === null) return <Typography.Text type="secondary">NULL</Typography.Text>;
  if (value === undefined || value === '') return '—';
  const ms = finiteNumber(value);
  if (ms === null) {
    return <Typography.Text type="warning">无效值（原始值：{compactText(value)}）</Typography.Text>;
  }
  if (ms < 0 && !negativeIsClockSkew) {
    return <Typography.Text type="warning">无效，不能为负数（原始值：{compactText(value)}）</Typography.Text>;
  }
  const human = durationText(ms);
  const exact = `${compactText(value)} ms`;
  return (
    <span>
      {ms < 0 && negativeIsClockSkew ? `时钟偏差 ${durationText(Math.abs(ms))}` : human}
      {human !== exact && (
        <Typography.Text type="secondary">（{exact}）</Typography.Text>
      )}
    </span>
  );
}

function timestampNode(value: unknown): ReactNode {
  if (value === null) {
    return <Typography.Text type="secondary">NULL（无记录或时间为空）</Typography.Text>;
  }
  if (value === undefined || value === '') return '—';
  const ms = finiteNumber(value);
  if (
    ms === null ||
    Math.abs(ms) > 8_640_000_000_000_000 ||
    !dayjs(ms).isValid()
  ) {
    return (
      <Typography.Text type="warning">
        无效时间戳，原始值：{compactText(value)}
      </Typography.Text>
    );
  }
  return (
    <span>
      {dayjs(ms).format('YYYY-MM-DD HH:mm:ss.SSS')}
      <Typography.Text type="secondary">（原始值：{compactText(value)}）</Typography.Text>
    </span>
  );
}

function timeFormatNode(value: unknown): ReactNode {
  if (value === 'epochMs' || value === 'epoch_ms') return TIME_FORMAT_LABEL.epochMs;
  if (value === 'epochSec' || value === 'epoch_sec') return TIME_FORMAT_LABEL.epochSec;
  return scalarNode(value);
}

function buildMetricItems(actual: SampleRow, kind: ExpectKind): MetricItem[] {
  const keys = [
    ...FIELD_ORDER.filter((key) => hasOwn(actual, key)),
    ...Object.keys(actual).filter((key) => !FIELD_LABELS[key]),
  ];
  return keys.map((key) => {
    const value = actual[key];
    let children: ReactNode;
    switch (key) {
      case 'lastMs':
        children = timestampNode(value);
        break;
      case 'ageMs':
        children = durationNode(value, true);
        break;
      case 'maxAgeMs':
        children = durationNode(value);
        break;
      case 'timeFormat':
        children = timeFormatNode(value);
        break;
      case 'min':
      case 'max':
        children = value === null ? '未设置' : scalarNode(value);
        break;
      default:
        children = scalarNode(value);
    }
    return {
      key,
      label:
        key === 'rowCount' && kind === 1
          ? '计数结果'
          : FIELD_LABELS[key] ?? key,
      children,
      span: LONG_FIELDS.has(key) || (!FIELD_LABELS[key] && isRecord(value)) ? 2 : 1,
    };
  });
}

function shapeAdvice(kind: ExpectKind): string {
  switch (kind) {
    case 0:
      return '“不应存在”可返回多行多列明细；请检查结果集字段能否被驱动读取，并确认 SQL 确实只查询异常数据。';
    case 1:
      return '计数区间要求 SQL 恰好返回一行一列整数计数；请用 count(*) 等聚合收敛结果，不能返回多行或多列。';
    case 3:
      return '数据新鲜度要求 SQL 恰好返回一行一列时间值；请用最新一条记录或 max(时间字段) 收敛结果。无记录或 NULL 属于数据断流。';
    case 4:
      return '结果集一致要求实际 SQL 与期望 key SQL 都只返回一列 key；请去掉多余列，并确认两侧 key 粒度一致（集合比较会忽略顺序和重复项）。';
    default:
      return `${EXPECT_KIND_LABEL[kind]}要求 SQL 恰好返回一行一列；请收敛为单个值并去掉多余行、多余列。`;
  }
}

/** 根据常见数据库/驱动错误给出下一步，不吞掉原始错误。 */
function errorAdvice(errorMsg: string, kind: ExpectKind): string[] {
  const advice: string[] = [];
  const add = (condition: boolean, text: string) => {
    if (condition && !advice.includes(text)) advice.push(text);
  };

  add(
    /一行一列|列数|行数|column count|row count|single row|single column|too many (?:rows|columns)/i.test(
      errorMsg,
    ),
    shapeAdvice(kind),
  );
  add(
    /时间戳|整数|epoch|timestamp|bigint|integer|numeric value|parse.*i64|overflow|溢出/i.test(
      errorMsg,
    ),
    '检查第一列是否为整数 epoch 时间，并与判定条件选择的“毫秒时间戳 / 秒时间戳”一致；如果 SQL 返回日期时间，请先按目标数据库语法转换成 epoch。计数 SQL 也必须能转成整数。',
  );
  add(
    /连接|超时|timeout|timed out|connect|connection|network|refused|unreachable|host/i.test(
      errorMsg,
    ),
    '检查数据源主机、端口、库名、账号权限以及网络和防火墙；若是超时，先优化 WHERE / JOIN、避免不必要的大结果集，再适当提高单次超时后重试。',
  );
  add(
    /只读|read[ -]?only|写操作|非查询|forbidden|only\s+select/i.test(errorMsg),
    '试跑只允许只读查询：检查 SQL 是否包含 INSERT、UPDATE、DELETE、DDL、多语句或其他写操作，并改为纯 SELECT / WITH 查询。',
  );
  add(
    /语法|syntax|parse error|near\s+['"`]|you have an error in your sql/i.test(
      errorMsg,
    ),
    '按目标数据库方言检查 SQL 语法、表名字段名引号、类型转换和函数；可先用同一只读账号在数据库客户端执行，确认后再重新试跑。',
  );
  add(
    /doris/i.test(errorMsg),
    'Doris 使用 MySQL 协议和方言：核对 FE 地址/端口、库表、函数及 CAST 写法；若提示事务相关错误，不要在 SQL 中写 BEGIN / COMMIT，并联系管理员检查数据源连接池。',
  );
  add(
    /复杂类型|无法按文本|unsupported type|could not decode|cast|convert/i.test(errorMsg),
    '检查返回字段类型：复杂类型请先显式转成文本，例如 PostgreSQL 的 字段::text，或 MySQL / Doris 的 CAST(字段 AS CHAR)；计数和新鲜度字段仍需能转成整数。',
  );
  add(
    /不存在|unknown column|no such (?:table|column)|doesn't exist|does not exist|relation .* does not exist/i.test(
      errorMsg,
    ),
    '核对表名、字段名、大小写和 schema / 数据库选择；字段已改名或使用关联别名时，请同步修改 SQL。',
  );
  add(
    /权限|permission|access denied|not authorized|authentication|登录|密码/i.test(errorMsg),
    '确认数据源账号具有目标库表的只读权限，且用户名、密码和认证方式有效；授权变更后再重新试跑。',
  );
  add(
    /判据参数|无法比较|expect|decimal|规则参数/i.test(errorMsg),
    '检查判定条件是否完整：计数上下限、单值期望值或数字区间、最大年龄、时间单位以及期望 key SQL；修正后重新试跑。',
  );

  if (advice.length === 0) {
    advice.push(
      '先核对 SQL、字段类型、数据源连接和判定参数，修正后重新试跑；若仍失败，请复制上方完整错误原文并联系管理员查看服务端日志。',
    );
  }
  return advice;
}

function sampleValueNode(value: unknown): ReactNode {
  if (value === null) return <Typography.Text type="secondary">NULL</Typography.Text>;
  if (value === '') {
    return <Typography.Text type="secondary">（空字符串）</Typography.Text>;
  }
  const text = compactText(value);
  return (
    <span
      title={text}
      style={{
        display: 'inline-block',
        maxWidth: 280,
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        whiteSpace: 'nowrap',
        verticalAlign: 'bottom',
      }}
    >
      {text}
    </span>
  );
}

function ObjectSampleTable({ rows }: { rows: SampleRow[] }) {
  if (rows.length === 0) {
    return <Typography.Text type="secondary">样本数组为空（0 条）。</Typography.Text>;
  }

  const columns: SpecColumn<SampleRow>[] = [];
  const seen = new Set<string>();
  rows.forEach((row) => {
    Object.keys(row).forEach((key) => {
      if (seen.has(key)) return;
      seen.add(key);
      columns.push({
        title: key,
        key,
        width: 160,
        render: (_, record) => sampleValueNode(record[key]),
      });
    });
  });

  if (columns.length === 0) {
    return (
      <Typography.Text type="secondary">
        样本对象没有可展示的字段，请展开“高级：原始 JSON”查看原文。
      </Typography.Text>
    );
  }

  // 试跑样本是只读预览小表：不出序号、不给工具四件套，但骨架仍取 SpecTable（规范 §1：全站只有一份表格实现）。
  return (
    <SpecTable<SampleRow>
      pageKey="dcc.check-test.samples"
      columns={columns}
      dataSource={rows}
      rowKey={(record) => `sample-row-${JSON.stringify(record).slice(0, 40)}`}
      seq={false}
      tools={[]}
      pagination={false}
      className="w-full"
    />
  );
}

function normalizeObjectRows(values: unknown[]): SampleRow[] {
  return values.map((value) => (isRecord(value) ? value : { 值: value }));
}

function SampleHeading({ children }: { children: ReactNode }) {
  return (
    <div style={{ margin: '10px 0 6px' }}>
      <Typography.Text strong>{children}</Typography.Text>
    </div>
  );
}

function ExistsSample({
  raw,
  rowCount,
  failed,
}: {
  raw?: string | null;
  rowCount: number;
  failed: boolean;
}) {
  if (failed) {
    return <Typography.Text type="secondary">执行失败，未产生异常明细样本。</Typography.Text>;
  }

  const parsed = parseJson(raw);
  if (parsed.state === 'invalid') {
    return (
      <Typography.Text type="warning">
        样本 JSON 解析失败，无法生成表格；原文仍保留在“高级：原始 JSON”中。
      </Typography.Text>
    );
  }
  if (parsed.state === 'ok' && parsed.value !== null && !Array.isArray(parsed.value)) {
    return (
      <Typography.Text type="warning">
        样本不是对象数组，无法按明细表格展示；请展开“高级：原始 JSON”查看原文。
      </Typography.Text>
    );
  }

  const rows =
    parsed.state === 'ok' && Array.isArray(parsed.value)
      ? normalizeObjectRows(parsed.value)
      : [];

  if (rows.length > 0) {
    return (
      <>
        {rowCount > rows.length && (
          <Typography.Text type="secondary" style={{ display: 'block', marginBottom: 6 }}>
            SQL 共返回 {rowCount} 行，以下仅展示前 {rows.length} 行样本；样本不参与判定。
          </Typography.Text>
        )}
        <ObjectSampleTable rows={rows} />
      </>
    );
  }

  if (rowCount === 0) {
    return (
      <Typography.Text type="secondary">
        查询结果为空（0 行），没有异常样本。
      </Typography.Text>
    );
  }
  return (
    <Typography.Text type="secondary">
      查询结果非空（{rowCount} 行），但没有可展示样本；请重新试跑或展开“高级：原始 JSON”核对。
    </Typography.Text>
  );
}

function RowsetSide({
  title,
  values,
  emptyText,
}: {
  title: string;
  values: unknown;
  emptyText: string;
}) {
  const valid = Array.isArray(values);
  const items = valid ? values : [];
  return (
    <div
      style={{
        minWidth: 0,
        padding: '8px 10px',
        border: '1px solid var(--dcc-border, #f0f0f0)',
        borderRadius: 6,
      }}
    >
      <Typography.Text strong>
        {title}（{valid ? items.length : '—'}）
      </Typography.Text>
      <div style={{ marginTop: 6 }}>
        {!valid ? (
          <Typography.Text type="warning">未返回有效数组，请查看原始 JSON。</Typography.Text>
        ) : items.length === 0 ? (
          <Typography.Text type="secondary">{emptyText}</Typography.Text>
        ) : (
          <Space size={[4, 4]} wrap>
            {items.map((item, index) => (
              <Tag key={`${title}-${index}`} style={{ maxWidth: '100%', marginInlineEnd: 0 }}>
                <span style={{ overflowWrap: 'anywhere' }}>{sampleValueNode(item)}</span>
              </Tag>
            ))}
          </Space>
        )}
      </div>
    </div>
  );
}

function RowsetSample({ raw, failed }: { raw?: string | null; failed: boolean }) {
  if (failed) {
    return <Typography.Text type="secondary">执行失败，未生成集合差异样本。</Typography.Text>;
  }
  const parsed = parseJson(raw);
  if (parsed.state === 'empty' || (parsed.state === 'ok' && parsed.value === null)) {
    return (
      <Typography.Text type="secondary">
        没有可展示的集合差异样本；请结合上方缺失 / 多余 key 数判断。
      </Typography.Text>
    );
  }
  if (parsed.state === 'invalid') {
    return (
      <Typography.Text type="warning">
        集合样本 JSON 解析失败；原文仍保留在“高级：原始 JSON”中。
      </Typography.Text>
    );
  }
  if (!isRecord(parsed.value)) {
    return (
      <Typography.Text type="warning">
        集合样本结构无法识别，请展开“高级：原始 JSON”查看原文。
      </Typography.Text>
    );
  }
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: 'repeat(auto-fit, minmax(250px, 1fr))',
        gap: 8,
      }}
    >
      <RowsetSide title="缺失 key 样本" values={parsed.value.missing} emptyText="无缺失" />
      <RowsetSide title="多余 key 样本" values={parsed.value.extra} emptyText="无多余" />
    </div>
  );
}

export function TestResultPanel({
  result,
  expectKind,
  rule,
}: {
  result: DccCheckTestVo;
  expectKind: ExpectKind;
  rule?: RuleFormValues;
}) {
  const failed = result.status === 2;
  const summary = describeRule(expectKind, rule);
  const actualParsed = parseJson(result.actualJson);
  const actualObject =
    actualParsed.state === 'ok' && isRecord(actualParsed.value) ? actualParsed.value : null;
  const metricItems = actualObject ? buildMetricItems(actualObject, expectKind) : [];
  const sampleParsed = parseJson(result.sampleJson);
  const sampleLooksRowset =
    expectKind === 4 ||
    (sampleParsed.state === 'ok' &&
      isRecord(sampleParsed.value) &&
      (hasOwn(sampleParsed.value, 'missing') || hasOwn(sampleParsed.value, 'extra')));

  const statusHint =
    result.status === 0
      ? 'SQL 已执行，且满足当前判定口径。'
      : result.status === 1
        ? 'SQL 已执行，但实际结果不满足判定口径。'
        : 'SQL 或判定执行失败，未形成有效判定。';

  return (
    <div style={{ minWidth: 0, marginTop: 12 }}>
      <Space size={[12, 6]} wrap>
        <StatusTag status={result.status} />
        <Typography.Text type="secondary">{statusHint}</Typography.Text>
        <Typography.Text type="secondary">
          耗时：{formatDurationMs(result.durationMs)}
        </Typography.Text>
        <Typography.Text type="secondary">SQL 行数：{result.rowCount}</Typography.Text>
      </Space>

      {result.errorMsg ? (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 8 }}
          message={failed ? '执行失败' : '返回了错误信息'}
          description={
            <div style={{ minWidth: 0 }}>
              <div
                style={{
                  whiteSpace: 'pre-wrap',
                  overflowWrap: 'anywhere',
                  wordBreak: 'break-word',
                }}
              >
                {result.errorMsg}
              </div>
              <div style={{ marginTop: 6 }}>
                <Typography.Text strong>排查建议：</Typography.Text>
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {errorAdvice(result.errorMsg, expectKind).map((item) => (
                    <li key={item} style={{ marginBottom: 2 }}>
                      {item}
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          }
        />
      ) : failed ? (
        <Alert
          type="error"
          showIcon
          style={{ marginTop: 8 }}
          message="执行失败，但接口未返回错误详情"
          description="请重新试跑；若仍失败，请联系管理员查看服务端日志和数据源连接状态。"
        />
      ) : null}

      {summary && (
        <Alert
          type="info"
          showIcon
          className="dcc-rule-summary"
          style={{ marginTop: 8 }}
          message="正常口径"
          description={summary}
        />
      )}

      <div style={{ marginTop: 10 }}>
        <Typography.Text strong>实测指标</Typography.Text>
        <div style={{ marginTop: 6 }}>
          {actualParsed.state === 'invalid' ? (
            <Typography.Text type="warning">
              actualJson 不是合法 JSON，无法生成指标；原文仍保留在下方“高级：原始 JSON”中。
            </Typography.Text>
          ) : actualParsed.state === 'empty' ? (
            <Typography.Text type="secondary">未返回实测指标。</Typography.Text>
          ) : metricItems.length > 0 ? (
            <Descriptions
              column={2}
              size="small"
              bordered
              items={metricItems}
              labelStyle={{ width: 120, whiteSpace: 'nowrap' }}
              contentStyle={{ minWidth: 0, overflowWrap: 'anywhere' }}
            />
          ) : (
            <Descriptions
              column={1}
              size="small"
              bordered
              items={[
                {
                  key: 'actual',
                  label: '实际结果',
                  children: scalarNode(actualParsed.state === 'ok' ? actualParsed.value : null),
                },
              ]}
            />
          )}
        </div>
      </div>

      {expectKind === 3 && actualObject?.lastMs === null && (
        <Typography.Text type="warning" style={{ display: 'block', marginTop: 6 }}>
          本次没有可计算的最新数据时间：查询无记录或时间为 NULL，按数据断流处理。
        </Typography.Text>
      )}

      {expectKind === 0 && (
        <div>
          <SampleHeading>异常明细样本</SampleHeading>
          <ExistsSample raw={result.sampleJson} rowCount={result.rowCount} failed={failed} />
        </div>
      )}

      {expectKind === 4 && (
        <div>
          <SampleHeading>集合差异样本</SampleHeading>
          <RowsetSample raw={result.sampleJson} failed={failed} />
        </div>
      )}

      {expectKind !== 0 && expectKind !== 4 && result.sampleJson?.trim() && !sampleLooksRowset && (
        <div>
          <SampleHeading>样本</SampleHeading>
          {sampleParsed.state === 'invalid' ? (
            <Typography.Text type="warning">
              样本 JSON 解析失败；原文仍保留在“高级：原始 JSON”中。
            </Typography.Text>
          ) : sampleParsed.state === 'ok' && Array.isArray(sampleParsed.value) ? (
            <ObjectSampleTable rows={normalizeObjectRows(sampleParsed.value)} />
          ) : (
            <Typography.Text type="secondary">
              样本不是对象数组，无法按明细表格展示；请展开“高级：原始 JSON”查看原文。
            </Typography.Text>
          )}
        </div>
      )}

      {expectKind !== 4 && sampleLooksRowset && (
        <div>
          <SampleHeading>集合差异样本</SampleHeading>
          <RowsetSample raw={result.sampleJson} failed={failed} />
        </div>
      )}

      <Collapse
        size="small"
        style={{ marginTop: 10 }}
        items={[
          {
            key: 'raw-json',
            label: '高级：原始 JSON',
            children: (
              <Space direction="vertical" size={8} style={{ width: '100%' }}>
                <div style={{ minWidth: 0 }}>
                  <Typography.Text type="secondary">actualJson</Typography.Text>
                  <div style={{ marginTop: 4 }}>
                    <JsonView text={result.actualJson} />
                  </div>
                </div>
                <div style={{ minWidth: 0 }}>
                  <Typography.Text type="secondary">sampleJson</Typography.Text>
                  <div style={{ marginTop: 4 }}>
                    {result.sampleJson ? (
                      <JsonView text={result.sampleJson} />
                    ) : (
                      <Typography.Text type="secondary">（未返回 sampleJson）</Typography.Text>
                    )}
                  </div>
                </div>
              </Space>
            ),
          },
        ]}
      />
    </div>
  );
}
