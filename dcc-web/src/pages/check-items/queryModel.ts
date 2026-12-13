/**
 * # 检查项取数查询模型（Task 2）
 *
 * 纯 TypeScript、无运行时依赖：负责版本化 AST、中文校验、各方言 SQL 生成、
 * 保守旧 SQL 回填以及图形快照序列化。这里不参与扫描、判定或试跑；真正执行的
 * 仍然只有表单里的 checkSql。
 *
 * 约定：
 * - 条件组根节点算第 1 层，最多再嵌套一层子组（共 2 层）。
 * - 所有字段引用都必须带表别名；主表未显式写 alias 时以表名作为别名。
 * - 新建 scalar.first 必须 ORDER BY + LIMIT 1；没有排序只警告，缺少 LIMIT 1
 *   会报错。旧 SQL 的无 LIMIT 单字段形态由 `legacy: true` 保留并警告，绝不
 *   擅自增加 LIMIT 而改变“多行时判定失败”的历史行为。
 * - 相对时间使用目标数据库时钟。`gte + relativeTime` 表示闭区间
 *   `[now - N units, now]`，会同时生成下界和上界。
 */

export const QUERY_MODEL_VERSION = 1 as const;
export const MAX_CONDITION_GROUP_DEPTH = 2 as const;

/** 0=PostgreSQL，1=MySQL，2=MariaDB/Doris（沿用 MySQL 协议），3=SQLite */
export type SqlDialect = 0 | 1 | 2 | 3;
export type ExpectKind = 0 | 1 | 2 | 3 | 4;
export type ValueType = 'text' | 'number';
export type TimeStorage = 'timestamp' | 'epochMs' | 'epochSec';
export type TimeFormat = 'epochMs' | 'epochSec';
export type JoinType = 'inner' | 'left';
export type GroupCombinator = 'and' | 'or';
export type SortDirection = 'asc' | 'desc';
export type ScalarAggregation = 'first' | 'max' | 'min' | 'sum' | 'avg';
export type RelativeTimeUnit = 'second' | 'minute' | 'hour' | 'day';

export type FilterOperator =
  | 'eq'
  | 'ne'
  | 'gt'
  | 'gte'
  | 'lt'
  | 'lte'
  | 'like'
  | 'not_like'
  | 'starts_with'
  | 'ends_with'
  | 'in'
  | 'not_in'
  | 'between'
  | 'is_null'
  | 'not_null';

export interface TableSpec {
  /** PostgreSQL/MySQL 的 schema/database；SQLite 生成时忽略。 */
  schema?: string;
  name: string;
  /** 字段引用使用的别名；留空时使用 name。 */
  alias?: string;
  /** sql 表示把一段单条 SELECT/WITH 作为派生表；缺省为普通数据表。 */
  source?: 'table' | 'sql';
  /** source=sql 时的原始查询，内部投影、JOIN、GROUP BY 等保持原样。 */
  sourceSql?: string;
  /** 无法从任意 SQL 可靠读取元数据，由用户确认/维护派生表输出列。 */
  outputColumns?: string[];
}

export interface ColumnRef {
  /** 表别名（不是 schema 或原表名，除非别名本身就是表名）。 */
  table: string;
  column: string;
}

export interface ResultColumn extends ColumnRef {
  /** 保留旧 SQL 的 `AS VALUE` 等输出列名。 */
  outputAlias?: string;
}

export type ConditionPrimitive = string | number;

export interface RelativeTime {
  amount: number;
  unit: RelativeTimeUnit;
  /** 默认 timestamp；数字 epoch 列需显式指定 ms/sec。 */
  storage?: TimeStorage;
}

export type ConditionRight =
  | {
      kind: 'value';
      /** IN/NOT IN 使用数组；BETWEEN 使用恰好两个元素的数组。 */
      value: ConditionPrimitive | ConditionPrimitive[];
      /** 缺省时：number 按数字，string 按文本；BETWEEN 默认 number。 */
      valueType?: ValueType;
    }
  | { kind: 'field'; field: ColumnRef }
  | { kind: 'relativeTime'; relativeTime: RelativeTime };

export interface AtomicCondition {
  id?: string;
  field: ColumnRef;
  op: FilterOperator;
  right?: ConditionRight;
}

export interface ConditionGroup {
  id?: string;
  combinator: GroupCombinator;
  children: FilterNode[];
}

export type FilterNode = AtomicCondition | ConditionGroup;

export interface JoinKey {
  left: ColumnRef;
  right: ColumnRef;
}

export interface JoinSpec extends TableSpec {
  id?: string;
  type: JoinType;
  /** 多个 ON 条件之间使用 AND。 */
  on: JoinKey[];
}

export interface OrderBySpec {
  field: ColumnRef;
  direction: SortDirection;
}

interface ResultAlias {
  outputAlias?: string;
  /** 是否把结果转成文本；默认与旧构建器一致为 true（exists 除外）。 */
  castText?: boolean;
}

export interface ExistsResult extends ResultAlias {
  kind: 'exists';
  /** 空数组/缺省表示 SELECT *。 */
  columns?: ResultColumn[];
  distinct?: boolean;
}

export interface CountResult extends ResultAlias {
  kind: 'count';
  /** null/缺省为 count(*)；指定字段时计数非 NULL 值。 */
  column?: ColumnRef | null;
  distinct?: boolean;
}

export interface ScalarResult extends ResultAlias {
  kind: 'scalar';
  column?: ColumnRef | null;
  aggregation: ScalarAggregation;
  /** first 使用；新建查询至少一项，旧 SQL 可能为空并给出警告。 */
  orderBy?: OrderBySpec[];
  /** first 新查询固定 1；旧 SQL 无 LIMIT 时为 null。 */
  limit?: number | null;
  /** 仅由保守回填设置：允许保留旧的无 LIMIT 单字段/聚合形态。 */
  legacy?: boolean;
}

export interface FreshnessResult extends ResultAlias {
  kind: 'freshness';
  column?: ColumnRef | null;
  storage: TimeStorage;
  /** 交给判据的 epoch 单位；timestamp 可转 ms/sec，数字列必须与 storage 一致。 */
  output: TimeFormat;
}

export interface RowsetResult extends ResultAlias {
  kind: 'rowset';
  column?: ColumnRef | null;
  distinct?: boolean;
}

export type QueryResult =
  | ExistsResult
  | CountResult
  | ScalarResult
  | FreshnessResult
  | RowsetResult;

export interface QueryModel {
  version: typeof QUERY_MODEL_VERSION;
  expectKind: ExpectKind;
  /** 仅适用于以 SQL 数据集为主表的 exists：直接输出主表别名.*，保留原投影。 */
  keepSourceProjection?: boolean;
  /** 推荐在 AST 中保存方言；buildSql 的参数可覆盖。 */
  dialect?: SqlDialect;
  /** 兼容调用方直接传 kind；dialect 优先。 */
  kind?: SqlDialect;
  mainTable: TableSpec;
  joins: JoinSpec[];
  /** null 表示无 WHERE；空 children 的组是校验错误。 */
  filter?: ConditionGroup | null;
  result: QueryResult;
}

export interface QueryTableSchema {
  schema?: string;
  name: string;
  alias?: string;
  columns: Array<string | { name: string; dataType?: string }>;
}

export type QuerySchemaInput =
  | QueryTableSchema[]
  | {
      tables?: QueryTableSchema[];
      /** 也可直接按别名/表名给出列清单，适合局部 schema 加载失败的场景。 */
      columns?: Record<string, Array<string | { name: string; dataType?: string }>>;
    };

export interface ValidateOptions {
  kind?: SqlDialect;
  schema?: QuerySchemaInput;
}

export interface ValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

export interface BuildSqlResult extends ValidationResult {
  sql: string;
  /** 第一条错误，便于直接展示；没有错误时为 null。 */
  error: string | null;
  /** freshness 成功生成时应同步给判据的时间单位。 */
  timeFormat?: TimeFormat;
}

export type ParseLegacyResult =
  | {
      status: 'supported';
      query: QueryModel;
      warnings: string[];
    }
  | {
      status: 'unsupported';
      reason: string;
    };

export interface SnapshotExtras {
  /** rowset-match 的期望侧图形查询。 */
  expected?: QueryModel | null;
  /** rowset-match 期望侧选择手写 SQL 时的原文。 */
  expectedSql?: string | null;
  /** 仅界面状态（如展开的条件组）；原样保存在快照中，不参与 SQL。 */
  ui?: Record<string, unknown>;
}

export interface QuerySnapshot extends SnapshotExtras {
  version: typeof QUERY_MODEL_VERSION;
  query: QueryModel;
}

export type SnapshotDeserializeResult =
  | { ok: true; snapshot: QuerySnapshot; query: QueryModel }
  | { ok: false; error: string; errors: string[] };

const FILTER_OPERATORS: readonly FilterOperator[] = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
  'like',
  'not_like',
  'starts_with',
  'ends_with',
  'in',
  'not_in',
  'between',
  'is_null',
  'not_null',
];

const SCALAR_AGGREGATIONS: readonly ScalarAggregation[] = ['first', 'max', 'min', 'sum', 'avg'];
const RELATIVE_UNITS: readonly RelativeTimeUnit[] = ['second', 'minute', 'hour', 'day'];
const NULL_OPERATORS: readonly FilterOperator[] = ['is_null', 'not_null'];
const FIELD_RIGHT_OPERATORS: readonly FilterOperator[] = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte'];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 与 JSON 快照往返保持一致：去掉显式 undefined，但保留 null。 */
function stripUndefined<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => stripUndefined(item)) as T;
  if (isObject(value)) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, item]) => item !== undefined)
        .map(([key, item]) => [key, stripUndefined(item)]),
    ) as T;
  }
  return value;
}

function isIdentifier(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('\0');
}

/** 普通表/结果别名允许省略；空字符串和纯空白都表示不生成 AS。 */
function isOptionalIdentifier(value: unknown): value is string | undefined {
  return value === undefined || (typeof value === 'string' && !value.includes('\0'));
}

function isDecimal(raw: string): boolean {
  return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw.trim());
}

/** 任意精度十进制比较，避免大整数/高精度边界经过 Number 后失真。 */
export function compareDecimal(left: string, right: string): number {
  const parse = (raw: string) => {
    const text = raw.trim();
    const unsigned = text.replace(/^[+-]/, '');
    const [integerRaw = '', fractionRaw = ''] = unsigned.split('.');
    const integer = integerRaw.replace(/^0+(?=\d)/, '') || '0';
    const fraction = fractionRaw.replace(/0+$/, '');
    const isZero = integer === '0' && !fraction;
    const sign = text.startsWith('-') && !isZero ? -1 : 1;
    return { sign, integer, fraction };
  };
  const a = parse(left);
  const b = parse(right);
  if (a.sign !== b.sign) return a.sign;
  let magnitude = 0;
  if (a.integer !== b.integer) {
    magnitude =
      a.integer.length > b.integer.length
        ? 1
        : a.integer.length < b.integer.length
          ? -1
          : a.integer > b.integer
            ? 1
            : -1;
  } else {
    const length = Math.max(a.fraction.length, b.fraction.length);
    const af = a.fraction.padEnd(length, '0');
    const bf = b.fraction.padEnd(length, '0');
    if (af !== bf) magnitude = af > bf ? 1 : -1;
  }
  return magnitude * a.sign;
}

function effectiveAlias(table: { name?: unknown; alias?: unknown }): string {
  const alias = typeof table.alias === 'string' ? table.alias.trim() : '';
  const name = typeof table.name === 'string' ? table.name.trim() : '';
  return alias || name;
}

