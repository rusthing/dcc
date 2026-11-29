/** # 字典与格式化
 *
 * 服务端 `#[dic]` 序列化为整数，这里集中做「整数 → 文案 / 颜色」的映射，
 * 页面里不要各写一份 switch。
 */

import type { CheckSeverity, CheckStatus, DatasourceKind, ExpectKind } from '../api/types';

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
  2: '单值比对',
  3: '数据新鲜度',
  4: '结果集一致',
};

export const EXPECT_KIND_OPTIONS = numericOptions(EXPECT_KIND_LABEL);

/** 判据参数示例：选中判据后直接填进 JSON 输入框，减少手写错误 */
export const EXPECT_JSON_SAMPLE: Record<ExpectKind, string> = {
  0: '{}',
  1: '{"min":0,"max":5}',
  2: '{"op":"eq","value":"1"}',
  3: '{"maxAgeMs":300000}',
  4: '{"expectSql":"select code from ..."}',
};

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
