/**
 * # 判据参数的界面模型
 *
 * 页面不再让用户手写 `expect_json`：每种判据只渲染自己的几个控件，提交前由
 * 这里拼成服务端要求的 JSON。解析历史数据时兼容旧的 camelCase / snake_case
 * 写法（例如 `maxAgeMs`、`expectSql`），保证编辑已有检查项能原样回填。
 */

import type { CompareOp, ExpectKind, TimeFormat } from '../../api/types';
import { compareDecimal } from './queryModel.ts';

/** 毫秒为单位的年龄单位选项 */
export const AGE_UNITS: { value: number; label: string }[] = [
  { value: 1, label: '毫秒' },
  { value: 1000, label: '秒' },
  { value: 60_000, label: '分钟' },
  { value: 3_600_000, label: '小时' },
  { value: 86_400_000, label: '天' },
];

/** 表单里的判据参数（只放当前判据用得到的字段） */
export interface RuleFormValues {
  /** 计数区间：下限 / 上限 */
  countMin?: number | null;
  countMax?: number | null;
  /** 单值比较：操作符 / 比较类型 / 期望值 / 区间边界 */
  scalarOp?: CompareOp;
  scalarValueType?: 'text' | 'number';
  scalarValue?: string;
  scalarMin?: string;
  scalarMax?: string;
  /** 数据新鲜度：最大年龄 + 单位（毫秒） + 时间存储形式 */
  maxAge?: number | null;
  maxAgeUnit?: number;
  timeFormat?: TimeFormat;
  /** 结果集一致：对比 SQL */
  expectSql?: string;
}

export interface ParsedRule {
  rule: RuleFormValues;
  /** 历史数据解析失败时的可读原因；有值时仍然给出可编辑的默认值 */
  error?: string;
}

/** 一种判据的默认参数 */
export function defaultRule(kind: ExpectKind): RuleFormValues {
  switch (kind) {
    case 1:
      // 不预填 0 / 无上限：非负计数下那相当于「永远正常」，容易让用户误以为已启用检查
      return { countMin: null, countMax: null };
    case 2:
      return {
        scalarOp: 'eq',
        scalarValueType: 'text',
        scalarValue: '',
        scalarMin: '',
        scalarMax: '',
      };
    case 3:
      return { maxAge: 10, maxAgeUnit: 60_000, timeFormat: 'epochMs' };
    case 4:
      return { expectSql: '' };
    default:
      return {};
  }
}

/** 十进制数字格式（允许 + / -、整数、小数） */
export function isDecimal(raw: string): boolean {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw.trim());
}

/** 拼成服务端保存的规范 JSON */
export function buildExpectJson(kind: ExpectKind, rule: RuleFormValues): string {
  switch (kind) {
    case 1: {
      const body: Record<string, number> = {};
      if (rule.countMin !== null && rule.countMin !== undefined) body.min = rule.countMin;
      if (rule.countMax !== null && rule.countMax !== undefined) body.max = rule.countMax;
      return JSON.stringify(body);
    }
    case 2: {
      const op = rule.scalarOp ?? 'eq';
      if (op === 'between') {
        const body: Record<string, string> = { op: 'between', valueType: 'number' };
        if (rule.scalarMin?.trim()) body.min = rule.scalarMin.trim();
        if (rule.scalarMax?.trim()) body.max = rule.scalarMax.trim();
        return JSON.stringify(body);
      }
      return JSON.stringify({
        op,
        valueType: rule.scalarValueType ?? 'text',
        value: (rule.scalarValue ?? '').trim(),
      });
    }
    case 3: {
      const unit = rule.maxAgeUnit ?? 60_000;
      const maxAgeMs = Math.round((rule.maxAge ?? 0) * unit);
      return JSON.stringify({ maxAgeMs, timeFormat: rule.timeFormat ?? 'epochMs' });
    }
    case 4:
      return JSON.stringify({ expectSql: (rule.expectSql ?? '').trim() });
    default:
      return '{}';
  }
}

/**
 * # 保存前校验
 *
 * 与服务端 `ExpectRule::parse` 的约束保持一致；这里先拦一次是为了把错误显示在
 * 对应 tab，而不是等接口返回后才让用户猜哪里填错了。
 */