function quoteIdentifier(kind: SqlDialect, name: string): string {
  if (kind === 1 || kind === 2) return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

function sourceSqlForSubquery(raw: string): string {
  // 只移除语句末尾、其后仅有空白或注释的那一个分号；不触碰字符串中的分号。
  return raw.trim().replace(
    /;(?=(?:\s|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*$)/,
    '',
  );
}

function tableReference(kind: SqlDialect, table: TableSpec): string {
  if (table.source === 'sql') return `(${sourceSqlForSubquery(table.sourceSql ?? '')})`;
  const name = quoteIdentifier(kind, table.name.trim());
  if (kind === 3 || !table.schema?.trim()) return name;
  return `${quoteIdentifier(kind, table.schema.trim())}.${name}`;
}

/** 数据集原文会进入最终 SQL；只做词法级单语句边界检查，不假装理解完整 AST。 */
export function validateSourceSql(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw.trim()) return '请填写 SQL 数据集查询';
  let sql = raw.trim();
  if (sql.includes('\0')) return 'SQL 数据集包含非法 NUL 字符';
  if (sql.length > 20000) return 'SQL 数据集超过快照 20000 字符限制，请精简或继续使用手写 SQL';
  if (!/^(select|with)\b/i.test(sql)) return 'SQL 数据集必须以 SELECT 或 WITH 开始';
  sql = sourceSqlForSubquery(sql);

  let quote: "'" | '"' | '`' | null = null;
  let lineComment = false;
  let blockComment = false;
  let depth = 0;
  for (let i = 0; i < sql.length; i += 1) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (lineComment) {
      if (ch === '\n') lineComment = false;
      continue;
    }
    if (blockComment) {
      if (ch === '*' && next === '/') {
        blockComment = false;
        i += 1;
      }
      continue;
    }
    if (quote) {
      // MySQL 字符串中的反斜杠转义只用于边界识别；最终仍交给目标数据库解析。
      if (quote === "'" && ch === '\\' && next) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (next === quote) {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === '-' && next === '-') {
      lineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockComment = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      continue;
    }
    if (ch === '(') depth += 1;
    if (ch === ')') depth -= 1;
    if (ch === ';' && depth === 0) return 'SQL 数据集只能包含一条查询，请移除额外的分号或语句';
  }
  if (quote || blockComment) return 'SQL 数据集的引号或块注释未结束';
  if (depth !== 0) return 'SQL 数据集的括号不配对';
  return null;
}

/** 从简单顶层 SELECT 项提取输出名；表达式、星号和无法确定的项一律跳过。 */
export function inferSourceOutputColumns(raw: string, kind: SqlDialect = 1): string[] {
  try {
    const tokens = tokenize(raw, kind);
    let depth = 0;
    let selectAt = -1;
    // WITH 后的第一个 SELECT 可能属于 CTE；只取顶层、最终主查询的 SELECT。
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i].text === '(') depth += 1;
      else if (tokens[i].text === ')') depth -= 1;
      else if (depth === 0 && isWord(tokens[i], 'select')) {
        selectAt = i;
        break;
      }
    }
    if (selectAt < 0) return [];
    depth = 0;
    let fromAt = -1;
    for (let i = selectAt + 1; i < tokens.length; i += 1) {
      if (tokens[i].text === '(') depth += 1;
      else if (tokens[i].text === ')') depth -= 1;
      else if (depth === 0 && isWord(tokens[i], 'from')) {
        fromAt = i;
        break;
      }
    }
    const end = fromAt >= 0 ? fromAt : tokens.length;
    const projection = tokens.slice(selectAt + 1, end);
    const distinct = isWord(projection[0], 'distinct') ? 1 : 0;
    return splitTopLevelCommas(projection.slice(distinct)).flatMap((part) => {
      if (!part.length || part.some((token) => token.text === '*')) return [];
      let alias: Token | undefined;
      let output: Token | undefined;
      if (isWord(part[part.length - 2], 'as') && isIdentifierToken(part[part.length - 1])) {
        alias = part[part.length - 1];
      } else if (part.length >= 2 && isIdentifierToken(part[part.length - 1]) && isIdentifierToken(part[part.length - 2])) {
        // 仅接受“简单字段 别名”，避免把 count(x) cnt 等表达式误判成字段名。
        if (part.length !== 2) return [];
        alias = part[part.length - 1];
      } else if (part.length === 1 && isColumnToken(part[0])) {
        output = part[0];
      } else if (
        part.length === 3 &&
        isColumnToken(part[0]) &&
        part[1].text === '.' &&
        isColumnToken(part[2])
      ) {
        output = part[2];
      }
      const result = alias ?? output;
      if (!result) return [];
      return [result.type === 'word' && kind === 0 ? result.text.toLowerCase() : result.text];
    });
  } catch {
    return [];
  }
}

function columnSql(kind: SqlDialect, ref: ColumnRef): string {
  return `${quoteIdentifier(kind, ref.table.trim())}.${quoteIdentifier(kind, ref.column.trim())}`;
}

function stringLiteral(kind: SqlDialect, raw: string): string {
  if (kind === 1 || kind === 2) {
    // MySQL/MariaDB 默认把反斜杠当转义符；只把单引号翻倍并不足以处理 `\'`。
    const escaped = raw
      .replace(/\\/g, '\\\\')
      .replace(/\0/g, '\\0')
      .replace(/\n/g, '\\n')
      .replace(/\r/g, '\\r')
      .replace(/\x1a/g, '\\Z')
      .replace(/'/g, "''");
    return `'${escaped}'`;
  }
  return `'${raw.replace(/'/g, "''")}'`;
}

function valueSql(kind: SqlDialect, value: ConditionPrimitive, numeric: boolean): string {
  if (numeric) return typeof value === 'number' ? String(value) : value.trim();
  return stringLiteral(kind, String(value));
}

function castText(kind: SqlDialect, expression: string): string {
  if (kind === 0) return `(${expression})::text`;
  if (kind === 1 || kind === 2) return `cast(${expression} as char)`;
  return `cast(${expression} as text)`;
}

function epochMsMax(kind: SqlDialect, column: string): string {
  if (kind === 0) return `((extract(epoch from max(${column})) * 1000)::bigint)::text`;
  if (kind === 1 || kind === 2) {
    return `cast(cast(unix_timestamp(max(${column})) * 1000 as signed) as char)`;
  }
  return `cast(cast((julianday(max(${column})) - 2440587.5) * 86400000 as integer) as text)`;
}

function epochSecMax(kind: SqlDialect, column: string): string {
  if (kind === 0) return `(extract(epoch from max(${column}))::bigint)::text`;
  if (kind === 1 || kind === 2) {
    return `cast(cast(unix_timestamp(max(${column})) as signed) as char)`;
  }
  return `cast(cast((julianday(max(${column})) - 2440587.5) * 86400 as integer) as text)`;
}

function nowExpression(kind: SqlDialect): string {
  if (kind === 0 || kind === 1 || kind === 2) return 'now()';
  return "datetime('now')";
}

function relativeLowerBound(kind: SqlDialect, relative: RelativeTime): string {
  const amount = relative.amount;
  const unit = relative.unit;
  if (relative.storage === 'epochMs' || relative.storage === 'epochSec') {
    const factor: Record<RelativeTimeUnit, number> = {
      second: 1,
      minute: 60,
      hour: 3600,
      day: 86400,
    };
    const offset = amount * factor[unit] * (relative.storage === 'epochMs' ? 1000 : 1);
    return `(${currentEpochExpression(kind, relative.storage)} - ${offset})`;
  }
  if (kind === 0) return `(now() - interval '${amount} ${unit}s')`;
  if (kind === 1 || kind === 2) return `date_sub(now(), interval ${amount} ${unit})`;
  return `datetime('now', '-${amount} ${unit}s')`;
}

function currentEpochExpression(kind: SqlDialect, storage: 'epochMs' | 'epochSec'): string {
  if (kind === 0) {
    return storage === 'epochMs'
      ? '(extract(epoch from now()) * 1000)::bigint'
      : 'extract(epoch from now())::bigint';
  }
  if (kind === 1 || kind === 2) {
    return storage === 'epochMs'
      ? 'cast(unix_timestamp() * 1000 as signed)'
      : 'cast(unix_timestamp() as signed)';
  }
  return storage === 'epochMs'
    ? 'cast((julianday(\'now\') - 2440587.5) * 86400000 as integer)'
    : 'cast((julianday(\'now\') - 2440587.5) * 86400 as integer)';
}

function resolveDialect(query: QueryModel, override?: SqlDialect): SqlDialect | null {
  const kind = override ?? query.dialect ?? query.kind;
  return kind === 0 || kind === 1 || kind === 2 || kind === 3 ? kind : null;
}

function schemaColumnNames(
  schema: QuerySchemaInput | undefined,
): Map<string, Set<string> | null> {
  const result = new Map<string, Set<string> | null>();
  if (!schema) return result;

  const addTable = (table: QueryTableSchema) => {
    if (!isObject(table) || !isIdentifier(table.name)) return;
    const columns = Array.isArray(table.columns)
      ? new Set(
          table.columns
            .map((column) =>
              typeof column === 'string' ? column : isObject(column) && typeof column.name === 'string' ? column.name : '',
            )
            .filter(Boolean),
        )
      : null;
    const keys = [table.alias, table.name].filter((key): key is string => !!key);
    if (table.schema) keys.push(`${table.schema}.${table.name}`);
    for (const key of keys) result.set(key, columns);
  };

  if (Array.isArray(schema)) {
    for (const table of schema) addTable(table);
    return result;
  }
  if (isObject(schema)) {
    const tables = Array.isArray(schema.tables) ? schema.tables : [];
    for (const table of tables) addTable(table as QueryTableSchema);
    const columnsMap = isObject(schema.columns) ? schema.columns : {};
    for (const [key, columns] of Object.entries(columnsMap)) {
      result.set(
        key,
        Array.isArray(columns)
          ? new Set(
              columns
                .map((column) =>
                  typeof column === 'string' ? column : isObject(column) && typeof column.name === 'string' ? column.name : '',
                )
                .filter(Boolean),
            )
          : null,
      );
    }
  }
  return result;
}

/** 校验查询。valid 只表示可以生成/应用；warnings 不阻止应用。 */
export function validate(query: QueryModel, options: ValidateOptions = {}): ValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  if (!isObject(query)) {
    return { valid: false, errors: ['查询结构为空或不是对象'], warnings };
  }
  if (query.version !== QUERY_MODEL_VERSION) {
    errors.push(`不支持的查询快照版本：${String(query.version)}，请保留手写 SQL`);
  }
  const kind = resolveDialect(query, options.kind);
  if (kind === null) errors.push('数据源方言 kind 必须是 0、1、2 或 3');

  const expectKind = query.expectKind;
  if (![0, 1, 2, 3, 4].includes(expectKind)) {
    errors.push(`未知判据结果形态 expectKind：${String(expectKind)}`);
  }

  const main: Record<string, unknown> = isObject(query.mainTable) ? query.mainTable : {};
  const mainIsSql = main.source === 'sql';
  if (main.source !== undefined && main.source !== 'table' && main.source !== 'sql') {
    errors.push('主表来源必须是 table 或 sql');
  }
  if (mainIsSql) {
    const sourceError = validateSourceSql(main.sourceSql);
    if (sourceError) errors.push(sourceError);
    if (!isIdentifier(main.alias)) errors.push('SQL 数据集必须设置外层表别名');
    if (main.outputColumns !== undefined && !Array.isArray(main.outputColumns)) {
      errors.push('SQL 数据集输出列必须是数组');
    } else if (Array.isArray(main.outputColumns)) {
      const outputNames = new Set<string>();
      main.outputColumns.forEach((column, index) => {
        if (typeof column !== 'string' || !isIdentifier(column)) {
          errors.push(`SQL 数据集第 ${index + 1} 个输出列名无效`);
        } else if (outputNames.has(column)) {
          errors.push(`SQL 数据集输出列「${column}」重复，请保持唯一`);
        } else {
          outputNames.add(column);
        }
      });
    }
  } else if (!isIdentifier(main.name)) errors.push('请选择主表');
  if (!mainIsSql && !isOptionalIdentifier(main.alias)) {
    errors.push('主表别名包含非法 NUL 字符');
  }
  if (main.schema !== undefined && typeof main.schema === 'string' && main.schema.trim() && !isIdentifier(main.schema)) {
    errors.push('主表 schema 无效或包含 NUL 字符');
  } else if (main.schema !== undefined && typeof main.schema !== 'string') {
    errors.push('主表 schema 必须是字符串');
  }
  if (kind === 3 && typeof main.schema === 'string' && main.schema.trim()) {
    errors.push('SQLite 不支持在此生成器中保留 schema/附加数据库限定，请清空主表 schema 或保留手写 SQL');
  }
  const mainAlias = effectiveAlias(main);
  const aliases = new Set<string>();
  if (mainAlias) aliases.add(mainAlias);

  const joins = Array.isArray(query.joins) ? query.joins : [];
  if (!Array.isArray(query.joins)) errors.push('joins 必须是数组');
  joins.forEach((join, index) => {
    const path = `第 ${index + 1} 个 JOIN`;
    if (!isObject(join)) {
      errors.push(`${path} 结构无效`);
      return;
    }
    if (join.type !== 'inner' && join.type !== 'left') {
      errors.push(`${path} 只支持 INNER 或 LEFT JOIN`);
    }
    if (!isIdentifier(join.name)) errors.push(`${path} 缺少表名`);
    if (!isOptionalIdentifier(join.alias)) {
      errors.push(`${path} 别名包含非法 NUL 字符`);
    }
    if (join.schema !== undefined && typeof join.schema === 'string' && join.schema.trim() && !isIdentifier(join.schema)) {
      errors.push(`${path} 的 schema 无效或包含 NUL 字符`);
    } else if (join.schema !== undefined && typeof join.schema !== 'string') {
      errors.push(`${path} 的 schema 必须是字符串`);
    }
    if (kind === 3 && typeof join.schema === 'string' && join.schema.trim()) {
      errors.push(`${path} 的 schema/附加数据库限定无法在 SQLite 生成器中保留`);
    }
    const alias = effectiveAlias(join as TableSpec);
    if (!alias) return;
    if (aliases.has(alias)) {
      errors.push(`${path} 的表别名「${alias}」重复，请使用唯一别名`);
    }
    // ON 的左右两侧可按 UI 习惯交换，但必须一侧是已接入表、一侧是当前新表。
    const available = new Set([...aliases, alias]);
    aliases.add(alias);
    const on = Array.isArray(join.on) ? join.on : [];
    if (!Array.isArray(join.on) || on.length === 0) {
      errors.push(`${path} 至少需要一个等值关联条件，不允许无 ON 的 JOIN`);
    }
    on.forEach((key, keyIndex) => {
      const keyPath = `${path} 的第 ${keyIndex + 1} 个关联键`;
      if (!isObject(key)) {
        errors.push(`${keyPath} 结构无效`);
        return;
      }
      validateRef(key.left as ColumnRef, `${keyPath} 左键`, available, errors);
      validateRef(key.right as ColumnRef, `${keyPath} 右键`, available, errors);
      const leftTable = (key.left as ColumnRef)?.table;
      const rightTable = (key.right as ColumnRef)?.table;
      if (leftTable !== alias && rightTable !== alias) {
        errors.push(`${keyPath} 必须引用当前 JOIN 表「${alias}」，否则无法建立关联`);
      }
      if (leftTable === rightTable) {
        errors.push(`${keyPath} 必须是两张表之间的等值字段比较`);
      }
    });
  });

  const schemas = schemaColumnNames(options.schema);
  // schema 通常来自数据源元数据（只有原表名），而 AST 使用 t0/j0 等界面别名。
  // 按本次查询的 table.name/schema 把同一份列集合绑定到查询别名。
  for (const table of [query.mainTable, ...joins]) {
    if (!isObject(table)) continue;
    const alias = effectiveAlias(table as TableSpec);
    if (table.source === 'sql') {
      const outputColumns = Array.isArray(table.outputColumns)
        ? table.outputColumns.filter((column): column is string => typeof column === 'string')
        : [];
      schemas.set(alias, new Set(outputColumns));
      continue;
    }
    if (!isIdentifier(table.name) || schemas.has(alias)) continue;
    const source =
      (table.schema ? schemas.get(`${table.schema}.${table.name}`) : undefined) ??
      schemas.get(table.name);
    if (source !== undefined) schemas.set(alias, source);
  }
  // 表本身已在上面登记；这里再用 schema 映射检查字段。JOIN 校验时先用不带字段
  // 映射的调用检查连接顺序，随后统一检查所有 ON 字段，避免重复错误。
  joins.forEach((join, index) => {
    if (!isObject(join) || !Array.isArray(join.on)) return;
    join.on.forEach((key, keyIndex) => {
      if (!isObject(key)) return;
      validateRefWithSchema(key.left as ColumnRef, `第 ${index + 1} 个 JOIN 第 ${keyIndex + 1} 个键左键`, aliases, schemas, errors);
      validateRefWithSchema(key.right as ColumnRef, `第 ${index + 1} 个 JOIN 第 ${keyIndex + 1} 个键右键`, aliases, schemas, errors);
    });
  });

  if (query.filter !== null && query.filter !== undefined) {
    validateGroup(query.filter, '过滤条件', 1, aliases, schemas, errors);
  }

  validateResult(query, expectKind, aliases, schemas, errors, warnings);
  return { valid: errors.length === 0, errors, warnings };
}

