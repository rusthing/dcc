/** # 字典与格式化
 *
 * 服务端 `#[dic]` 序列化为整数，这里集中做「整数 → 文案 / 颜色」的映射，
 * 页面里不要各写一份 switch。
 */

import type {
  CheckSeverity,
  CheckStatus,
  CompareOp,
  DatasourceKind,
  ExpectKind,
  TimeFormat,
  ValueType,
} from '../api/types';

/**
 * 报警事件码**逐检查项生成**，前端不再持有任何共享事件码常量。
 *
 * 一条检查项一个事件码（`dcc.check.<检查项ID>`），报警中心与消息中心各自按这个
 * 编码登记一条记录，名称都是检查项名称。历史上曾用一条共享消息（`dcc.check` 下的
 * `breach`）承载全部检查项的通知，靠消息目标的「生效条件」分流；那套做法让消息名
 * 退化成事件码、也让「不同项配不同目标」变得不可读，已废弃。拼接规则只在后端的
 * `DccAlarmUtils::event_code_of` 一处定义，`scripts/check-dcc-event-code.mjs`
 * 会守住它。
 */

/** 字典的 key 是数字，但 `Object.keys` 返回字符串；统一转回数字，避免 Select 显示原值 */
function numericOptions<T extends number>(label: Record<T, string>): { value: T; label: string }[] {
  return (Object.keys(label) as unknown as string[]).map((key) => ({
    value: Number(key) as T,
    label: label[Number(key) as T],
  }));
}

export const DATASOURCE_KIND_LABEL: Record<DatasourceKind, string> = {
  0: 'PostgreSQL',
  1: 'MySQL',
  2: 'MariaDB',
  3: 'SQLite',
};

export const DATASOURCE_KIND_OPTIONS = numericOptions(DATASOURCE_KIND_LABEL);

export const EXPECT_KIND_LABEL: Record<ExpectKind, string> = {
  0: '不应存在',
  1: '计数区间',
  2: '单值比较',
  3: '数据新鲜度',
  4: '结果集一致',
};

export const EXPECT_KIND_OPTIONS = numericOptions(EXPECT_KIND_LABEL);

/** 每种判据的「一句话语义 + SQL 结果契约」：界面直接展示，免得用户背文档 */
export const EXPECT_KIND_DESC: Record<ExpectKind, string> = {
  0: 'SQL 只查异常数据：返回 0 行判为正常，有行即异常；报警样本就是这些行，不需要第一列是文本。',
  1: 'SQL 必须返回一行一列的整数计数（例如 select count(*) ...）；按区间判断，至少填一个边界。',
  2: 'SQL 必须返回一行一列的值；第一列按文本或十进制数字与期望值比较，复杂类型请在 SQL 里显式转文本。',
  3: 'SQL 必须返回一行一列的 epoch 时间；最新一条距今不超过阈值。没有返回行或聚合结果为 NULL，都按「数据断流」判异常。',
  4: '两条 SQL 各返回一列 key（文本），按集合比较；缺失、多余都算异常。对比 SQL 填在下面。',
};

/** 单值比较操作符 */
export const COMPARE_OP_LABEL: Record<CompareOp, string> = {
  eq: '等于',
  ne: '不等于',
  gt: '大于',
  gte: '大于等于',
  lt: '小于',
  lte: '小于等于',
  between: '区间',
};

export const COMPARE_OP_OPTIONS: { value: CompareOp; label: string }[] = (
  Object.keys(COMPARE_OP_LABEL) as CompareOp[]
).map((value) => ({ value, label: COMPARE_OP_LABEL[value] }));

/** 比较值类型 */
export const VALUE_TYPE_LABEL: Record<ValueType, string> = {
  text: '文本',
  number: '数字',
};

export const VALUE_TYPE_OPTIONS: { value: ValueType; label: string }[] = [
  { value: 'text', label: VALUE_TYPE_LABEL.text },
  { value: 'number', label: VALUE_TYPE_LABEL.number },
];

/** 新鲜度的时间单位 */
export const TIME_FORMAT_LABEL: Record<TimeFormat, string> = {
  epochMs: '毫秒时间戳',
  epochSec: '秒时间戳',
};

export const TIME_FORMAT_OPTIONS: { value: TimeFormat; label: string }[] = [
  { value: 'epochMs', label: TIME_FORMAT_LABEL.epochMs },
  { value: 'epochSec', label: TIME_FORMAT_LABEL.epochSec },
];

export const SEVERITY_LABEL: Record<CheckSeverity, string> = {
  0: '一般',
  1: '较重',
  2: '严重',
  3: '紧急',
};

export const SEVERITY_COLOR: Record<CheckSeverity, string> = {
  0: 'default',
  1: 'blue',
  2: 'orange',
  3: 'red',
};

export const SEVERITY_OPTIONS = numericOptions(SEVERITY_LABEL);

export const STATUS_LABEL: Record<CheckStatus, string> = {
  0: '正常',
  1: '不符合预期',
  2: '执行失败',
};

export const STATUS_COLOR: Record<CheckStatus, string> = {
  0: 'green',
  1: 'volcano',
  2: 'red',
};

export const STATUS_OPTIONS = numericOptions(STATUS_LABEL);

/** 毫秒时间戳（线上是字符串）→ 本地时间；空值给破折号 */
export function formatMs(value?: string | null): string {
  if (!value || value === '0') return '—';
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

/** 毫秒数 → 「30秒 / 5分钟 / 1小时」这种可读文案 */
export function formatDurationMs(value?: string | number | null): string {
  if (value === undefined || value === null || value === '') return '—';
  const ms = Number(value);
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms % 1000 === 0 ? 0 : 1)}秒`;
  if (ms < 3_600_000) return `${(ms / 60_000).toFixed(ms % 60_000 === 0 ? 0 : 1)}分钟`;
  return `${(ms / 3_600_000).toFixed(ms % 3_600_000 === 0 ? 0 : 1)}小时`;
}