export function validateRule(kind: ExpectKind, rule?: RuleFormValues): string | null {
  if (!rule) return '判据参数未初始化';
  switch (kind) {
    case 1: {
      const min = rule.countMin ?? null;
      const max = rule.countMax ?? null;
      if (min === null && max === null) {
        return '计数区间至少填一个边界，否则检查永远为正常';
      }
      if ((min !== null && !Number.isInteger(min)) || (max !== null && !Number.isInteger(max))) {
        return '行数边界必须是整数';
      }
      if (min !== null && max !== null && min > max) {
        return `行数下限 ${min} 大于上限 ${max}`;
      }
      return null;
    }
    case 2: {
      const op = rule.scalarOp ?? 'eq';
      if (op === 'between') {
        const min = rule.scalarMin?.trim() ?? '';
        const max = rule.scalarMax?.trim() ?? '';
        if (!min && !max) return '区间至少填一个边界';
        if (min && !isDecimal(min)) return '区间下限不是合法数字';
        if (max && !isDecimal(max)) return '区间上限不是合法数字';
        if (min && max && compareDecimal(min, max) > 0) {
          return `区间下限 ${min} 大于上限 ${max}`;
        }
        return null;
      }
      const value = rule.scalarValue?.trim() ?? '';
      const opName: Record<Exclude<CompareOp, 'between'>, string> = {
        eq: '等于',
        ne: '不等于',
        gt: '大于',
        gte: '大于等于',
        lt: '小于',
        lte: '小于等于',
      };
      if (!value) return `${opName[op as Exclude<CompareOp, 'between'>] ?? op}比较必须填期望值`;
      const valueType = rule.scalarValueType ?? 'text';
      if (op !== 'eq' && op !== 'ne' && valueType !== 'number') {
        return '大于 / 小于只能按数字比较，请把比较类型改成「数字」';
      }
      if (valueType === 'number' && !isDecimal(value)) {
        return '按数字比较时期望值必须是合法数字';
      }
      return null;
    }
    case 3: {
      if (rule.maxAge === null || rule.maxAge === undefined || rule.maxAge <= 0) {
        return '最大年龄必须大于 0';
      }
      if (!rule.timeFormat) return '请选择时间单位';
      return null;
    }
    case 4:
      return rule.expectSql?.trim() ? null : '结果集一致必须填对比 SQL';
    default:
      return null;
  }
}

/** 把当前参数翻译成一句完整的判定口径，放在表单里避免用户心算边界方向 */
export function describeRule(kind: ExpectKind, rule?: RuleFormValues): string {
  // 「不应存在」没有参数控件，不能因为 rule 尚未初始化而显示成待填写。
  if (kind === 0) return '查询返回 0 行时正常；出现任意一行异常明细时判定异常。';
  if (!rule) return '填写判定条件后，这里会说明何时正常、何时异常。';
  switch (kind) {
    case 1: {
      const min = rule.countMin ?? null;
      const max = rule.countMax ?? null;
      if (min === null && max === null) return '尚未设置计数边界；至少填写下限或上限之一。';
      if (min !== null && max !== null) {
        return `计数在 ${min}～${max} 内（含边界）时正常；小于 ${min} 或大于 ${max} 时异常。`;
      }
      if (min !== null) return `计数大于等于 ${min} 时正常；小于 ${min} 时异常。`;
      return `计数小于等于 ${max} 时正常；大于 ${max} 时异常。`;
    }
    case 2: {
      const op = rule.scalarOp ?? 'eq';
      const value = rule.scalarValue?.trim() || '（待填写）';
      const normal: Record<Exclude<CompareOp, 'between'>, string> = {
        eq: `等于 ${value}`,
        ne: `不等于 ${value}`,
        gt: `大于 ${value}`,
        gte: `大于等于 ${value}`,
        lt: `小于 ${value}`,
        lte: `小于等于 ${value}`,
      };
      if (op === 'between') {
        const min = rule.scalarMin?.trim();
        const max = rule.scalarMax?.trim();
        if (!min && !max) return '尚未设置区间边界；至少填写一个边界。';
        if (min && max) return `实际数字在 ${min}～${max} 内（含端点）时正常；超出区间时异常。`;
        if (min) return `实际数字大于等于 ${min} 时正常；小于 ${min} 时异常。`;
        return `实际数字小于等于 ${max} 时正常；大于 ${max} 时异常。`;
      }
      return `实际值${normal[op]}时正常；不满足该条件时异常。`;
    }
    case 3: {
      const age = rule.maxAge ?? '（待填写）';
      const unit = AGE_UNITS.find((item) => item.value === rule.maxAgeUnit)?.label ?? '分钟';
      return `最新数据时间距当前不超过 ${age} ${unit}时正常；超过该时长、查不到记录或时间为空时异常。`;
    }
    case 4:
      return '实际 key 集合与期望 key 集合完全一致时正常；存在缺失或多余 key 时异常。';
    default:
      return '';
  }
}