function renameGroupTableRefs(group: ConditionGroup, previous: string, next: string): ConditionGroup {
  const rename = (ref: ColumnRef): ColumnRef =>
    ref.table === previous ? { ...ref, table: next } : ref;
  return {
    ...group,
    children: group.children.map((child) => {
      if ('children' in child) return renameGroupTableRefs(child, previous, next);
      return {
        ...child,
        field: rename(child.field),
        ...(child.right?.kind === 'field'
          ? { right: { ...child.right, field: rename(child.right.field) } }
          : {}),
      };
    }),
  };
}

function renameResultTableRefs(result: QueryResult, previous: string, next: string): QueryResult {
  const rename = (ref: ColumnRef): ColumnRef =>
    ref.table === previous ? { ...ref, table: next } : ref;
  switch (result.kind) {
    case 'exists':
      return { ...result, columns: result.columns?.map((column) => ({ ...rename(column), outputAlias: column.outputAlias })) };
    case 'count':
    case 'freshness':
    case 'rowset':
      return { ...result, column: result.column ? rename(result.column) : result.column };
    case 'scalar':
      return {
        ...result,
        column: result.column ? rename(result.column) : result.column,
        orderBy: result.orderBy?.map((order) => ({ ...order, field: rename(order.field) })),
      };
  }
}

/**
 * 修改表别名时同步迁移 AST 中所有对该表的引用。
 * 只改 table 限定符，不清空字段，也不改输出列别名和原 SQL 文本。
 */
export function renameTableAliasReferences(
  query: QueryModel,
  previous: string,
  next: string,
): QueryModel {
  if (!previous || !next || previous === next) return query;
  const rename = (ref: ColumnRef): ColumnRef =>
    ref.table === previous ? { ...ref, table: next } : ref;
  return {
    ...query,
    joins: query.joins.map((join) => ({
      ...join,
      on: join.on.map((key) => ({ left: rename(key.left), right: rename(key.right) })),
    })),
    filter: query.filter ? renameGroupTableRefs(query.filter, previous, next) : query.filter,
    result: renameResultTableRefs(query.result, previous, next),
  };
}

function validateRef(
  ref: ColumnRef | null | undefined,
  path: string,
  aliases: Set<string>,
  errors: string[],
): void {
  if (!isObject(ref)) {
    errors.push(`${path} 缺少字段`);
    return;
  }
  if (!isIdentifier(ref.table)) {
    errors.push(`${path} 缺少表别名，所有字段都必须明确归属`);
    return;
  }
  if (!isIdentifier(ref.column)) {
    errors.push(`${path} 缺少字段名`);
    return;
  }
  if (!aliases.has(ref.table)) {
    errors.push(`${path} 引用了不存在或已移除的表别名「${ref.table}」`);
  }
}

function validateRefWithSchema(
  ref: ColumnRef | null | undefined,
  path: string,
  aliases: Set<string>,
  schemas: Map<string, Set<string> | null>,
  errors: string[],
): void {
  validateRef(ref, path, aliases, errors);
  if (!isObject(ref) || !isIdentifier(ref.table) || !isIdentifier(ref.column)) return;
  if (!aliases.has(ref.table)) return;
  const columns = schemas.get(ref.table);
  if (columns && !columns.has(ref.column)) {
    errors.push(`${path} 的字段「${ref.table}.${ref.column}」不存在于已提供的表结构中`);
  }
}

function validateGroup(
  node: unknown,
  path: string,
  depth: number,
  aliases: Set<string>,
  schemas: Map<string, Set<string> | null>,
  errors: string[],
): void {
  if (!isObject(node) || !Array.isArray(node.children)) {
    errors.push(`${path} 结构无效：条件组必须包含 children 数组`);
    return;
  }
  if (depth > MAX_CONDITION_GROUP_DEPTH) {
    errors.push(`${path} 嵌套超过 ${MAX_CONDITION_GROUP_DEPTH} 层，最多支持两层条件组`);
    return;
  }
  if (node.combinator !== 'and' && node.combinator !== 'or') {
    errors.push(`${path} 的组逻辑必须是 AND 或 OR`);
  }
  if (node.children.length === 0) {
    errors.push(`${path} 是空条件组，请添加条件或删除该组`);
    return;
  }
  node.children.forEach((child, index) => {
    const childPath = `${path} 第 ${index + 1} 项`;
    if (!isObject(child)) {
      errors.push(`${childPath} 结构无效`);
      return;
    }
    if (Array.isArray(child.children)) {
      validateGroup(child, childPath, depth + 1, aliases, schemas, errors);
    } else {
      validateCondition(child as unknown as AtomicCondition, childPath, aliases, schemas, errors);
    }
  });
}

function validateCondition(
  condition: AtomicCondition,
  path: string,
  aliases: Set<string>,
  schemas: Map<string, Set<string> | null>,
  errors: string[],
): void {
  if (!isObject(condition)) return;
  validateRefWithSchema(condition.field, `${path} 字段`, aliases, schemas, errors);
  const op = condition.op;
  if (!FILTER_OPERATORS.includes(op)) {
    errors.push(`${path} 含未知操作符「${String(op)}」`);
    return;
  }
  const right = condition.right;
  if (NULL_OPERATORS.includes(op)) {
    if (right !== undefined && right !== null) {
      errors.push(`${path} 的 ${op} 不需要右侧值`);
    }
    return;
  }
  if (!isObject(right)) {
    errors.push(`${path} 缺少右侧值`);
    return;
  }
  if (right.kind === 'field') {
    if (!FIELD_RIGHT_OPERATORS.includes(op)) {
      errors.push(`${path} 的操作符 ${op} 不支持字段作为右侧值`);
      return;
    }
    validateRefWithSchema(right.field, `${path} 比较字段`, aliases, schemas, errors);
    return;
  }
  if (right.kind === 'relativeTime') {
    if (op !== 'gte') {
      errors.push(`${path} 的相对时间仅用于「大于等于（最近 N 时间）」条件`);
      return;
    }
    const relative = right.relativeTime;
    if (!isObject(relative)) {
      errors.push(`${path} 缺少相对时间配置`);
      return;
    }
    if (
      typeof relative.amount !== 'number' ||
      !Number.isSafeInteger(relative.amount) ||
      relative.amount <= 0
    ) {
      errors.push(`${path} 的相对时间数量必须是正整数`);
    }
    if (!RELATIVE_UNITS.includes(relative.unit)) {
      errors.push(`${path} 的相对时间单位无效`);
    }
    if (
      relative.storage !== undefined &&
      relative.storage !== 'timestamp' &&
      relative.storage !== 'epochMs' &&
      relative.storage !== 'epochSec'
    ) {
      errors.push(`${path} 的相对时间存储形式无效`);
    }
    if (
      typeof relative.amount === 'number' &&
      Number.isSafeInteger(relative.amount) &&
      relative.amount > 0 &&
      (relative.storage === 'epochMs' || relative.storage === 'epochSec') &&
      RELATIVE_UNITS.includes(relative.unit)
    ) {
      const factor: Record<RelativeTimeUnit, number> = { second: 1, minute: 60, hour: 3600, day: 86400 };
      const offset = relative.amount * factor[relative.unit] * (relative.storage === 'epochMs' ? 1000 : 1);
      if (!Number.isSafeInteger(offset)) errors.push(`${path} 的相对时间偏移过大，请缩小数量`);
    }
    return;
  }
  if (right.kind !== 'value') {
    errors.push(`${path} 的右侧类型必须是 value、field 或 relativeTime`);
    return;
  }

  const valueType = right.valueType;
  if (valueType !== undefined && valueType !== 'text' && valueType !== 'number') {
    errors.push(`${path} 的值类型必须是 text 或 number`);
    return;
  }
  const raw = right.value;
  if (op === 'in' || op === 'not_in') {
    if (!Array.isArray(raw)) {
      errors.push(`${path} 的 IN/NOT IN 值必须是数组`);
      return;
    }
    if (raw.length === 0) {
      errors.push(`${path} 的 IN/NOT IN 不能为空`);
      return;
    }
    raw.forEach((item, index) => {
      validatePrimitive(item, valueType, `${path} 第 ${index + 1} 个 IN 值`, errors);
    });
    return;
  }
  if (op === 'between') {
    if (!Array.isArray(raw) || raw.length !== 2) {
      errors.push(`${path} 的 BETWEEN 必须且只能包含下限、上限两个边界`);
      return;
    }
    const numeric = valueType === 'number' || valueType === undefined;
    raw.forEach((item, index) => {
      validatePrimitive(item, numeric ? 'number' : valueType, `${path} 的${index === 0 ? '下' : '上'}边界`, errors);
    });
    const [min, max] = raw;
    if (
      numeric &&
      isConditionNumber(min) &&
      isConditionNumber(max) &&
      isDecimal(String(min)) &&
      isDecimal(String(max)) &&
      compareDecimal(String(min), String(max)) > 0
    ) {
      errors.push(`${path} 的 BETWEEN 下限 ${String(min).trim()} 大于上限 ${String(max).trim()}`);
    }
    return;
  }
  if (Array.isArray(raw)) {
    errors.push(`${path} 的 ${op} 只接受单个值，不能使用数组`);
    return;
  }
  validatePrimitive(raw, valueType, `${path} 的值`, errors);
}

function isConditionNumber(value: unknown): value is string | number {
  return (typeof value === 'string' && value.trim().length > 0) || typeof value === 'number';
}

function validatePrimitive(
  value: unknown,
  valueType: ValueType | undefined,
  path: string,
  errors: string[],
): void {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) errors.push(`${path} 必须是有限数字`);
    if (valueType === 'number' && !isDecimal(String(value))) {
      errors.push(`${path} 不是合法数字`);
    }
    return;
  }
  if (typeof value !== 'string') {
    errors.push(`${path} 必须是文本或数字`);
    return;
  }
  if (!value.trim()) {
    errors.push(`${path} 不能为空`);
    return;
  }
  if (valueType === 'number' && !isDecimal(value)) {
    errors.push(`${path}「${value}」不是合法数字`);
  }
  if (value.includes('\0')) errors.push(`${path} 包含非法 NUL 字符`);
}

function validateResult(
  query: QueryModel,
  expectKind: ExpectKind,
  aliases: Set<string>,
  schemas: Map<string, Set<string> | null>,
  errors: string[],
  warnings: string[],
): void {
  const result = (isObject(query.result) ? query.result : {}) as unknown as QueryResult;
  const expectedResultKind = ['exists', 'count', 'scalar', 'freshness', 'rowset'][expectKind];
  if (result.kind !== expectedResultKind) {
    errors.push(`expectKind=${String(expectKind)} 需要 ${expectedResultKind} 返回形态，实际为 ${String(result.kind)}`);
    return;
  }
  const alias = result.outputAlias;
  if (!isOptionalIdentifier(alias)) errors.push('结果输出列名包含非法 NUL 字符');

  if (query.keepSourceProjection) {
    if (expectKind !== 0 || result.kind !== 'exists') {
      errors.push('保留 SQL 数据集投影仅适用于“存在异常行”判据');
    }
    if (query.mainTable?.source !== 'sql') {
      errors.push('保留来源投影只能用于 SQL 数据集主表');
    }
    if (result.kind === 'exists') {
      if ((result.columns?.length ?? 0) > 0) {
        errors.push('保留来源投影时不能再指定返回列；请关闭该模式后逐列配置');
      }
      if (result.distinct) errors.push('保留来源投影时不能使用 DISTINCT');
      if (result.outputAlias) errors.push('保留来源投影时不能设置单一结果别名');
    }
  }

  if (result.kind === 'exists') {
    if (result.columns !== undefined && !Array.isArray(result.columns)) {
      errors.push('exists 的 columns 必须是数组');
      return;
    }
    (result.columns as ResultColumn[] | undefined)?.forEach((column, index) => {
      validateRefWithSchema(column, `明细第 ${index + 1} 列`, aliases, schemas, errors);
      if (column?.outputAlias !== undefined && !isOptionalIdentifier(column.outputAlias)) {
        errors.push(`明细第 ${index + 1} 列的输出别名包含非法 NUL 字符`);
      }
    });
    return;
  }

  if (result.kind === 'count') {
    if (result.column) {
      validateRefWithSchema(result.column as ColumnRef, '计数列', aliases, schemas, errors);
      if (result.distinct !== true) {
        // count(column) 本身会排除 NULL；distinct 只有用户明确选择时才生成。
      }
    } else if (result.distinct === true) {
      errors.push('count(*) 不能使用 DISTINCT；请先指定计数列');
    }
    return;
  }

  if (result.kind === 'scalar') {
    if (!result.column) {
      errors.push('请选择单值取值字段');
    } else {
      validateRefWithSchema(result.column as ColumnRef, '单值取值字段', aliases, schemas, errors);
    }
    if (!SCALAR_AGGREGATIONS.includes(result.aggregation)) {
      errors.push(`未知单值聚合方式：${String(result.aggregation)}`);
    }
    const orderBy = Array.isArray(result.orderBy) ? result.orderBy : [];
    if (result.aggregation === 'first') {
      if (orderBy.length === 0) {
        warnings.push('第一行取值未配置排序，返回哪一行不确定；建议增加排序字段');
      }
      if (result.limit === null || result.limit === undefined) {
        if (result.legacy === true) {
          warnings.push('旧 SQL 的第一行/单字段查询没有 LIMIT 1；已保留原形态，若命中多行将按结果集契约判为执行失败');
        } else {
          errors.push('第一行取值必须明确 LIMIT 1，避免返回多行');
        }
      } else if (result.limit !== 1) {
        errors.push('第一行取值的 LIMIT 必须为 1');
      }
      orderBy.forEach((order, index) => {
        validateRefWithSchema(order?.field, `排序第 ${index + 1} 字段`, aliases, schemas, errors);
        if (order?.direction !== 'asc' && order?.direction !== 'desc') {
          errors.push(`排序第 ${index + 1} 项方向必须是 asc 或 desc`);
        }
      });
    } else {
      if (orderBy.length > 0) {
        errors.push('max/min/sum/avg 聚合不能同时保留排序字段');
      }
      if (result.limit !== undefined && result.limit !== null && result.limit !== 1) {
        errors.push('单行聚合查询的 LIMIT 只能为 1 或留空');
      }
    }
    return;
  }

  if (result.kind === 'freshness') {
    if (!result.column) {
      errors.push('请选择新鲜度时间字段');
    } else {
      validateRefWithSchema(result.column as ColumnRef, '新鲜度时间字段', aliases, schemas, errors);
    }
    if (result.storage !== 'timestamp' && result.storage !== 'epochMs' && result.storage !== 'epochSec') {
      errors.push('新鲜度字段存储形式必须是 timestamp、epochMs 或 epochSec');
    }
    if (result.output !== 'epochMs' && result.output !== 'epochSec') {
      errors.push('新鲜度输出单位必须是 epochMs 或 epochSec');
    }
    if (result.storage === 'epochMs' && result.output === 'epochSec') {
      errors.push('epochMs 数字时间列不能直接按秒输出，请同步时间单位或改用数据库时间字段');
    }
    if (result.storage === 'epochSec' && result.output === 'epochMs') {
      errors.push('epochSec 数字时间列不能直接按毫秒输出，请同步时间单位或改用数据库时间字段');
    }
    return;
  }

  if (result.kind === 'rowset') {
    if (!result.column) {
      errors.push('结果集一致必须选择唯一 key 字段');
    } else {
      validateRefWithSchema(result.column as ColumnRef, 'rowset key 字段', aliases, schemas, errors);
    }
  }
}

function renderLiteral(kind: SqlDialect, right: Extract<ConditionRight, { kind: 'value' }>, value: ConditionPrimitive, op: FilterOperator): string {
  const numeric =
    right.valueType === 'number' ||
    (right.valueType === undefined && (op === 'between' || typeof value === 'number'));
  return valueSql(kind, value, numeric);
}

function renderCondition(kind: SqlDialect, condition: AtomicCondition): string {
  const left = columnSql(kind, condition.field);
  const op = condition.op;
  if (op === 'is_null') return `${left} is null`;
  if (op === 'not_null') return `${left} is not null`;
  const right = condition.right;
  if (!isObject(right)) return left; // 无效查询不会进入生成阶段，这里仅为类型兜底。

  if (right.kind === 'field') {
    const operators: Record<string, string> = {
      eq: '=',
      ne: '<>',
      gt: '>',
      gte: '>=',
      lt: '<',
      lte: '<=',
    };
    return `${left} ${operators[op]} ${columnSql(kind, right.field)}`;
  }

  if (right.kind === 'relativeTime') {
    const lower = relativeLowerBound(kind, right.relativeTime);
    const now = right.relativeTime.storage === 'epochMs' || right.relativeTime.storage === 'epochSec'
      ? currentEpochExpression(kind, right.relativeTime.storage)
      : nowExpression(kind);
    return `(${left} >= ${lower} and ${left} <= ${now})`;
  }

  if (op === 'in' || op === 'not_in') {
    const values = right.value as ConditionPrimitive[];
    const list = values.map((value) => renderLiteral(kind, right, value, op)).join(', ');
    return `${left} ${op === 'in' ? 'in' : 'not in'} (${list})`;
  }
  if (op === 'between') {
    const values = right.value as ConditionPrimitive[];
    return `${left} between ${renderLiteral(kind, right, values[0], op)} and ${renderLiteral(kind, right, values[1], op)}`;
  }

  const operators: Record<string, string> = {
    eq: '=',
    ne: '<>',
    gt: '>',
    gte: '>=',
    lt: '<',
    lte: '<=',
    like: 'like',
    not_like: 'not like',
  };
  if (op === 'like' || op === 'not_like' || op === 'starts_with' || op === 'ends_with') {
    const raw = String(right.value);
    // 统一用 ! 作 ESCAPE，避免 MySQL 反斜杠转义差异；用户输入里的 %/_/!
    // 都按普通字符匹配，只有我们添加的前后 % 是通配符。
    const escaped = raw.replace(/[!%_]/g, (character) => `!${character}`);
    const pattern =
      op === 'starts_with' ? `${escaped}%` : op === 'ends_with' ? `%${escaped}` : `%${escaped}%`;
    const sqlOp = op === 'not_like' ? 'not like' : 'like';
    return `${left} ${sqlOp} ${valueSql(kind, pattern, false)} escape '!'`;
  }
  return `${left} ${operators[op]} ${renderLiteral(kind, right, right.value as ConditionPrimitive, op)}`;
}

function renderGroup(kind: SqlDialect, group: ConditionGroup): string {
  return group.children
    .map((child) => {
      if ('children' in child) return `(${renderGroup(kind, child)})`;
      return renderCondition(kind, child);
    })
    .join(` ${group.combinator} `);
}

function resultAliasSql(kind: SqlDialect, result: QueryResult, expression: string): string {
  return result.outputAlias?.trim()
    ? `${expression} as ${quoteIdentifier(kind, result.outputAlias.trim())}`
    : expression;
}

function renderSelect(kind: SqlDialect, query: QueryModel): string {
  const result = query.result;
  const shouldCast = result.castText !== false;
  if (result.kind === 'exists') {
    if (query.keepSourceProjection) {
      return `select ${quoteIdentifier(kind, effectiveAlias(query.mainTable))}.*`;
    }
    const distinct = result.distinct ? 'distinct ' : '';
    const columns = result.columns?.length
      ? result.columns
          .map((column) => {
            const field = columnSql(kind, column);
            return column.outputAlias?.trim()
              ? `${field} as ${quoteIdentifier(kind, column.outputAlias.trim())}`
              : field;
          })
          .join(', ')
      : '*';
    return `select ${distinct}${columns}`;
  }
  if (result.kind === 'count') {
    const column = result.column ? columnSql(kind, result.column) : '*';
    const distinct = result.distinct && result.column ? 'distinct ' : '';
    const expression = `count(${distinct}${column})`;
    const rendered = shouldCast ? castText(kind, expression) : expression;
    return `select ${resultAliasSql(kind, result, rendered)}`;
  }
  if (result.kind === 'scalar') {
    const column = columnSql(kind, result.column as ColumnRef);
    const expression = result.aggregation === 'first' ? column : `${result.aggregation}(${column})`;
    const rendered = shouldCast ? castText(kind, expression) : expression;
    return `select ${resultAliasSql(kind, result, rendered)}`;
  }
  if (result.kind === 'freshness') {
    const column = columnSql(kind, result.column as ColumnRef);
    let expression: string;
    if (result.storage === 'timestamp') {
      expression = result.output === 'epochSec' ? epochSecMax(kind, column) : epochMsMax(kind, column);
      // 两个 helper 已返回 text，不能再次 cast。
      return `select ${resultAliasSql(kind, result, expression)}`;
    }
    expression = `max(${column})`;
    const rendered = shouldCast ? castText(kind, expression) : expression;
    return `select ${resultAliasSql(kind, result, rendered)}`;
  }
  const column = columnSql(kind, result.column as ColumnRef);
  const distinct = result.distinct === false ? '' : 'distinct ';
  const expression = shouldCast ? castText(kind, column) : column;
  return `select ${distinct}${resultAliasSql(kind, result, expression)}`;
}

/** 生成单行单列 SQL（exists 除外）。校验失败时返回空 SQL 和中文错误。 */
export function buildSql(query: QueryModel, options: BuildSqlOptions | SqlDialect = {}): BuildSqlResult {
  const normalizedOptions: BuildSqlOptions = typeof options === 'number' ? { kind: options } : options;
  const validation = validate(query, normalizedOptions);
  if (!validation.valid || !isObject(query)) {
    return { sql: '', ...validation, error: validation.errors[0] ?? '查询配置无效' };
  }
  const kind = resolveDialect(query, normalizedOptions.kind) as SqlDialect;
  const mainAlias = effectiveAlias(query.mainTable);
  const mainReference = tableReference(kind, query.mainTable);
  const mainHasExplicitAlias = query.mainTable.source === 'sql' || !!query.mainTable.alias?.trim();
  const from = `${mainReference}${mainHasExplicitAlias ? ` as ${quoteIdentifier(kind, mainAlias)}` : ''}`;
  const joins = query.joins
    .map((join) => {
      const alias = effectiveAlias(join);
      const table = `${tableReference(kind, join)}${join.alias?.trim() ? ` as ${quoteIdentifier(kind, alias)}` : ''}`;
      const on = join.on
        .map((key) => `${columnSql(kind, key.left)} = ${columnSql(kind, key.right)}`)
        .join(' and ');
      return `${join.type} join ${table} on ${on}`;
    })
    .join(' ');
  const where = query.filter?.children.length ? ` where ${renderGroup(kind, query.filter)}` : '';
  let order = '';
  let limit = '';
  if (query.result.kind === 'scalar' && query.result.aggregation === 'first') {
    const orderBy = query.result.orderBy ?? [];
    if (orderBy.length) {
      order = ` order by ${orderBy
        .map((item) => `${columnSql(kind, item.field)} ${item.direction}`)
        .join(', ')}`;
    }
  }
  if (query.result.kind === 'scalar' && query.result.limit === 1) limit = ' limit 1';
  const sql = `${renderSelect(kind, query)} from ${from}${joins ? ` ${joins}` : ''}${where}${order}${limit}`;
  const timeFormat = query.result.kind === 'freshness' ? query.result.output : undefined;
  return {
    sql,
    ...validation,
    error: null,
    ...(timeFormat ? { timeFormat } : {}),
  };
}

export type BuildSqlOptions = Omit<ValidateOptions, 'kind'> & { kind?: SqlDialect };

/** 默认图形草稿；主表为空、字段待选择，但结构可直接被 UI 修改和快照保存。 */
export function createDefaultQuery(
  expectKind: ExpectKind = 0,
  dialect: SqlDialect = 0,
): QueryModel {
  const resultByKind: Record<ExpectKind, QueryResult> = {
    0: { kind: 'exists', columns: [], distinct: false, castText: false },
    1: { kind: 'count', column: null, distinct: false, castText: true },
    2: {
      kind: 'scalar',
      column: null,
      aggregation: 'first',
      orderBy: [],
      limit: 1,
      legacy: false,
      castText: true,
    },
    3: {
      kind: 'freshness',
      column: null,
      storage: 'timestamp',
      output: 'epochMs',
      castText: true,
    },
    4: { kind: 'rowset', column: null, distinct: true, castText: true },
  };
  return {
    version: QUERY_MODEL_VERSION,
    expectKind,
    dialect,
    mainTable: { schema: '', name: '', alias: 't0' },
    joins: [],
    filter: null,
    result: resultByKind[expectKind],
  };
}

export default createDefaultQuery;

// ============================================================================
// 保守旧 SQL 解析器
// ============================================================================

type TokenType = 'word' | 'identifier' | 'string' | 'number' | 'symbol';

interface Token {
  type: TokenType;
  text: string;
}

class LegacySqlError extends Error {}

function unsupported(reason: string): ParseLegacyResult {
  return { status: 'unsupported', reason };
}