/** 从已保存的 `expectJson` 回填控件；解析失败时给默认值并带错误原因 */
export function parseExpectJson(kind: ExpectKind, raw?: string | null): ParsedRule {
  const fallback = defaultRule(kind);
  const text = (raw ?? '').trim();
  if (!text || text === 'null') return { rule: fallback };

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { rule: fallback, error: '历史判据参数不是合法 JSON，已给出默认值，请重新确认' };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { rule: fallback, error: '历史判据参数不是 JSON 对象，已给出默认值，请重新确认' };
  }
  const object = value as Record<string, unknown>;
  try {
    switch (kind) {
      case 0:
        return { rule: fallback };
      case 1: {
        const min = readNumber(object.min, 'min');
        const max = readNumber(object.max, 'max');
        return { rule: { countMin: min, countMax: max } };
      }
      case 2: {
        const hasBounds = 'min' in object || 'max' in object;
        const rawOp = readString(object.op);
        const op = rawOp ? parseCompareOp(rawOp) : hasBounds ? 'between' : 'eq';
        if (!op) throw new Error(`未知比较方式 ${rawOp}`);
        const rawType = readString(object.valueType ?? object.value_type);
        const valueType = parseValueType(rawType);
        if (rawType && !valueType) throw new Error(`未知比较类型 ${rawType}`);
        const value = readText(object.value);
        const min = readText(object.min);
        const max = readText(object.max);
        return {
          rule: {
            scalarOp: op,
            scalarValueType: op === 'between' ? 'number' : (valueType ?? 'text'),
            scalarValue: op === 'between' ? '' : value,
            scalarMin: op === 'between' ? min : '',
            scalarMax: op === 'between' ? max : '',
          },
        };
      }
      case 3: {
        const rawAge = readNumber(object.maxAgeMs ?? object.max_age_ms, 'maxAgeMs');
        const rawFormat = readString(object.timeFormat ?? object.time_format);
        const parsedFormat = parseTimeFormat(rawFormat);
        if (rawFormat && !parsedFormat) throw new Error(`未知时间单位 ${rawFormat}`);
        const timeFormat: TimeFormat = parsedFormat ?? 'epochMs';
        const split = splitAgeMs(rawAge);
        return { rule: { maxAge: split.maxAge, maxAgeUnit: split.maxAgeUnit, timeFormat } };
      }
      case 4: {
        const expectSql = readText(object.expectSql ?? object.expect_sql);
        return { rule: { expectSql } };
      }
      default:
        return { rule: fallback };
    }
  } catch (error) {
    return {
      rule: fallback,
      error: `历史判据参数无法识别：${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/** 毫秒数拆成「数值 + 最大可整除单位」，回填时更好读 */
function splitAgeMs(ms: number | null): { maxAge: number | null; maxAgeUnit: number } {
  if (ms === null || ms <= 0) return { maxAge: null, maxAgeUnit: 60_000 };
  for (const unit of [86_400_000, 3_600_000, 60_000, 1000]) {
    if (ms % unit === 0) return { maxAge: ms / unit, maxAgeUnit: unit };
  }
  return { maxAge: ms, maxAgeUnit: 1 };
}

function parseCompareOp(raw: string): CompareOp | null {
  switch (raw.trim().toLowerCase()) {
    case 'eq':
    case '=':
    case '==':
      return 'eq';
    case 'ne':
    case '!=':
    case '<>':
      return 'ne';
    case 'gt':
    case '>':
      return 'gt';
    case 'gte':
    case '>=':
      return 'gte';
    case 'lt':
    case '<':
      return 'lt';
    case 'lte':
    case '<=':
      return 'lte';
    case 'between':
    case 'range':
      return 'between';
    default:
      return null;
  }
}

function parseValueType(raw: string | null): 'text' | 'number' | null {
  if (!raw) return null;
  switch (raw.trim().toLowerCase()) {
    case 'text':
    case 'string':
    case '文本':
      return 'text';
    case 'number':
    case 'numeric':
    case '数字':
      return 'number';
    default:
      return null;
  }
}

function parseTimeFormat(raw: string | null): TimeFormat | null {
  if (!raw) return 'epochMs';
  switch (raw.trim()) {
    case 'epochMs':
    case 'epoch_ms':
    case 'ms':
      return 'epochMs';
    case 'epochSec':
    case 'epoch_sec':
    case 's':
      return 'epochSec';
    default:
      return null;
  }
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function readText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return '';
}

function readNumber(value: unknown, field: string): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new Error(`${field} 不是整数`);
  }
  return parsed;
}