function tokenize(sql: string, kind: SqlDialect): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const fail = (message: string): never => {
    throw new LegacySqlError(`${message}（位置 ${i + 1}）`);
  };
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '-' && sql[i + 1] === '-') {
      // MySQL/Doris 要求第二个短横线后是空白或控制符，`1--2` 仍是表达式；
      // PG/SQLite 的 `--` 则始终开始单行注释。无法把 `1--2` 当注释跳过。
      const next = sql[i + 2];
      if ((kind !== 1 && kind !== 2) || next === undefined || /[\s\x00-\x1f]/.test(next)) {
        const end = sql.indexOf('\n', i + 2);
        i = end < 0 ? sql.length : end + 1;
        continue;
      }
    }
    if (ch === '/' && sql[i + 1] === '*') {
      if (sql[i + 2] === '!') fail('不支持可执行的 MySQL 版本注释');
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) fail('块注释未结束');
      i = end + 2;
      continue;
    }
    if (ch === '"' && (kind === 1 || kind === 2)) {
      // MySQL 默认把双引号当字符串，但 ANSI_QUOTES 模式下又是标识符；在没有
      // 会话 sql_mode 信息时拒绝猜测，避免把字符串条件误读成字段比较。
      fail('MySQL 双引号的含义依赖 sql_mode，请改用单引号字符串或反引号标识符');
    }
    if (
      ch === "'" ||
      (ch === '"' && (kind === 0 || kind === 3)) ||
      (ch === '`' && (kind === 1 || kind === 2)) ||
      (ch === '[' && kind === 3)
    ) {
      const quote = ch === '[' ? ']' : ch;
      const start = i;
      i += 1;
      let value = '';
      let closed = false;
      while (i < sql.length) {
        const current = sql[i];
        if (kind !== 0 && kind !== 3 && quote === "'" && current === '\\') {
          const next = sql[i + 1];
          const escapes: Record<string, string> = {
            '0': '\0', n: '\n', r: '\r', t: '\t', Z: '\x1a',
            '\\': '\\', "'": "'", '"': '"',
          };
          if (next !== undefined) {
            if (!(next in escapes)) {
              fail(`不支持的 MySQL 字符串转义 \\${next}，请保留手写 SQL`);
            }
            value += escapes[next];
            i += 2;
            continue;
          }
        }
        if (current === quote) {
          if (sql[i + 1] === quote && quote !== ']') {
            value += quote;
            i += 2;
            continue;
          }
          i += 1;
          closed = true;
          break;
        }
        value += current;
        i += 1;
      }
      if (!closed) {
        i = start;
        fail('引号未结束');
      }
      tokens.push({ type: quote === "'" ? 'string' : 'identifier', text: value });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(sql[i + 1] ?? ''))) {
      const start = i;
      i += 1;
      while (i < sql.length && /[0-9.]/.test(sql[i])) i += 1;
      tokens.push({ type: 'number', text: sql.slice(start, i) });
      continue;
    }
    if (/[A-Za-z_$\u0080-\uffff]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < sql.length && /[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i])) i += 1;
      tokens.push({ type: 'word', text: sql.slice(start, i) });
      continue;
    }
    const two = sql.slice(i, i + 2);
    if (['<=', '>=', '<>', '!=', '||', '::'].includes(two)) {
      tokens.push({ type: 'symbol', text: two });
      i += 2;
      continue;
    }
    if ('(),.*;=<>+-/:'.includes(ch)) {
      tokens.push({ type: 'symbol', text: ch });
      i += 1;
      continue;
    }
    fail(`无法识别字符「${ch}」`);
  }
  return tokens;
}

function isWord(token: Token | undefined, word: string): boolean {
  return token?.type === 'word' && token.text.toLowerCase() === word;
}

const SQL_NON_COLUMN_WORDS = new Set([
  'null',
  'true',
  'false',
  'unknown',
  'default',
  'current_date',
  'current_time',
  'current_timestamp',
  'current_user',
  'current_catalog',
  'current_schema',
  'current_role',
  'session_user',
  'system_user',
  'local time',
  'localtime',
  'localtimestamp',
  'case',
  'when',
  'then',
  'else',
  'end',
  'exists',
]);

function isIdentifierToken(token: Token | undefined): boolean {
  return !!token && (token.type === 'word' || token.type === 'identifier');
}

/** 未加引号的 SQL 关键字/常量不能仅凭形态当成字段；引号标识符不受此限制。 */
function isColumnToken(token: Token | undefined): token is Token {
  if (!token || (token.type !== 'word' && token.type !== 'identifier')) return false;
  return !(token.type === 'word' && SQL_NON_COLUMN_WORDS.has(token.text.toLowerCase()));
}

function findTopLevelWord(tokens: Token[], start: number, word: string): number {
  let depth = 0;
  for (let i = start; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token.text === '(') depth += 1;
    else if (token.text === ')') depth -= 1;
    else if (depth === 0 && isWord(token, word)) return i;
  }
  return -1;
}

function matchingParen(tokens: Token[], openIndex: number): number {
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    if (tokens[i].text === '(') depth += 1;
    else if (tokens[i].text === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  throw new LegacySqlError('括号不配对');
}

function splitTopLevelCommas(tokens: Token[]): Token[][] {
  const parts: Token[][] = [];
  let current: Token[] = [];
  let depth = 0;
  for (const token of tokens) {
    if (token.text === '(') depth += 1;
    if (token.text === ')') depth -= 1;
    if (token.text === ',' && depth === 0) {
      parts.push(current);
      current = [];
    } else {
      current.push(token);
    }
  }
  if (depth !== 0) throw new LegacySqlError('括号不配对');
  parts.push(current);
  return parts;
}

function parseColumnTokens(tokens: Token[], mainAlias: string): ColumnRef | null {
  if (tokens.length === 1 && isColumnToken(tokens[0])) {
    return { table: mainAlias, column: tokens[0].text };
  }
  if (
    tokens.length === 3 &&
    isColumnToken(tokens[0]) &&
    tokens[1].text === '.' &&
    isColumnToken(tokens[2])
  ) {
    return { table: tokens[0].text, column: tokens[2].text };
  }
  return null;
}

function parseColumnAt(tokens: Token[], start: number, mainAlias: string): { field: ColumnRef; next: number } | null {
  if (!isColumnToken(tokens[start])) return null;
  if (tokens[start + 1]?.text === '.') {
    if (!isColumnToken(tokens[start + 2])) return null;
    return {
      field: { table: tokens[start].text, column: tokens[start + 2].text },
      next: start + 3,
    };
  }
  return { field: { table: mainAlias, column: tokens[start].text }, next: start + 1 };
}

function parseLiteralTokens(
  tokens: Token[],
  start: number,
): { value: ConditionPrimitive; valueType: ValueType; next: number } | null {
  let index = start;
  let sign = '';
  if (tokens[index]?.text === '+' || tokens[index]?.text === '-') {
    sign = tokens[index].text;
    index += 1;
  }
  const token = tokens[index];
  if (!token) return null;
  if (token.type === 'string') {
    if (sign) return null;
    return { value: token.text, valueType: 'text', next: index + 1 };
  }
  if (token.type === 'number' && isDecimal(`${sign}${token.text}`)) {
    return { value: `${sign}${token.text}`, valueType: 'number', next: index + 1 };
  }
  return null;
}

class ConditionParser {
  private pos = 0;
  private readonly tokens: Token[];
  private readonly mainAlias: string;

  constructor(tokens: Token[], mainAlias: string) {
    this.tokens = tokens;
    this.mainAlias = mainAlias;
  }

  parse(): FilterNode {
    if (!this.tokens.length) throw new LegacySqlError('WHERE 条件为空');
    const node = this.parseOr();
    if (this.pos !== this.tokens.length) {
      throw new LegacySqlError(`无法识别 WHERE 中「${this.tokens[this.pos]?.text ?? ''}」附近的片段`);
    }
    return node;
  }

  private parseOr(): FilterNode {
    const children: FilterNode[] = [this.parseAnd()];
    while (isWord(this.tokens[this.pos], 'or')) {
      this.pos += 1;
      children.push(this.parseAnd());
    }
    return children.length === 1 ? children[0] : { combinator: 'or', children };
  }

  private parseAnd(): FilterNode {
    let left = this.parsePrimary();
    const children: FilterNode[] = [left];
    while (isWord(this.tokens[this.pos], 'and')) {
      // BETWEEN 已在 parseAtomic 内消费自己的 AND；走到这里的都是组间 AND。
      this.pos += 1;
      const right = this.parsePrimary();
      children.push(right);
    }
    if (children.length === 1) return left;
    return { combinator: 'and', children };
  }

  private parsePrimary(): FilterNode {
    if (this.tokens[this.pos]?.text === '(') {
      const open = this.pos;
      const close = matchingParen(this.tokens, open);
      // 只把当前括号内的 token 交给子解析器，避免把 BETWEEN 的 AND 错当组间 AND。
      const inner = this.tokens.slice(open + 1, close);
      const nested = new ConditionParser(inner, this.mainAlias).parse();
      this.pos = close + 1;
      return nested;
    }
    return this.parseAtomic();
  }

  private parseAtomic(): AtomicCondition {
    const parsedLeft = parseColumnAt(this.tokens, this.pos, this.mainAlias);
    if (!parsedLeft) throw new LegacySqlError('WHERE 左侧只支持简单字段引用');
    this.pos = parsedLeft.next;
    const field = parsedLeft.field;
    const token = this.tokens[this.pos];
    if (!token) throw new LegacySqlError(`字段 ${field.column} 后缺少操作符`);

    if (isWord(token, 'is')) {
      this.pos += 1;
      const negate = isWord(this.tokens[this.pos], 'not');
      if (negate) this.pos += 1;
      if (!isWord(this.tokens[this.pos], 'null')) throw new LegacySqlError('IS 后只支持 NULL');
      this.pos += 1;
      return { field, op: negate ? 'not_null' : 'is_null' };
    }

    let negate = false;
    if (isWord(token, 'not')) {
      negate = true;
      this.pos += 1;
    }
    const opToken = this.tokens[this.pos];
    if (!opToken) throw new LegacySqlError(`字段 ${field.column} 后缺少操作符`);
    const opText = opToken.text.toLowerCase();
    this.pos += 1;

    if (opText === 'in') {
      if (negate) {
        // 已消费 NOT，下面统一用 not_in。
      }
      if (this.tokens[this.pos]?.text !== '(') throw new LegacySqlError('IN 后缺少括号列表');
      const close = matchingParen(this.tokens, this.pos);
      const inner = this.tokens.slice(this.pos + 1, close);
      const parts = splitTopLevelCommas(inner);
      if (!parts.length || parts.some((part) => part.length === 0)) {
        throw new LegacySqlError('IN 列表为空或格式不正确');
      }
      const values: ConditionPrimitive[] = [];
      let valueType: ValueType | undefined;
      for (const part of parts) {
        const literal = parseLiteralTokens(part, 0);
        if (!literal || literal.next !== part.length) throw new LegacySqlError('IN 只支持简单字面量列表');
        if (valueType && valueType !== literal.valueType) {
          throw new LegacySqlError('IN 列表混用文本和数字，无法可靠恢复统一值类型');
        }
        valueType = literal.valueType;
        values.push(literal.value);
      }
      this.pos = close + 1;
      return { field, op: negate ? 'not_in' : 'in', right: { kind: 'value', value: values, valueType } };
    }

    if (opText === 'like') {
      return this.parseLike(field, negate);
    }

    if (negate) throw new LegacySqlError(`不支持的 NOT ${opText.toUpperCase()} 表达式`);

    if (opText === 'between') {
      const min = parseLiteralTokens(this.tokens, this.pos);
      if (!min) throw new LegacySqlError('BETWEEN 下限必须是字面量');
      this.pos = min.next;
      if (!isWord(this.tokens[this.pos], 'and')) throw new LegacySqlError('BETWEEN 缺少 AND');
      this.pos += 1;
      const max = parseLiteralTokens(this.tokens, this.pos);
      if (!max) throw new LegacySqlError('BETWEEN 上限必须是字面量');
      if (min.valueType !== max.valueType) throw new LegacySqlError('BETWEEN 两个边界的类型不一致');
      this.pos = max.next;
      return {
        field,
        op: 'between',
        right: { kind: 'value', value: [min.value, max.value], valueType: min.valueType },
      };
    }

    const operators: Record<string, FilterOperator> = {
      '=': 'eq',
      '==': 'eq',
      '<>': 'ne',
      '!=': 'ne',
      '>': 'gt',
      '>=': 'gte',
      '<': 'lt',
      '<=': 'lte',
    };
    const op = operators[opText];
    if (!op) throw new LegacySqlError(`不支持的操作符「${opToken.text}」`);

    const literal = parseLiteralTokens(this.tokens, this.pos);
    if (literal) {
      this.pos = literal.next;
      return {
        field,
        op,
        right: { kind: 'value', value: literal.value, valueType: literal.valueType },
      };
    }
    const other = parseColumnAt(this.tokens, this.pos, this.mainAlias);
    if (other) {
      this.pos = other.next;
      return { field, op, right: { kind: 'field', field: other.field } };
    }
    throw new LegacySqlError(`${opToken.text} 右侧只支持字面量或另一字段；函数/相对时间表达式需保留手写`);
  }

  private parseLike(field: ColumnRef, negate: boolean): AtomicCondition {
    const start = this.pos;
    const pattern = this.parseLikePattern();
    if (pattern) {
      if (negate && pattern.op !== 'like') {
        throw new LegacySqlError('无法把 NOT LIKE 的开头/结尾模式恢复为现有操作符');
      }
      assertPlainLikeText(pattern.value);
      this.pos = pattern.next;
      return {
        field,
        op: negate ? 'not_like' : pattern.op,
        right: { kind: 'value', value: pattern.value, valueType: 'text' },
      };
    }
    this.pos = start;
    const literal = parseLiteralTokens(this.tokens, this.pos);
    if (!literal || literal.valueType !== 'text') throw new LegacySqlError('LIKE 右侧只支持可识别的字符串模式');
    let next = literal.next;
    let escape: '!' | null = null;
    if (isWord(this.tokens[next], 'escape')) {
      const escapeLiteral = parseLiteralTokens(this.tokens, next + 1);
      if (!escapeLiteral || escapeLiteral.valueType !== 'text' || escapeLiteral.value !== '!') {
        throw new LegacySqlError('LIKE 只支持 ESCAPE \'!\'，其他转义符需保留手写');
      }
      escape = '!';
      next = escapeLiteral.next;
    }
    const decoded = decodeLikePattern(String(literal.value), escape);
    if (!decoded) {
      throw new LegacySqlError('LIKE 模式不是可证明等价的“包含/开头/结尾”形式，或内部含有未转义通配符');
    }
    if (negate && decoded.op !== 'like') {
      throw new LegacySqlError('无法把 NOT LIKE 的开头/结尾模式恢复为现有操作符');
    }
    this.pos = next;
    return {
      field,
      op: negate ? 'not_like' : decoded.op,
      right: { kind: 'value', value: decoded.value, valueType: 'text' },
    };
  }

  private parseLikePattern(): { op: FilterOperator; value: string; next: number } | null {
    // MySQL/Doris 生成形态：concat('%', value, '%')。
    if (isWord(this.tokens[this.pos], 'concat') && this.tokens[this.pos + 1]?.text === '(') {
      const close = matchingParen(this.tokens, this.pos + 1);
      const args = splitTopLevelCommas(this.tokens.slice(this.pos + 2, close));
      if (args.length !== 3) return null;
      const literals = args.map((arg) => parseLiteralTokens(arg, 0));
      if (literals.some((item, index) => !item || item.next !== args[index].length || item.valueType !== 'text')) {
        return null;
      }
      const prefix = String(literals[0]!.value);
      const middle = String(literals[1]!.value);
      const suffix = String(literals[2]!.value);
      const op = likeOpFromAffixes(prefix, suffix);
      if (!op) return null;
      return { op, value: middle, next: close + 1 };
    }

    // PG/SQLite 生成形态：'%' || value || '%'。只接受三个操作数的拼接。
    const first = parseLiteralTokens(this.tokens, this.pos);
    if (!first || first.valueType !== 'text' || this.tokens[first.next]?.text !== '||') return null;
    const second = parseLiteralTokens(this.tokens, first.next + 1);
    if (!second || second.valueType !== 'text' || this.tokens[second.next]?.text !== '||') return null;
    const third = parseLiteralTokens(this.tokens, second.next + 1);
    if (!third || third.valueType !== 'text') return null;
    const op = likeOpFromAffixes(String(first.value), String(third.value));
    if (!op) return null;
    return { op, value: String(second.value), next: third.next };
  }
}

function assertPlainLikeText(value: string): void {
  if (/[%_]/.test(value)) {
    throw new LegacySqlError('LIKE 拼接值内部还有 %/_ 通配符，不能安全恢复为纯文本包含条件');
  }
}

function decodeLikePattern(
  pattern: string,
  escape: '!' | null,
): { op: 'like' | 'starts_with' | 'ends_with'; value: string } | null {
  interface PatternChar {
    text: string;
    escaped: boolean;
  }
  const chars: PatternChar[] = [];
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (escape && ch === '!') {
      const next = pattern[i + 1];
      if (!next || !['!', '%', '_'].includes(next)) return null;
      chars.push({ text: next, escaped: true });
      i += 1;
    } else {
      chars.push({ text: ch, escaped: false });
    }
  }
  if (chars.length < 2) return null;
  const first = chars[0];
  const last = chars[chars.length - 1];
  const leadingOuter = first.text === '%' && !first.escaped;
  const trailingOuter = last.text === '%' && !last.escaped;
  if (leadingOuter && trailingOuter && chars.length === 2) {
    return { op: 'like', value: '' };
  }
  const body = chars.slice(leadingOuter ? 1 : 0, trailingOuter ? -1 : undefined);
  if (!leadingOuter && !trailingOuter) return null;
  if (body.some((item) => !item.escaped && (item.text === '%' || item.text === '_'))) return null;
  const value = body.map((item) => item.text).join('');
  const op = leadingOuter && trailingOuter ? 'like' : trailingOuter ? 'starts_with' : 'ends_with';
  return { op, value };
}

function likeOpFromAffixes(prefix: string, suffix: string): FilterOperator | null {
  if (prefix === '%' && suffix === '%') return 'like';
  if (prefix === '' && suffix === '%') return 'starts_with';
  if (prefix === '%' && suffix === '') return 'ends_with';
  return null;
}

function tokenSignature(tokens: Token[]): string {
  return tokens
    .map((token) =>
      token.type === 'string'
        ? `string:${JSON.stringify(token.text)}`
        : token.type === 'number'
          ? `number:${token.text}`
          : // 函数骨架比对时不区分引号标识符和普通标识符；真实字段已单独解析。
            token.text.toLowerCase(),
    )
    .join(' ');
}

/** 只识别本生成器已明确支持的 freshness 表达式，不接受任意时间函数。 */
function parseFreshnessResult(
  segment: Token[],
  mainAlias: string,
  kind: SqlDialect,
  timeStorage?: TimeStorage,
): FreshnessResult | null {
  let expression = segment;
  let outputAlias: string | undefined;
  let depth = 0;
  for (let i = 0; i < segment.length; i += 1) {
    if (segment[i].text === '(') depth += 1;
    else if (segment[i].text === ')') depth -= 1;
    else if (depth === 0 && isWord(segment[i], 'as')) {
      if (i <= 0 || i + 2 !== segment.length || !isIdentifierToken(segment[i + 1])) {
        throw new LegacySqlError('新鲜度投影 AS 别名格式无法识别');
      }
      expression = segment.slice(0, i);
      outputAlias = segment[i + 1].text;
      break;
    }
  }

  const maxIndices: number[] = [];
  for (let i = 0; i + 1 < expression.length; i += 1) {
    if (isWord(expression[i], 'max') && expression[i + 1].text === '(') maxIndices.push(i);
  }
  if (maxIndices.length !== 1) return null;
  const start = maxIndices[0];
  const close = matchingParen(expression, start + 1);
  const args = expression.slice(start + 2, close);
  const field = parseColumnTokens(args, mainAlias);
  if (!field) return null;
  if (expression.slice(close + 1).some((token) => isWord(token, 'max'))) return null;
  const replaced = [
    ...expression.slice(0, start + 2),
    { type: 'word' as const, text: 'MAX_FIELD' },
    ...expression.slice(close),
  ];
  const actualSignature = tokenSignature(replaced);
  const matches = (expected: string) =>
    actualSignature === tokenSignature(tokenize(expected, kind));

  for (const output of ['epochMs', 'epochSec'] as const) {
    const expected = output === 'epochSec' ? epochSecMax(kind, 'MAX_FIELD') : epochMsMax(kind, 'MAX_FIELD');
    if (matches(expected)) {
      return { kind: 'freshness', column: field, storage: 'timestamp', output, castText: true, outputAlias };
    }
  }

  if (matches('max(MAX_FIELD)') || matches(castText(kind, 'max(MAX_FIELD)'))) {
    if (timeStorage !== 'epochMs' && timeStorage !== 'epochSec') {
      throw new LegacySqlError('数字 epoch 列无法从 SQL 区分毫秒/秒，请显式提供 timeStorage 后再尝试回填');
    }
    const castTextResult = matches(castText(kind, 'max(MAX_FIELD)'));
    return {
      kind: 'freshness',
      column: field,
      storage: timeStorage,
      output: timeStorage,
      castText: castTextResult,
      outputAlias,
    };
  }
  return null;
}

interface ParsedProjection {
  descriptor: {
    kind: 'field' | 'count' | 'agg' | 'star';
    field?: ColumnRef;
    aggregation?: ScalarAggregation;
    castText: boolean;
    distinct?: boolean;
  };
  outputAlias?: string;
}

function parseProjection(segment: Token[], mainAlias: string): ParsedProjection {
  let outputAlias: string | undefined;
  let expressionTokens = segment;

  // CAST(... AS text) 里的 AS 在括号深度 1，不会在这里被误判为输出别名。
  let depth = 0;
  for (let i = 0; i < segment.length; i += 1) {
    if (segment[i].text === '(') depth += 1;
    else if (segment[i].text === ')') depth -= 1;
    else if (depth === 0 && isWord(segment[i], 'as')) {
      if (i <= 0 || i + 2 !== segment.length || !isIdentifierToken(segment[i + 1])) {
        throw new LegacySqlError('投影 AS 别名格式无法识别');
      }
      expressionTokens = segment.slice(0, i);
      outputAlias = segment[i + 1].text;
      break;
    }
  }

  let descriptor = parseProjectionCore(expressionTokens, mainAlias);
  if (!descriptor && !outputAlias && segment.length >= 2 && isIdentifierToken(segment[segment.length - 1])) {
    // 兼容隐式输出别名：count(*) cnt、value v。
    const candidate = segment.slice(0, -1);
    const withoutImplicitAlias = parseProjectionCore(candidate, mainAlias);
    if (withoutImplicitAlias) {
      descriptor = withoutImplicitAlias;
      outputAlias = segment[segment.length - 1].text;
    }
  }
  if (!descriptor) throw new LegacySqlError('投影包含未知函数、表达式或非文本 CAST，无法可靠转换');
  return { descriptor, outputAlias };
}

function parseProjectionCore(tokens: Token[], mainAlias: string): ParsedProjection['descriptor'] | null {
  if (!tokens.length) return null;
  let inner = tokens;
  let cast = false;

  const castWrapper = unwrapTextCast(tokens);
  if (castWrapper) {
    inner = castWrapper;
    cast = true;
    if (inner.length >= 2 && inner[0].text === '(' && inner[inner.length - 1].text === ')') {
      const close = matchingParen(inner, 0);
      if (close === inner.length - 1) inner = inner.slice(1, -1);
    }
  }

  if (inner.length === 1 && inner[0].text === '*') {
    if (cast) throw new LegacySqlError('CAST(*) 不是合法的明细投影');
    return { kind: 'star', castText: false };
  }

  const functionMatch = parseFunctionProjection(inner, mainAlias);
  if (functionMatch) return { ...functionMatch, castText: cast };

  const field = parseColumnTokens(inner, mainAlias);
  if (field) return { kind: 'field', field, castText: cast };
  return null;
}

function unwrapTextCast(tokens: Token[]): Token[] | null {
  // CAST(expr AS TEXT/CHAR)
  if (isWord(tokens[0], 'cast') && tokens[1]?.text === '(' && tokens[tokens.length - 1]?.text === ')') {
    const close = matchingParen(tokens, 1);
    if (close !== tokens.length - 1) return null;
    const inside = tokens.slice(2, close);
    let depth = 0;
    let asIndex = -1;
    for (let i = 0; i < inside.length; i += 1) {
      if (inside[i].text === '(') depth += 1;
      else if (inside[i].text === ')') depth -= 1;
      else if (depth === 0 && isWord(inside[i], 'as')) {
        asIndex = i;
        break;
      }
    }
    if (asIndex > 0) {
      const type = inside.slice(asIndex + 1).map((token) => token.text.toLowerCase()).join(' ');
      if (type === 'text' || type === 'char') return inside.slice(0, asIndex);
      throw new LegacySqlError('仅支持 CAST 为 TEXT/CHAR 的文本投影；DECIMAL 等类型转换需保留手写');
    }
  }

  // PostgreSQL: (expr)::text 或 expr::text
  if (tokens.length >= 3 && tokens[tokens.length - 2]?.text === '::' && isWord(tokens[tokens.length - 1], 'text')) {
    return tokens.slice(0, -2);
  }
  return null;
}

function parseFunctionProjection(
  tokens: Token[],
  mainAlias: string,
): Omit<ParsedProjection['descriptor'], 'castText'> | null {
  if (!isWord(tokens[0], 'count') && !['max', 'min', 'sum', 'avg'].includes(tokens[0]?.text.toLowerCase())) {
    return null;
  }
  if (tokens[1]?.text !== '(' || tokens[tokens.length - 1]?.text !== ')') return null;
  const close = matchingParen(tokens, 1);
  if (close !== tokens.length - 1) return null;
  let args = tokens.slice(2, close);
  let distinct = false;
  if (isWord(args[0], 'distinct')) {
    distinct = true;
    args = args.slice(1);
  }
  const functionName = tokens[0].text.toLowerCase();
  if (functionName === 'count' && args.length === 1 && args[0].text === '*') {
    return { kind: 'count', distinct };
  }
  const field = parseColumnTokens(args, mainAlias);
  if (!field) return null;
  if (functionName === 'count') return { kind: 'count', field, distinct };
  return {
    kind: 'agg',
    field,
    aggregation: functionName as ScalarAggregation,
    distinct,
  };
}

function buildParsedResult(
  projections: ParsedProjection[],
  selectDistinct: boolean,
  expectKind: ExpectKind | undefined,
): QueryResult {
  if (expectKind === 3) {
    throw new LegacySqlError('新鲜度的时间转换/epoch 单位无法从简单投影可靠判断，请保留手写或使用图形快照');
  }
  const single = projections.length === 1 ? projections[0] : null;
  const descriptor = single?.descriptor;

  if (descriptor?.kind === 'star') {
    if (projections.length !== 1) throw new LegacySqlError('SELECT * 不能与其他投影列混用');
    if (single?.outputAlias !== undefined) throw new LegacySqlError('SELECT * 不能恢复单一输出别名');
    if (expectKind !== undefined && expectKind !== 0) {
      throw new LegacySqlError('SELECT * 与当前单行单列判据不一致');
    }
    return { kind: 'exists', columns: [], distinct: selectDistinct, castText: false };
  }

  if (descriptor?.kind === 'count') {
    if (expectKind !== undefined && expectKind !== 1) throw new LegacySqlError('COUNT 投影与当前判据返回形态不一致');
    if (projections.length !== 1) throw new LegacySqlError('计数查询只能有一个投影列');
    if (selectDistinct) throw new LegacySqlError('无法恢复 SELECT DISTINCT COUNT 的外层 DISTINCT');
    return {
      kind: 'count',
      column: descriptor.field ?? null,
      distinct: descriptor.distinct,
      castText: descriptor.castText,
      outputAlias: single!.outputAlias,
    };
  }

  if (expectKind === 1) throw new LegacySqlError('当前判据需要 COUNT 投影，但 SQL 不是可识别的 count 查询');

  if (projections.length > 1 || !single) {
    if (expectKind !== undefined && expectKind !== 0) throw new LegacySqlError('该判据要求单行单列，SQL 却返回多列');
    return {
      kind: 'exists',
      columns: projections.map((item) => {
        if (item.descriptor.kind !== 'field' || item.descriptor.castText) {
          throw new LegacySqlError('明细查询只支持简单字段或 *，不支持聚合/转换表达式');
        }
        return { ...item.descriptor.field!, outputAlias: item.outputAlias };
      }),
      distinct: selectDistinct,
      castText: false,
    };
  }

  if (!descriptor) throw new LegacySqlError('无法判断投影对应的返回结果');

  if (descriptor.kind === 'field' && descriptor.field) {
    if (expectKind === 0) {
      return {
        kind: 'exists',
        columns: [{ ...descriptor.field, outputAlias: single.outputAlias }],
        distinct: selectDistinct,
        castText: false,
      };
    }
    if (expectKind === 4 || (expectKind === undefined && selectDistinct)) {
      return {
        kind: 'rowset',
        column: descriptor.field,
        distinct: selectDistinct,
        castText: descriptor.castText,
        outputAlias: single.outputAlias,
      };
    }
    if (expectKind === 2 || expectKind === undefined) {
      if (selectDistinct) throw new LegacySqlError('SELECT DISTINCT 单值可能返回多行，不能恢复为单行单值');
      return {
        kind: 'scalar',
        column: descriptor.field,
        aggregation: 'first',
        orderBy: [],
        limit: null,
        legacy: true,
        castText: descriptor.castText,
        outputAlias: single.outputAlias,
      };
    }
    throw new LegacySqlError('单列投影与当前判据返回形态不一致');
  }

  if (descriptor.kind === 'agg' && descriptor.field) {
    if (expectKind !== undefined && expectKind !== 2) throw new LegacySqlError('聚合投影与当前判据返回形态不一致');
    if (selectDistinct) throw new LegacySqlError('无法恢复 SELECT DISTINCT 聚合的外层 DISTINCT');
    if (descriptor.distinct) throw new LegacySqlError('聚合函数内的 DISTINCT 暂不支持回填');
    return {
      kind: 'scalar',
      column: descriptor.field,
      aggregation: descriptor.aggregation!,
      orderBy: [],
      limit: null,
      legacy: true,
      castText: descriptor.castText,
      outputAlias: single.outputAlias,
    };
  }

  throw new LegacySqlError('无法判断投影对应的返回结果');
}

/**
 * 保守解析旧 SQL。只接受单表、简单字段、AND/OR 条件和本模型能完整表示的
 * 投影/排序/LIMIT；任何未知片段都会返回 unsupported，而不是部分猜测。
 */
export function parseLegacySql(
  sql: string,
  kind: SqlDialect,
  expectKind?: ExpectKind,
  /** 数字 epoch 列必须由调用方明确提供存储形式；不要把判据输出 timeFormat 误传进来。 */
  timeStorage?: TimeStorage,
): ParseLegacyResult {
  if (kind !== 0 && kind !== 1 && kind !== 2 && kind !== 3) {
    return unsupported(`未知数据源方言 kind：${String(kind)}`);
  }
  if (typeof sql !== 'string' || !sql.trim()) return unsupported('SQL 为空');
  let tokens: Token[];
  try {
    tokens = tokenize(sql, kind);
  } catch (error) {
    return unsupported(error instanceof Error ? error.message : String(error));
  }
  if (tokens.length && tokens[tokens.length - 1].text === ';') tokens.pop();
  if (tokens.some((token) => token.text === ';')) {
    return unsupported('只允许解析单条 SELECT，不支持多语句或语句内部的分号');
  }
  if (isWord(tokens[0], 'with')) return unsupported('WITH/CTE 查询不能无损转换为图形配置，请保留手写 SQL');
  if (!isWord(tokens[0], 'select')) return unsupported('只支持 SELECT 查询');

  try {
    const fromIndex = findTopLevelWord(tokens, 1, 'from');
    if (fromIndex < 0) throw new LegacySqlError('缺少 FROM，或子查询/复杂投影无法识别');
    const selectDistinct = isWord(tokens[1], 'distinct');
    const projectionStart = selectDistinct ? 2 : 1;
    if (projectionStart >= fromIndex) throw new LegacySqlError('SELECT 投影为空');
    const projectionParts = splitTopLevelCommas(tokens.slice(projectionStart, fromIndex));

    // 先读 FROM 后的第一层 WHERE / ORDER / LIMIT，任何 GROUP/HAVING/集合操作
    // 都直接拒绝，绝不能在解析时被当成别名或忽略。
    let whereIndex = -1;
    let orderIndex = -1;
    let limitIndex = -1;
    let depth = 0;
    for (let i = fromIndex + 1; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (token.text === '(') depth += 1;
      else if (token.text === ')') depth -= 1;
      else if (depth === 0 && token.type === 'word') {
        const word = token.text.toLowerCase();
        if (word === 'join' || word === 'inner' || word === 'left' || word === 'right' || word === 'full' || word === 'cross') {
          throw new LegacySqlError('JOIN 旧 SQL 暂不支持可靠回填，请使用图形快照或保留手写');
        }
        if (word === 'where') {
          if (whereIndex >= 0 || orderIndex >= 0 || limitIndex >= 0) throw new LegacySqlError('WHERE 子句位置或数量异常');
          whereIndex = i;
        } else if (word === 'order') {
          if (orderIndex >= 0 || limitIndex >= 0) throw new LegacySqlError('ORDER BY 子句位置或数量异常');
          orderIndex = i;
        } else if (word === 'limit') {
          if (limitIndex >= 0) throw new LegacySqlError('LIMIT 重复');
          limitIndex = i;
        } else if (['group', 'having', 'union', 'intersect', 'except', 'offset', 'window', 'qualify'].includes(word)) {
          throw new LegacySqlError(`不支持 ${word.toUpperCase()} 等额外子句`);
        }
      }
    }

    const tableEnd = whereIndex >= 0 ? whereIndex : orderIndex >= 0 ? orderIndex : limitIndex >= 0 ? limitIndex : tokens.length;
    const tableTokens = tokens.slice(fromIndex + 1, tableEnd);
    if (!tableTokens.length) throw new LegacySqlError('FROM 后缺少表名');
    const table = parseLegacyTable(tableTokens);
    if (kind === 3 && table.schema) {
      throw new LegacySqlError('SQLite 的 schema/附加数据库限定无法由当前生成器保留，请保留手写');
    }
    // 字段引用仍可用真实表名，但 alias 只记录 SQL 中显式写出的部分；
    // 否则无别名旧 SQL 重新生成时会平白多出 `AS 真实表名`。
    const mainAlias = effectiveAlias(table);
    let freshnessResult: FreshnessResult | null = null;
    if (expectKind === 3 && projectionParts.length === 1) {
      freshnessResult = parseFreshnessResult(projectionParts[0], mainAlias, kind, timeStorage);
    }

    // 普通投影在知道主表别名后重新归属；freshness 已单独解析。
    const projections = freshnessResult
      ? []
      : projectionParts.map((part) => parseProjection(part, mainAlias));
    const reboundProjections = projections.map((item) => ({
      ...item,
      descriptor: reboundDescriptor(item.descriptor, mainAlias),
    }));

    let filter: ConditionGroup | null = null;
    if (whereIndex >= 0) {
      const whereEnd = orderIndex >= 0 ? orderIndex : limitIndex >= 0 ? limitIndex : tokens.length;
      const whereTokens = tokens.slice(whereIndex + 1, whereEnd);
      const parsed = new ConditionParser(whereTokens, mainAlias).parse();
      filter = 'children' in parsed ? parsed : { combinator: 'and', children: [parsed] };
      if (depth > 0) throw new LegacySqlError('括号不配对');
    }

    let orderBy: OrderBySpec[] = [];
    if (orderIndex >= 0) {
      if (!isWord(tokens[orderIndex + 1], 'by')) throw new LegacySqlError('ORDER 后缺少 BY');
      const orderEnd = limitIndex >= 0 ? limitIndex : tokens.length;
      const orderTokens = tokens.slice(orderIndex + 2, orderEnd);
      orderBy = parseOrderBy(orderTokens, mainAlias);
    }

    let limit: number | null = null;
    if (limitIndex >= 0) {
      const limitTokens = tokens.slice(limitIndex + 1);
      if (limitTokens.length !== 1 || limitTokens[0].type !== 'number' || !/^\d+$/.test(limitTokens[0].text)) {
        throw new LegacySqlError('只支持简单的 LIMIT 正整数，不支持 OFFSET 或参数');
      }
      limit = Number(limitTokens[0].text);
      if (!Number.isSafeInteger(limit) || limit <= 0) throw new LegacySqlError('LIMIT 必须是正整数');
    }

    const result = freshnessResult ?? buildParsedResult(reboundProjections, selectDistinct, expectKind);
    if (result.kind === 'freshness') {
      if (selectDistinct || orderBy.length || limitIndex >= 0) {
        throw new LegacySqlError('新鲜度查询不支持 DISTINCT、ORDER BY 或 LIMIT');
      }
    } else if (result.kind === 'scalar') {
      if (orderBy.length && result.aggregation !== 'first') {
        throw new LegacySqlError('聚合查询的 ORDER BY 无法在当前 AST 中安全表示');
      }
      result.orderBy = orderBy;
      if (limitIndex >= 0) {
        if (limit !== 1) throw new LegacySqlError('单值查询只允许 LIMIT 1；更大的 LIMIT 会破坏单行契约');
        result.limit = 1;
        result.legacy = false;
      } else {
        result.limit = null;
        result.legacy = true;
      }
    } else if (orderBy.length || limitIndex >= 0) {
      throw new LegacySqlError('COUNT/EXISTS/ROWSET 的 ORDER BY 或 LIMIT 不在可安全回填范围内');
    }

    const query = stripUndefined({
      version: QUERY_MODEL_VERSION,
      expectKind: expectKind ?? inferredExpectKind(result),
      dialect: kind,
      mainTable: table,
      joins: [],
      filter,
      result,
    }) as QueryModel;
    const validation = validate(query, { kind });
    if (!validation.valid) {
      return unsupported(`回填后的查询未通过校验：${validation.errors[0] ?? '结构无效'}`);
    }
    return { status: 'supported', query, warnings: validation.warnings };
  } catch (error) {
    return unsupported(error instanceof Error ? error.message : String(error));
  }
}

function parseLegacyTable(tokens: Token[]): TableSpec {
  if (tokens.length < 1 || !isIdentifierToken(tokens[0])) throw new LegacySqlError('FROM 后只支持一张简单表，不支持子查询');
  let index = 0;
  let schema: string | undefined;
  let name: string;
  if (tokens[1]?.text === '.') {
    if (!isIdentifierToken(tokens[2])) throw new LegacySqlError('表名格式无效');
    schema = tokens[0].text;
    name = tokens[2].text;
    index = 3;
  } else {
    name = tokens[0].text;
    index = 1;
  }
  let alias: string | undefined;
  if (index < tokens.length) {
    if (isWord(tokens[index], 'as')) index += 1;
    if (index >= tokens.length || !isIdentifierToken(tokens[index])) {
      throw new LegacySqlError('无法识别主表后的额外片段（可能是 JOIN、子查询或未知语法）');
    }
    alias = tokens[index].text;
    index += 1;
  }
  if (index !== tokens.length) throw new LegacySqlError('主表后存在未知片段，拒绝部分回填');
  return { schema: schema ?? '', name, ...(alias ? { alias } : {}) };
}

function reboundDescriptor(
  descriptor: ParsedProjection['descriptor'],
  mainAlias: string,
): ParsedProjection['descriptor'] {
  const rebound = (field?: ColumnRef) => {
    if (!field) return field;
    return { ...field, table: field.table || mainAlias };
  };
  return { ...descriptor, field: rebound(descriptor.field) };
}

function parseOrderBy(tokens: Token[], mainAlias: string): OrderBySpec[] {
  if (!tokens.length) throw new LegacySqlError('ORDER BY 后缺少字段');
  return splitTopLevelCommas(tokens).map((part) => {
    let direction: SortDirection = 'asc';
    let fieldTokens = part;
    if (part.length >= 2 && isWord(part[part.length - 1], 'asc')) {
      direction = 'asc';
      fieldTokens = part.slice(0, -1);
    } else if (part.length >= 2 && isWord(part[part.length - 1], 'desc')) {
      direction = 'desc';
      fieldTokens = part.slice(0, -1);
    }
    const field = parseColumnTokens(fieldTokens, mainAlias);
    if (!field) throw new LegacySqlError('ORDER BY 只支持简单字段和 ASC/DESC');
    return { field, direction };
  });
}

function inferredExpectKind(result: QueryResult): ExpectKind {
  if (result.kind === 'count') return 1;
  if (result.kind === 'scalar') return 2;
  if (result.kind === 'rowset') return 4;
  return 0;
}

// ============================================================================
// 快照序列化与结构校验
// ============================================================================

/** 序列化版本化快照；可传 QueryModel，也可传含 rowset 两侧/ui 的完整快照。 */
export function serializeSnapshot(
  queryOrSnapshot: QueryModel | QuerySnapshot,
  extras: SnapshotExtras = {},
): string {
  const isSnapshot = isObject(queryOrSnapshot) && 'query' in queryOrSnapshot && !('mainTable' in queryOrSnapshot);
  const source = queryOrSnapshot as unknown as Record<string, unknown>;
  if (source.version !== QUERY_MODEL_VERSION) {
    throw new Error(`不支持序列化版本：${String(source.version)}`);
  }
  const query = (isSnapshot ? source.query : source) as QueryModel;
  if (!isObject(query) || query.version !== QUERY_MODEL_VERSION) {
    throw new Error(`查询版本必须为 ${QUERY_MODEL_VERSION}`);
  }
  const snapshot: QuerySnapshot = isSnapshot
    ? {
        ...(queryOrSnapshot as QuerySnapshot),
        ...extras,
        version: QUERY_MODEL_VERSION,
        query,
      }
    : {
        ...extras,
        version: QUERY_MODEL_VERSION,
        query,
      };
  return JSON.stringify(snapshot);
}

export function createSnapshot(query: QueryModel, extras: SnapshotExtras = {}): QuerySnapshot {
  return { version: QUERY_MODEL_VERSION, query, ...extras };
}

/** 反序列化并严格检查版本和已知 AST 结构；不把非法 JSON 当成默认空图形。 */
export function deserializeSnapshot(raw: string | unknown): SnapshotDeserializeResult {
  const errors: string[] = [];
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    if (!raw.trim()) return { ok: false, error: '图形快照为空', errors: ['图形快照为空'] };
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { ok: false, error: '图形快照不是合法 JSON', errors: ['图形快照不是合法 JSON'] };
    }
  }
  if (!isObject(parsed)) {
    return { ok: false, error: '图形快照必须是 JSON 对象', errors: ['图形快照必须是 JSON 对象'] };
  }
  const value: Record<string, unknown> = stripUndefined(parsed);
  if (value.version !== QUERY_MODEL_VERSION) {
    const error = `不支持的图形快照版本：${String(value.version)}`;
    return { ok: false, error, errors: [error] };
  }

  let queryValue: unknown = value;
  if ('query' in value && !('mainTable' in value)) {
    queryValue = value.query;
  }
  const queryErrors = inspectQueryStructure(queryValue);
  errors.push(...queryErrors);

  if ('expected' in value && value.expected !== null && value.expected !== undefined) {
    errors.push(...inspectQueryStructure(value.expected, 'expected'));
  }
  if (
    'expectedSql' in value &&
    value.expectedSql !== null &&
    value.expectedSql !== undefined &&
    typeof value.expectedSql !== 'string'
  ) {
    errors.push('expectedSql 必须是字符串或 null');
  }
  if ('ui' in value && value.ui !== undefined && !isObject(value.ui)) {
    errors.push('ui 必须是 JSON 对象');
  }
  if (errors.length) {
    return { ok: false, error: errors[0] ?? '图形快照结构无效', errors };
  }

  const query = queryValue as QueryModel;
  const snapshot: QuerySnapshot = {
    version: QUERY_MODEL_VERSION,
    query,
    ...(value.expected !== undefined ? { expected: value.expected as QueryModel | null } : {}),
    ...(value.expectedSql !== undefined ? { expectedSql: value.expectedSql as string | null } : {}),
    ...(value.ui !== undefined ? { ui: value.ui as Record<string, unknown> } : {}),
  };
  return { ok: true, snapshot, query };
}

function inspectQueryStructure(value: unknown, path = 'query'): string[] {
  const errors: string[] = [];
  if (!isObject(value)) return [`${path} 必须是对象`];
  if (value.version !== QUERY_MODEL_VERSION) errors.push(`${path}.version 必须为 ${QUERY_MODEL_VERSION}`);
  if (![0, 1, 2, 3, 4].includes(value.expectKind as number)) errors.push(`${path}.expectKind 无效`);
  if (value.dialect !== undefined && ![0, 1, 2, 3].includes(value.dialect as number)) errors.push(`${path}.dialect 无效`);
  if (value.kind !== undefined && ![0, 1, 2, 3].includes(value.kind as number)) errors.push(`${path}.kind 无效`);
  if (value.keepSourceProjection !== undefined && typeof value.keepSourceProjection !== 'boolean') {
    errors.push(`${path}.keepSourceProjection 必须是布尔值`);
  }
  inspectTable(value.mainTable, `${path}.mainTable`, errors, true);
  if (!Array.isArray(value.joins)) errors.push(`${path}.joins 必须是数组`);
  else {
    value.joins.forEach((join, index) => {
      const joinPath = `${path}.joins[${index}]`;
      if (!isObject(join)) {
        errors.push(`${joinPath} 必须是对象`);
        return;
      }
      inspectTable(join, joinPath, errors, false);
      if (join.type !== 'inner' && join.type !== 'left') errors.push(`${joinPath}.type 无效`);
      if (!Array.isArray(join.on)) errors.push(`${joinPath}.on 必须是数组`);
      else join.on.forEach((key, keyIndex) => inspectJoinKey(key, `${joinPath}.on[${keyIndex}]`, errors));
    });
  }
  if (value.filter !== null && value.filter !== undefined) inspectGroup(value.filter, `${path}.filter`, 1, errors);
  inspectResult(value.result, `${path}.result`, errors);
  return errors;
}

function inspectTable(value: unknown, path: string, errors: string[], main: boolean): void {
  if (!isObject(value)) {
    errors.push(`${path} 必须是对象`);
    return;
  }
  if (value.name !== undefined && typeof value.name !== 'string') errors.push(`${path}.name 必须是字符串`);
  if (value.schema !== undefined && typeof value.schema !== 'string') errors.push(`${path}.schema 必须是字符串`);
  if (value.alias !== undefined && typeof value.alias !== 'string') errors.push(`${path}.alias 必须是字符串`);
  if (value.source !== undefined && value.source !== 'table' && value.source !== 'sql') {
    errors.push(`${path}.source 必须是 table 或 sql`);
  }
  if (value.sourceSql !== undefined && typeof value.sourceSql !== 'string') {
    errors.push(`${path}.sourceSql 必须是字符串`);
  }
  if (value.outputColumns !== undefined) {
    if (!Array.isArray(value.outputColumns) || value.outputColumns.some((column) => typeof column !== 'string')) {
      errors.push(`${path}.outputColumns 必须是字符串数组`);
    }
  }
  if (main && value.name === undefined && value.source !== 'sql') errors.push(`${path}.name 缺失`);
}

function inspectColumnRef(value: unknown, path: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${path} 必须是字段引用对象`);
    return;
  }
  if (typeof value.table !== 'string' || typeof value.column !== 'string') {
    errors.push(`${path} 必须包含字符串 table 和 column`);
  }
  if (value.outputAlias !== undefined && typeof value.outputAlias !== 'string') {
    errors.push(`${path}.outputAlias 必须是字符串`);
  }
}

function inspectJoinKey(value: unknown, path: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${path} 必须是对象`);
    return;
  }
  inspectColumnRef(value.left, `${path}.left`, errors);
  inspectColumnRef(value.right, `${path}.right`, errors);
}

function inspectGroup(value: unknown, path: string, depth: number, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${path} 必须是条件组对象`);
    return;
  }
  if (depth > MAX_CONDITION_GROUP_DEPTH) {
    errors.push(`${path} 嵌套超过 ${MAX_CONDITION_GROUP_DEPTH} 层`);
    return;
  }
  if (value.combinator !== 'and' && value.combinator !== 'or') errors.push(`${path}.combinator 无效`);
  if (!Array.isArray(value.children)) {
    errors.push(`${path}.children 必须是数组`);
    return;
  }
  value.children.forEach((child, index) => {
    const childPath = `${path}.children[${index}]`;
    if (!isObject(child)) {
      errors.push(`${childPath} 必须是对象`);
      return;
    }
    if ('children' in child) inspectGroup(child, childPath, depth + 1, errors);
    else inspectCondition(child, childPath, errors);
  });
}

function inspectCondition(value: Record<string, unknown>, path: string, errors: string[]): void {
  inspectColumnRef(value.field, `${path}.field`, errors);
  if (!FILTER_OPERATORS.includes(value.op as FilterOperator)) {
    errors.push(`${path}.op 无效`);
    return;
  }
  if (value.right === undefined) return;
  if (!isObject(value.right)) {
    errors.push(`${path}.right 必须是对象`);
    return;
  }
  const right = value.right;
  if (right.kind === 'field') {
    inspectColumnRef(right.field, `${path}.right.field`, errors);
    return;
  }
  if (right.kind === 'relativeTime') {
    const relative = right.relativeTime;
    if (!isObject(relative)) {
      errors.push(`${path}.right.relativeTime 必须是对象`);
      return;
    }
    if (typeof relative.amount !== 'number') errors.push(`${path}.right.relativeTime.amount 必须是数字`);
    if (!RELATIVE_UNITS.includes(relative.unit as RelativeTimeUnit)) errors.push(`${path}.right.relativeTime.unit 无效`);
    if (relative.storage !== undefined && !['timestamp', 'epochMs', 'epochSec'].includes(relative.storage as string)) {
      errors.push(`${path}.right.relativeTime.storage 无效`);
    }
    return;
  }
  if (right.kind !== 'value') {
    errors.push(`${path}.right.kind 无效`);
    return;
  }
  if (right.valueType !== undefined && right.valueType !== 'text' && right.valueType !== 'number') {
    errors.push(`${path}.right.valueType 无效`);
  }
  const values = Array.isArray(right.value) ? right.value : [right.value];
  values.forEach((item, index) => {
    if (typeof item !== 'string' && typeof item !== 'number') {
      errors.push(`${path}.right.value[${index}] 必须是字符串或数字`);
    }
  });
}

function inspectResult(value: unknown, path: string, errors: string[]): void {
  if (!isObject(value)) {
    errors.push(`${path} 必须是对象`);
    return;
  }
  const kinds = ['exists', 'count', 'scalar', 'freshness', 'rowset'];
  if (!kinds.includes(value.kind as string)) {
    errors.push(`${path}.kind 无效`);
    return;
  }
  if (value.castText !== undefined && typeof value.castText !== 'boolean') errors.push(`${path}.castText 必须是布尔值`);
  if (value.outputAlias !== undefined && typeof value.outputAlias !== 'string') errors.push(`${path}.outputAlias 必须是字符串`);
  if (value.kind === 'exists') {
    if (value.columns !== undefined) {
      if (!Array.isArray(value.columns)) errors.push(`${path}.columns 必须是数组`);
      else value.columns.forEach((column, index) => inspectColumnRef(column, `${path}.columns[${index}]`, errors));
    }
    if (value.distinct !== undefined && typeof value.distinct !== 'boolean') errors.push(`${path}.distinct 必须是布尔值`);
    return;
  }
  if (value.column !== null && value.column !== undefined) inspectColumnRef(value.column, `${path}.column`, errors);
  if (value.kind === 'count' || value.kind === 'rowset') {
    if (value.distinct !== undefined && typeof value.distinct !== 'boolean') errors.push(`${path}.distinct 必须是布尔值`);
  }
  if (value.kind === 'scalar') {
    if (!SCALAR_AGGREGATIONS.includes(value.aggregation as ScalarAggregation)) errors.push(`${path}.aggregation 无效`);
    if (value.limit !== undefined && value.limit !== null && typeof value.limit !== 'number') errors.push(`${path}.limit 必须是数字或 null`);
    if (value.legacy !== undefined && typeof value.legacy !== 'boolean') errors.push(`${path}.legacy 必须是布尔值`);
    if (value.orderBy !== undefined) {
      if (!Array.isArray(value.orderBy)) errors.push(`${path}.orderBy 必须是数组`);
      else value.orderBy.forEach((order, index) => {
        if (!isObject(order)) {
          errors.push(`${path}.orderBy[${index}] 必须是对象`);
          return;
        }
        inspectColumnRef(order.field, `${path}.orderBy[${index}].field`, errors);
        if (order.direction !== 'asc' && order.direction !== 'desc') errors.push(`${path}.orderBy[${index}].direction 无效`);
      });
    }
  }
  if (value.kind === 'freshness') {
    if (!['timestamp', 'epochMs', 'epochSec'].includes(value.storage as string)) errors.push(`${path}.storage 无效`);
    if (!['epochMs', 'epochSec'].includes(value.output as string)) errors.push(`${path}.output 无效`);
  }
}
