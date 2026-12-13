/**
 * # 可视化 / 手写 SQL 查询编辑器（Task 3）
 *
 * 本组件只维护图形草稿。只有点击“应用更改”或通过 ref.apply() 才把生成的 SQL
 * 交给表单；手写模式的输入则直接调用 onManualSqlChange，因为 checkSql 本身就是
 * 实际执行内容。查询校验、方言生成和保守回填全部复用 queryModel.ts。
 */

import { Plus, RefreshCw, Check, Trash2 } from 'lucide-react';
import { Alert, Button, Checkbox, Input, InputNumber, Popconfirm, Segmented, Select, Tag, Typography } from '@/components/ui/compat';
import {
  forwardRef,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { QuerySelect } from './QuerySelect';
import { datasourceApi } from '../../api/datasource';
import type { DccColumnSchemaVo, DccDatasourceVo, DccTableSchemaVo } from '../../api/types';
import {
  MAX_CONDITION_GROUP_DEPTH,
  buildSql,
  createDefaultQuery,
  parseLegacySql,
  validate,
  type AtomicCondition,
  type ColumnRef,
  type ConditionGroup,
  type ConditionRight,
  type ExpectKind,
  type FilterOperator,
  type GroupCombinator,
  type JoinSpec,
  type QueryModel,
  type QueryResult,
  type QuerySchemaInput,
  type RelativeTimeUnit,
  type ScalarAggregation,
  type SortDirection,
  type TimeFormat,
  type TimeStorage,
  type TableSpec,
  type ValueType,
  inferSourceOutputColumns,
  renameTableAliasReferences,
  validateSourceSql,
} from './queryModel';

export interface QueryEditorApplyPayload {
  sql: string;
  query: QueryModel;
  timeFormat?: TimeFormat;
}

export interface QueryEditorProps {
  datasources: DccDatasourceVo[];
  datasourceId: string;
  expectKind: ExpectKind;
  /** 当前已应用的实际 SQL（受控） */
  sql: string;
  /** 从 queryBuilderJson 还原的本侧 QueryModel；没有则 null */
  initialQuery?: QueryModel | null;
  /** 没有 initialQuery 时是否允许从 sql 保守回填，默认 true */
  allowLegacyParse?: boolean;
  /** 组件实例标识，变化时重新初始化（可用 editing id + side） */
  resetKey?: string;
  timeFormat?: TimeFormat;
  compact?: boolean;
  onApply: (payload: QueryEditorApplyPayload) => void;
  /** 手写 SQL 内容变化；调用方负责清掉对应图形快照 */
  onManualSqlChange?: (sql: string) => void;
  /** 当前处于图形模式且草稿有未应用变化时为 true */
  onDirtyChange?: (dirty: boolean) => void;
}

export interface QueryEditorRef {
  /** 校验并应用当前图形草稿；手写模式或校验失败时返回 null。 */
  apply: () => QueryEditorApplyPayload | null;
  /** 图形草稿是否有未应用更改；手写内容直接同步表单，因此手写模式返回 false。 */
  isDirty: () => boolean;
  /** 当前编辑模式，供外层在试跑/保存前决定应用还是校验手写 SQL。 */
  getMode: () => QueryEditorMode;
  /** 最近一次生成校验的第一条错误；手写模式用于说明无法转换原因。 */
  getError: () => string | null;
}

export type QueryEditorHandle = QueryEditorRef;

export type QueryEditorMode = 'visual' | 'sql';
type ValueRight = Extract<ConditionRight, { kind: 'value' }>;
type RightKind = ConditionRight['kind'];

interface EditorSession {
  query: QueryModel;
  mode: QueryEditorMode;
  parseError: string | null;
  notice: string | null;
}

interface TableContext {
  alias: string;
  name: string;
  schema?: string;
  comment?: string | null;
  source?: 'table' | 'sql';
  columns: DccColumnSchemaVo[];
}

interface TableOption {
  value: string;
  label: string;
  [key: string]: unknown;
}

function normalizeComment(comment: string | null | undefined): string {
  return comment?.trim() ?? '';
}

/** 原生 select 不支持富文本选项，把备注作为可选文本的一部分，确保实际可见。 */
function withComment(label: string, comment: string | null | undefined): string {
  const normalized = normalizeComment(comment);
  return normalized ? `${label}｜${normalized}` : label;
}

const OPERATOR_OPTIONS: { value: FilterOperator; label: string }[] = [
  { value: 'eq', label: '等于' },
  { value: 'ne', label: '不等于' },
  { value: 'gt', label: '大于' },
  { value: 'gte', label: '大于等于' },
  { value: 'lt', label: '小于' },
  { value: 'lte', label: '小于等于' },
  { value: 'like', label: '包含' },
  { value: 'not_like', label: '不包含' },
  { value: 'starts_with', label: '开头是' },
  { value: 'ends_with', label: '结尾是' },
  { value: 'in', label: 'IN（任一）' },
  { value: 'not_in', label: 'NOT IN（均不在）' },
  { value: 'between', label: 'BETWEEN（区间）' },
  { value: 'is_null', label: '为空' },
  { value: 'not_null', label: '不为空' },
];

const FIELD_RIGHT_OPERATORS: readonly FilterOperator[] = [
  'eq',
  'ne',
  'gt',
  'gte',
  'lt',
  'lte',
];

const RELATIVE_UNIT_OPTIONS: { value: RelativeTimeUnit; label: string }[] = [
  { value: 'second', label: '秒' },
  { value: 'minute', label: '分钟' },
  { value: 'hour', label: '小时' },
  { value: 'day', label: '天' },
];

const STORAGE_OPTIONS: { value: TimeStorage; label: string }[] = [
  { value: 'timestamp', label: '数据库时间' },
  { value: 'epochMs', label: '毫秒 epoch' },
  { value: 'epochSec', label: '秒 epoch' },
];

const TIME_FORMAT_OPTIONS: { value: TimeFormat; label: string }[] = [
  { value: 'epochMs', label: '毫秒时间戳' },
  { value: 'epochSec', label: '秒时间戳' },
];

const AGGREGATION_OPTIONS: { value: ScalarAggregation; label: string }[] = [
  { value: 'first', label: '第一行（LIMIT 1）' },
  { value: 'max', label: '最大值 MAX' },
  { value: 'min', label: '最小值 MIN' },
  { value: 'sum', label: '求和 SUM' },
  { value: 'avg', label: '平均值 AVG' },
];

const EMPTY_COLUMNS: DccColumnSchemaVo[] = [];

function tableIdentity(schema: string | undefined, name: string): string {
  return JSON.stringify([schema ?? '', name]);
}

function tableKey(table: { schema?: string; name: string }): string {
  return tableIdentity(table.schema, table.name);
}

function decodeTableKey(value: string): { schema: string; name: string } | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string'
    ) {
      return { schema: parsed[0], name: parsed[1] };
    }
  } catch {
    // 下拉值由本组件生成；异常值按未选择处理。
  }
  return null;
}

function refKey(ref: ColumnRef | null | undefined): string {
  if (!ref?.table || !ref.column) return '';
  return JSON.stringify([ref.table, ref.column]);
}

function decodeRefKey(value: string): ColumnRef | null {
  try {
    const parsed: unknown = JSON.parse(value);
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0] &&
      parsed[1]
    ) {
      return { table: parsed[0], column: parsed[1] };
    }
  } catch {
    // 忽略无法识别的字段值。
  }
  return null;
}

function effectiveAlias(table: { alias?: string; name?: string }): string {
  return table.alias?.trim() || table.name?.trim() || '';
}

function sameSchemaTable(
  left: { schema?: string; name: string },
  right: DccTableSchemaVo,
): boolean {
  const leftSchema = left.schema?.trim() ?? '';
  const rightSchema = right.schema?.trim() ?? '';
  return left.name === right.name && leftSchema === rightSchema;
}

function findSchemaTable(
  tables: DccTableSchemaVo[],
  spec: { schema?: string; name: string },
): DccTableSchemaVo | undefined {
  if (!spec.name) return undefined;
  const exact = tables.find((table) => sameSchemaTable(spec, table));
  if (exact || spec.schema?.trim()) return exact;
  const nameMatches = tables.filter((table) => table.name === spec.name);
  return nameMatches.length === 1 ? nameMatches[0] : undefined;
}

function inferValueType(column: DccColumnSchemaVo | undefined): ValueType {
  const type = column?.dataType?.toLowerCase() ?? '';
  return /int|float|double|decimal|numeric|number|real|serial/.test(type) ? 'number' : 'text';
}

function firstField(tables: TableContext[]): ColumnRef {
  for (const table of tables) {
    const column = table.columns[0]?.name;
    if (column) return { table: table.alias, column };
  }
  const alias = tables[0]?.alias || 't0';
  return { table: alias, column: '' };
}

function findColumn(tables: TableContext[], ref: ColumnRef): DccColumnSchemaVo | undefined {
  return tables.find((table) => table.alias === ref.table)?.columns.find(
    (column) => column.name === ref.column,
  );
}

function createCondition(tables: TableContext[]): AtomicCondition {
  const field = firstField(tables);
  return {
    field,
    op: 'eq',
    right: {
      kind: 'value',
      value: '',
      valueType: inferValueType(findColumn(tables, field)),
    },
  };
}

function createGroup(tables: TableContext[]): ConditionGroup {
  return {
    combinator: 'and',
    children: [createCondition(tables)],
  };
}

function clearRefForAlias(ref: ColumnRef, alias: string): ColumnRef {
  return ref.table === alias ? { ...ref, column: '' } : ref;
}

function clearGroupAlias(group: ConditionGroup, alias: string): ConditionGroup {
  return {
    ...group,
    children: group.children.map((child) => {
      if ('children' in child) return clearGroupAlias(child, alias);
      const right =
        child.right?.kind === 'field'
          ? { ...child.right, field: clearRefForAlias(child.right.field, alias) }
          : child.right;
      return {
        ...child,
        field: clearRefForAlias(child.field, alias),
        ...(right ? { right } : {}),
      };
    }),
  };
}

function clearResultAlias(result: QueryResult, alias: string): QueryResult {
  switch (result.kind) {
    case 'exists':
      return {
        ...result,
        columns: result.columns?.map((column) => clearRefForAlias(column, alias)),
      };
    case 'count':
      return {
        ...result,
        column: result.column ? clearRefForAlias(result.column, alias) : null,
      };
    case 'scalar':
      return {
        ...result,
        column: result.column ? clearRefForAlias(result.column, alias) : null,
        orderBy: result.orderBy?.map((order) => ({
          ...order,
          field: clearRefForAlias(order.field, alias),
        })),
      };
    case 'freshness':
      return {
        ...result,
        column: result.column ? clearRefForAlias(result.column, alias) : null,
      };
    case 'rowset':
      return {
        ...result,
        column: result.column ? clearRefForAlias(result.column, alias) : null,
      };
  }
}

/** 同别名更换 JOIN 表时，旧表字段不能因新表恰好有同名列而被静默保留。 */
function clearAliasReferences(query: QueryModel, alias: string): QueryModel {
  if (!alias) return query;
  return {
    ...query,
    joins: query.joins.map((join) => ({
      ...join,
      on: join.on.map((key) => ({
        left: clearRefForAlias(key.left, alias),
        right: clearRefForAlias(key.right, alias),
      })),
    })),
    filter: query.filter ? clearGroupAlias(query.filter, alias) : null,
    result: clearResultAlias(query.result, alias),
  };
}

function defaultValueRight(
  op: FilterOperator,
  previous?: ConditionRight,
): ValueRight {
  const oldValue = previous?.kind === 'value' ? previous.value : undefined;
  const oldType = previous?.kind === 'value' ? previous.valueType : undefined;
  const valueType: ValueType =
    oldType ?? (op === 'between' ? 'number' : op === 'like' || op === 'not_like' || op === 'starts_with' || op === 'ends_with' ? 'text' : 'text');

  if (op === 'in' || op === 'not_in') {
    const value = Array.isArray(oldValue)
      ? oldValue
      : oldValue === undefined || oldValue === ''
        ? []
        : [oldValue];
    return { kind: 'value', value, valueType };
  }
  if (op === 'between') {
    const value = Array.isArray(oldValue)
      ? [oldValue[0] ?? '', oldValue[1] ?? '']
      : oldValue !== undefined && oldValue !== ''
        ? [oldValue, '']
        : ['', ''];
    return { kind: 'value', value, valueType: valueType === 'text' ? 'text' : 'number' };
  }
  if (Array.isArray(oldValue)) {
    return { kind: 'value', value: oldValue[0] ?? '', valueType };
  }
  return {
    kind: 'value',
    value: oldValue ?? '',
    valueType: op === 'like' || op === 'not_like' || op === 'starts_with' || op === 'ends_with' ? 'text' : valueType,
  };
}

function normalizeConditionForOp(
  condition: AtomicCondition,
  op: FilterOperator,
): AtomicCondition {
  if (op === 'is_null' || op === 'not_null') {
    return { ...condition, op, right: undefined };
  }
  const fieldAllowed = FIELD_RIGHT_OPERATORS.includes(op);
  const relativeAllowed = op === 'gte';
  const previous = condition.right;
  if (previous?.kind === 'field' && !fieldAllowed) {
    return { ...condition, op, right: defaultValueRight(op, previous) };
  }
  if (previous?.kind === 'relativeTime' && !relativeAllowed) {
    return { ...condition, op, right: defaultValueRight(op, previous) };
  }
  if (previous?.kind === 'value') {
    return { ...condition, op, right: defaultValueRight(op, previous) };
  }
  if (!previous) {
    return { ...condition, op, right: defaultValueRight(op) };
  }
  return { ...condition, op };
}

function buildFieldGroups(tables: TableContext[], extraRefs: ColumnRef[] = []) {
  const groups = tables.map((table) => {
    const columns = [...table.columns];
    const names = new Set(columns.map((column) => column.name));
    for (const ref of extraRefs) {
      if (ref.table !== table.alias || !ref.column || names.has(ref.column)) continue;
      names.add(ref.column);
      columns.push({ name: ref.column, dataType: '当前引用（schema 未返回）' });
    }
    const tableLabel = `${table.alias} · ${table.schema ? `${table.schema}.` : ''}${table.name || '未选择表'}`;
    return {
      label: withComment(tableLabel, table.comment),
      options: columns.map((column) => {
        const label = `${table.alias}.${column.name}${column.dataType ? ` · ${column.dataType}` : ''}`;
        return {
          value: refKey({ table: table.alias, column: column.name }),
          label: withComment(label, column.comment),
        };
      }),
    };
  });

  const knownAliases = new Set(tables.map((table) => table.alias));
  for (const ref of extraRefs) {
    if (!ref.table || !ref.column || knownAliases.has(ref.table)) continue;
    knownAliases.add(ref.table);
    groups.push({
      label: `${ref.table} · 已移除或未知的表`,
      options: [
        {
          value: refKey(ref),
          label: `${ref.table}.${ref.column} · 无效引用，请重选`,
        },
      ],
    });
  }
  return groups.filter((group) => group.options.length > 0);
}

function FieldSelect(props: {
  value?: ColumnRef | null;
  tables: TableContext[];
  onChange: (ref: ColumnRef | null) => void;
  placeholder?: string;
  allowClear?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  const groups = buildFieldGroups(props.tables, props.value ? [props.value] : []);
  return (
    <QuerySelect
      allowClear={props.allowClear}
      disabled={props.disabled}
      className={`dcc-qe-field-select${props.className ? ` ${props.className}` : ''}`}
      value={refKey(props.value) || undefined}
      placeholder={props.placeholder ?? '搜索并选择字段（带表别名）'}
      emptyText="暂无可选字段；SQL 数据集请先确认输出列，普通表请刷新表结构"
      options={groups.flatMap((group) => group.options.map((option) => ({
        value: option.value,
        label: option.label,
        group: group.label,
      })))}
      onChange={(raw) => {
        if (typeof raw !== 'string' || !raw) {
          props.onChange(null);
          return;
        }
        const ref = decodeRefKey(raw);
        if (ref) props.onChange(ref);
      }}
    />
  );
}

function FieldMultiSelect(props: {
  value: ColumnRef[];
  tables: TableContext[];
  onChange: (refs: ColumnRef[]) => void;
  disabled?: boolean;
}) {
  const groups = buildFieldGroups(props.tables, props.value);
  const values = props.value.map(refKey).filter(Boolean);
  return (
    <QuerySelect
      multiple
      allowClear
      disabled={props.disabled}
      className="dcc-qe-field-select dcc-qe-field-multi"
      value={values}
      placeholder="留空表示 SELECT *；可搜索并选择多个返回列"
      emptyText="暂无可选字段；SQL 数据集请先确认输出列"
      options={groups.flatMap((group) => group.options.map((option) => ({
        value: option.value,
        label: option.label,
        group: group.label,
      })))}
      onChange={(rawValues) => {
        if (!Array.isArray(rawValues)) return;
        const refs = rawValues
          .map((raw) => decodeRefKey(raw))
          .filter((ref): ref is ColumnRef => ref !== null);
        props.onChange(refs);
      }}
    />
  );
}

function SqlDatasetEditor(props: {
  table: TableSpec;
  dialect: 0 | 1 | 2 | 3;
  onChange: (patch: Partial<TableSpec>) => void;
}) {
  const columns = props.table.outputColumns ?? [];
  const [newColumn, setNewColumn] = useState('');
  const sourceError = validateSourceSql(props.table.sourceSql);
  const addColumn = () => {
    const name = newColumn.trim();
    if (!name) return;
    if (columns.includes(name)) {
      setNewColumn('');
      return;
    }
    props.onChange({ outputColumns: [...columns, name] });
    setNewColumn('');
  };
  return (
    <div className="dcc-qe-dataset">
      <label className="dcc-qe-field-block">
        <Typography.Text>原始 SQL（作为外层查询的数据集，内部逻辑不拆解）</Typography.Text>
        <Input.TextArea
          value={props.table.sourceSql ?? ''}
          rows={5}
          spellCheck={false}
          className="dcc-sql dcc-qe-dataset-sql"
          onChange={(event) => props.onChange({ sourceSql: event.target.value })}
        />
      </label>
      {sourceError && <Typography.Text type="danger">{sourceError}</Typography.Text>}
      <div className="dcc-qe-dataset-columns">
        <div className="dcc-qe-dataset-columns-head">
          <Typography.Text strong>外层可引用的输出列</Typography.Text>
          <Typography.Text type="secondary">
            请按原 SQL 的实际结果列名填写；别名需与数据库返回一致。
          </Typography.Text>
        </div>
        <div className="dcc-qe-dataset-column-list">
          {columns.map((column, index) => (
            <span className="dcc-qe-dataset-column" key={`${column}-${index}`}>
              <Tag>{props.table.alias || 't0'}.{column}</Tag>
              <Button
                size="small"
                type="text"
                danger
                icon={<Trash2 />}
                aria-label={`删除输出列 ${column}`}
                onClick={() => props.onChange({ outputColumns: columns.filter((_, i) => i !== index) })}
              />
            </span>
          ))}
          {columns.length === 0 && <Typography.Text type="warning">尚未声明输出列，外层字段无法选择。</Typography.Text>}
        </div>
        <div className="dcc-qe-dataset-add-column">
          <Input
            value={newColumn}
            placeholder="输入实际输出列名，例如 DEVICE_NAME"
            onPressEnter={addColumn}
            onChange={(event) => setNewColumn(event.target.value)}
          />
          <Button size="small" icon={<Plus />} disabled={!newColumn.trim()} onClick={addColumn}>添加输出列</Button>
          <Button
            size="small"
            onClick={() => props.onChange({
              outputColumns: inferSourceOutputColumns(props.table.sourceSql ?? '', props.dialect),
            })}
          >
            重新识别显式别名
          </Button>
        </div>
      </div>
    </div>
  );
}

function ConditionRow(props: {
  condition: AtomicCondition;
  pathLabel: string;
  errors: string[];
  tables: TableContext[];
  onChange: (condition: AtomicCondition) => void;
  onRemove: () => void;
}) {
  const { condition, errors, tables } = props;
  const op = condition.op;
  const right = condition.right;
  const valueRight = right?.kind === 'value' ? right : null;
  const fieldAllowed = FIELD_RIGHT_OPERATORS.includes(op);
  const relativeAllowed = op === 'gte';
  const nullOperator = op === 'is_null' || op === 'not_null';
  const conditionErrors = errors.filter(
    (error) => error === props.pathLabel || error.startsWith(`${props.pathLabel} `),
  );

  const patch = (next: Partial<AtomicCondition>) => {
    props.onChange({ ...condition, ...next });
  };

  const changeRightKind = (kind: RightKind) => {
    if (kind === 'field') {
      props.onChange({
        ...condition,
        right: { kind: 'field', field: firstField(tables) },
      });
      return;
    }
    if (kind === 'relativeTime') {
      props.onChange({
        ...condition,
        right: {
          kind: 'relativeTime',
          relativeTime: { amount: 1, unit: 'hour', storage: 'timestamp' },
        },
      });
      return;
    }
    props.onChange({
      ...condition,
      right: defaultValueRight(op, right),
    });
  };

  const updateValue = (next: Partial<ValueRight>) => {
    if (!valueRight) return;
    patch({ right: { ...valueRight, ...next } });
  };

  let valueEditor: ReactNode = null;
  if (nullOperator) {
    valueEditor = <Typography.Text type="secondary">无需填写右侧值</Typography.Text>;
  } else if (right?.kind === 'field') {
    valueEditor = (
      <FieldSelect
        value={right.field}
        tables={tables}
        placeholder="选择用于比较的字段"
        onChange={(field) => {
          if (field) patch({ right: { kind: 'field', field } });
        }}
      />
    );
  } else if (right?.kind === 'relativeTime') {
    const relative = right.relativeTime;
    valueEditor = (
      <div className="dcc-qe-relative-line">
        <InputNumber
          min={1}
          precision={0}
          value={relative.amount}
          aria-label="最近时间数量"
          onChange={(amount) =>
            patch({
              right: {
                kind: 'relativeTime',
                relativeTime: { ...relative, amount: typeof amount === 'number' ? amount : 0 },
              },
            })
          }
          className="dcc-qe-relative-amount"
        />
        <Select
          value={relative.unit}
          options={RELATIVE_UNIT_OPTIONS}
          className="dcc-qe-relative-unit"
          onChange={(unit: RelativeTimeUnit) =>
            patch({
              right: { kind: 'relativeTime', relativeTime: { ...relative, unit } },
            })
          }
        />
        <Select
          value={relative.storage ?? 'timestamp'}
          options={STORAGE_OPTIONS}
          className="dcc-qe-relative-storage"
          onChange={(storage: TimeStorage) =>
            patch({
              right: { kind: 'relativeTime', relativeTime: { ...relative, storage } },
            })
          }
        />
        <Typography.Text type="secondary">使用数据库当前时间，含上界 now</Typography.Text>
      </div>
    );
  } else if (valueRight) {
    const raw = valueRight.value;
    const numeric = valueRight.valueType === 'number';
    const typeSelect = (
      <Select
        value={valueRight.valueType ?? 'text'}
        className="dcc-qe-value-type"
        disabled={op === 'like' || op === 'not_like' || op === 'starts_with' || op === 'ends_with'}
        options={[
          { value: 'text', label: '文本' },
          { value: 'number', label: '数字' },
        ]}
        onChange={(valueType: ValueType) => updateValue({ valueType })}
      />
    );

    if (op === 'in' || op === 'not_in') {
      const tags = Array.isArray(raw) ? raw.map(String) : [];
      valueEditor = (
        <div className="dcc-qe-value-line">
          {typeSelect}
          <Select
            mode="tags"
            value={tags}
            className="dcc-qe-value-input dcc-qe-in-select"
            placeholder="输入后回车；粘贴可用逗号、分号或换行分隔"
            tokenSeparators={[',', '，', ';', '；', '\n']}
            onChange={(values: string[]) => updateValue({ value: values })}
          />
        </div>
      );
    } else if (op === 'between') {
      const boundaries = Array.isArray(raw) ? raw : ['', ''];
      const min = boundaries[0] === undefined || boundaries[0] === null ? '' : String(boundaries[0]);
      const max = boundaries[1] === undefined || boundaries[1] === null ? '' : String(boundaries[1]);
      valueEditor = (
        <div className="dcc-qe-value-line dcc-qe-between-line">
          {typeSelect}
          <Input
            value={min}
            inputMode={numeric ? 'decimal' : 'text'}
            placeholder="下限"
            onChange={(event) => updateValue({ value: [event.target.value, max] })}
          />
          <span className="dcc-qe-between-and">至</span>
          <Input
            value={max}
            inputMode={numeric ? 'decimal' : 'text'}
            placeholder="上限"
            onChange={(event) => updateValue({ value: [min, event.target.value] })}
          />
        </div>
      );
    } else {
      const single = Array.isArray(raw) ? raw[0] : raw;
      valueEditor = (
        <div className="dcc-qe-value-line">
          {typeSelect}
          <Input
            value={single === undefined || single === null ? '' : String(single)}
            inputMode={numeric ? 'decimal' : 'text'}
            placeholder={
              op === 'like' || op === 'not_like'
                ? '输入包含的文本，无需填写 %'
                : op === 'starts_with'
                  ? '输入开头文本，无需填写 %'
                  : op === 'ends_with'
                    ? '输入结尾文本，无需填写 %'
                    : '输入比较值'
            }
            onChange={(event) => updateValue({ value: event.target.value })}
          />
        </div>
      );
    }
  }

  return (
    <div className="dcc-qe-condition">
      <div className="dcc-qe-condition-grid">
        <FieldSelect
          value={condition.field}
          tables={tables}
          onChange={(field) => {
            if (!field) {
              patch({ field: { table: '', column: '' } });
              return;
            }
            const column = findColumn(tables, field);
            const textOperator =
              op === 'like' || op === 'not_like' || op === 'starts_with' || op === 'ends_with';
            const nextRight =
              condition.right?.kind === 'value'
                ? {
                    ...condition.right,
                    valueType: textOperator ? ('text' as const) : inferValueType(column),
                  }
                : condition.right;
            props.onChange({ ...condition, field, right: nextRight });
          }}
        />
        <Select
          value={op}
          className="dcc-qe-operator-select"
          options={OPERATOR_OPTIONS}
          optionFilterProp="label"
          showSearch
          onChange={(nextOp: FilterOperator) =>
            props.onChange(normalizeConditionForOp(condition, nextOp))
          }
        />
        {!nullOperator ? (
          <Select
            value={right?.kind ?? 'value'}
            className="dcc-qe-right-kind"
            options={[
              { value: 'value', label: '固定值' },
              ...(fieldAllowed ? [{ value: 'field', label: '字段' }] : []),
              ...(relativeAllowed ? [{ value: 'relativeTime', label: '相对时间' }] : []),
            ]}
            onChange={(kind: RightKind) => changeRightKind(kind)}
          />
        ) : (
          <span />
        )}
        <div className="dcc-qe-right-value">{valueEditor}</div>
        <Popconfirm
          title="删除这个条件？"
          okText="删除"
          cancelText="取消"
          okButtonProps={{ danger: true }}
          onConfirm={props.onRemove}
        >
          <Button type="text" danger icon={<Trash2 />} aria-label="删除条件" />
        </Popconfirm>
      </div>
      {conditionErrors.length > 0 && (
        <div className="dcc-qe-condition-errors" role="alert">
          {conditionErrors.map((error) => (
            <div key={error}>{error}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function ConditionGroupEditor(props: {
  group: ConditionGroup;
  depth: number;
  pathLabel: string;
  errors: string[];
  tables: TableContext[];
  onChange: (group: ConditionGroup) => void;
  onRemove?: () => void;
}) {
  const { group, depth, pathLabel, errors, tables } = props;
  const groupErrors = errors.filter(
    (error) => error === pathLabel || (error.startsWith(`${pathLabel} `) && !error.startsWith(`${pathLabel} 第`)),
  );
  const canAddSubgroup = depth < MAX_CONDITION_GROUP_DEPTH;

  const updateChild = (index: number, child: ConditionGroup['children'][number]) => {
    const children = [...group.children];
    children[index] = child;
    props.onChange({ ...group, children });
  };

  const removeChild = (index: number) => {
    if (group.children.length === 1) {
      // 根组留空时由上层移除 WHERE；子组留空则保留并显示“空条件组”错误，
      // 用户可以补条件或显式删除整组，不会误删整个嵌套组。
      props.onChange({ ...group, children: [] });
      return;
    }
    props.onChange({
      ...group,
      children: group.children.filter((_, childIndex) => childIndex !== index),
    });
  };

  const addCondition = () => {
    props.onChange({ ...group, children: [...group.children, createCondition(tables)] });
  };

  const addSubgroup = () => {
    if (!canAddSubgroup) return;
    props.onChange({
      ...group,
      children: [...group.children, createGroup(tables)],
    });
  };

  return (
    <div className={`dcc-qe-group dcc-qe-group-depth-${depth}`}>
      <div className="dcc-qe-group-header">
        <Segmented
          size="small"
          value={group.combinator}
          options={[
            { value: 'and', label: 'AND' },
            { value: 'or', label: 'OR' },
          ]}
          onChange={(value) =>
            props.onChange({ ...group, combinator: value as GroupCombinator })
          }
        />
        <Typography.Text type="secondary" className="dcc-qe-group-logic">
          {group.combinator === 'and' ? '组内条件全部满足' : '组内任一条件满足即可'}
        </Typography.Text>
        <span className="dcc-qe-flex-spacer" />
        {props.onRemove && (
          <Popconfirm
            title="删除整个条件组？"
            okText="删除"
            cancelText="取消"
            okButtonProps={{ danger: true }}
            onConfirm={props.onRemove}
          >
            <Button size="small" type="text" danger icon={<Trash2 />}>
              删除组
            </Button>
          </Popconfirm>
        )}
      </div>

      <div className="dcc-qe-group-children">
        {group.children.map((child, index) => {
          const childPath = `${pathLabel} 第 ${index + 1} 项`;
          if ('children' in child) {
            return (
              <ConditionGroupEditor
                key={index}
                group={child}
                depth={depth + 1}
                pathLabel={childPath}
                errors={errors}
                tables={tables}
                onChange={(nextGroup) => updateChild(index, nextGroup)}
                onRemove={() => removeChild(index)}
              />
            );
          }
          return (
            <ConditionRow
              key={index}
              condition={child}
              pathLabel={childPath}
              errors={errors}
              tables={tables}
              onChange={(nextCondition) => updateChild(index, nextCondition)}
              onRemove={() => removeChild(index)}
            />
          );
        })}
      </div>

      <div className="dcc-qe-group-actions">
        <Button size="small" type="dashed" icon={<Plus />} onClick={addCondition}>
          添加条件
        </Button>
        {canAddSubgroup ? (
          <Button size="small" type="dashed" icon={<Plus />} onClick={addSubgroup}>
            添加条件组
          </Button>
        ) : (
          <span title="最多支持两层条件组">
            <Button size="small" type="dashed" icon={<Plus />} disabled>
              添加条件组
            </Button>
          </span>
        )}
      </div>

      {groupErrors.length > 0 && (
        <div className="dcc-qe-group-errors" role="alert">
          {groupErrors.map((error) => (
            <div key={error}>{error}</div>
          ))}
        </div>
      )}
    </div>
  );
}

function JoinEditor(props: {
  join: JoinSpec;
  index: number;
  tables: TableContext[];
  tableOptions: TableOption[];
  errors: string[];
  canAddCondition: boolean;
  onChange: (patch: Partial<JoinSpec>) => void;
  onAliasChange: (alias: string) => void;
  onTableChange: (key: string) => void;
  onRemove: () => void;
}) {
  const { join, index, tables, errors } = props;
  const alias = effectiveAlias(join) || `t${index + 1}`;
  const pathLabel = `第 ${index + 1} 个 JOIN`;
  const joinErrors = errors.filter(
    (error) => error === pathLabel || error.startsWith(`${pathLabel} `),
  );
  const currentTableKey = join.name ? tableKey(join) : '';
  const options = [...props.tableOptions];
  if (
    join.name &&
    !options.some((option) => option.value === currentTableKey)
  ) {
    const label = `${join.schema ? `${join.schema}.` : ''}${join.name}（当前配置，schema 未返回）`;
    options.unshift({ value: currentTableKey, label });
  }

  const updateKey = (keyIndex: number, side: 'left' | 'right', ref: ColumnRef | null) => {
    const on = join.on.map((key, currentIndex) =>
      currentIndex === keyIndex
        ? { ...key, [side]: ref ?? { table: '', column: '' } }
        : key,
    );
    props.onChange({ on });
  };

  const addKey = () => {
    const previousAlias = tables[index]?.alias || tables[0]?.alias || '';
    props.onChange({
      on: [
        ...join.on,
        {
          left: { table: previousAlias, column: '' },
          right: { table: alias, column: '' },
        },
      ],
    });
  };

  const removeKey = (keyIndex: number) => {
    props.onChange({ on: join.on.filter((_, currentIndex) => currentIndex !== keyIndex) });
  };

  return (
    <div className="dcc-qe-join">
      <div className="dcc-qe-join-header">
        <Tag color="blue">JOIN {index + 1}</Tag>
        <Select
          value={join.type}
          className="dcc-qe-join-type"
          options={[
            { value: 'inner', label: 'INNER JOIN（仅匹配）' },
            { value: 'left', label: 'LEFT JOIN（保留左表）' },
          ]}
          onChange={(type: JoinSpec['type']) => props.onChange({ type })}
        />
        <QuerySelect
          className="dcc-qe-join-table"
          value={currentTableKey || undefined}
          placeholder="搜索要关联的表"
          options={options}
          onChange={(key) => {
            if (typeof key === 'string' && key) props.onTableChange(key);
          }}
        />
        <label className="dcc-qe-table-alias" title="字段引用使用的表别名；留空则使用真实表名且不写 AS">
          <span>别名</span>
          <Input
            value={join.alias ?? ''}
            placeholder={join.name || alias}
            aria-label={`JOIN ${index + 1} 表别名，留空使用 ${join.name || alias}`}
            spellCheck={false}
            onChange={(event) => props.onAliasChange(event.target.value)}
          />
        </label>
        <span className="dcc-qe-flex-spacer" />
        <Popconfirm
          title="删除这个 JOIN？"
          description="被移除表引用的条件、排序或返回字段会阻止应用，需要重新选择。"
          okText="删除"
          cancelText="取消"
          okButtonProps={{ danger: true }}
          onConfirm={props.onRemove}
        >
          <Button type="text" danger icon={<Trash2 />} aria-label={`删除 JOIN ${index + 1}`} />
        </Popconfirm>
      </div>

      <div className="dcc-qe-join-keys">
        <Typography.Text type="secondary">ON</Typography.Text>
        <div className="dcc-qe-join-key-list">
          {join.on.map((key, keyIndex) => (
            <div className="dcc-qe-join-key" key={keyIndex}>
              <FieldSelect
                value={key.left}
                tables={tables}
                placeholder="左侧等值字段"
                onChange={(ref) => updateKey(keyIndex, 'left', ref)}
              />
              <span className="dcc-qe-equals">=</span>
              <FieldSelect
                value={key.right}
                tables={tables}
                placeholder="当前 JOIN 表字段"
                onChange={(ref) => updateKey(keyIndex, 'right', ref)}
              />
              {join.on.length > 1 && (
                <Button
                  type="text"
                  danger
                  icon={<Trash2 />}
                  aria-label={`删除第 ${keyIndex + 1} 个 ON 条件`}
                  onClick={() => removeKey(keyIndex)}
                />
              )}
            </div>
          ))}
          {join.on.length === 0 && (
            <Typography.Text type="danger">至少添加一个等值 ON 条件，不允许无 ON 的 JOIN。</Typography.Text>
          )}
          <div>
            <Button size="small" type="dashed" icon={<Plus />} onClick={addKey}>
              添加 ON 等值条件
            </Button>
          </div>
        </div>
      </div>
      {joinErrors.length > 0 && (
        <div className="dcc-qe-inline-errors" role="alert">
          {joinErrors.map((error) => (
            <div key={error}>{error}</div>
          ))}
        </div>
      )}
      {!props.canAddCondition && (
        <Typography.Text type="secondary">请先选择主表，再完善 JOIN 字段。</Typography.Text>
      )}
    </div>
  );
}

function createSession(
  sql: string,
  initialQuery: QueryModel | null | undefined,
  allowLegacyParse: boolean,
  expectKind: ExpectKind,
  dialect: number,
  timeFormat?: TimeFormat,
): EditorSession {
  const emptyQuery = createDefaultQuery(expectKind, dialect as 0 | 1 | 2 | 3);
  const fallbackDefault =
    expectKind === 3 && emptyQuery.result.kind === 'freshness'
      ? {
          ...emptyQuery,
          result: {
            ...emptyQuery.result,
            output: timeFormat ?? emptyQuery.result.output,
          },
        }
      : emptyQuery;

  if (initialQuery) {
    // 不能只验证快照自身：expectKind 与当前判据不一致时，旧投影对当前判据
    // 无效，应走 SQL 保守回填或保留手写，而不是显示一个不匹配的结果区。
    const validation = validate(
      { ...initialQuery, expectKind },
      { kind: dialect as 0 | 1 | 2 | 3 },
    );
    if (validation.valid) {
      return {
        query: { ...initialQuery, expectKind, dialect: dialect as 0 | 1 | 2 | 3 },
        mode: 'visual',
        parseError: null,
        notice: null,
      };
    }
    const snapshotReason = `图形快照无效：${validation.errors[0] ?? '结构无效'}。`;
    if (!sql.trim()) {
      return {
        query: fallbackDefault,
        mode: 'visual',
        parseError: null,
        notice: `${snapshotReason} 已保留原 SQL，并从空白图形草稿开始；只有点击应用才会覆盖。`,
      };
    }
    if (allowLegacyParse) {
      const parsed = parseLegacySql(
        sql,
        dialect as 0 | 1 | 2 | 3,
        expectKind,
      );
      if (parsed.status === 'supported') {
        return {
          query: { ...parsed.query, dialect: dialect as 0 | 1 | 2 | 3 },
          mode: 'visual',
          parseError: null,
          notice: `${snapshotReason} 已改为从当前 SQL 保守回填，请核对后再应用。`,
        };
      }
      return {
        query: fallbackDefault,
        mode: 'sql',
        parseError: `${snapshotReason} 尝试从 SQL 回填也失败：${parsed.reason}`,
        notice: null,
      };
    }
    return {
      query: fallbackDefault,
      mode: 'sql',
      parseError: `${snapshotReason} 已关闭旧 SQL 自动回填，请保留手写或手动尝试转换。`,
      notice: null,
    };
  }

  if (!sql.trim()) {
    return {
      query: fallbackDefault,
      mode: 'visual',
      parseError: null,
      notice: null,
    };
  }

  if (!allowLegacyParse) {
    return {
      query: fallbackDefault,
      mode: 'sql',
      parseError: '未启用旧 SQL 自动回填。当前手写 SQL 原样保留，可手动尝试转换或继续手写。',
      notice: null,
    };
  }

  const parsed = parseLegacySql(sql, dialect as 0 | 1 | 2 | 3, expectKind);
  if (parsed.status === 'supported') {
    return {
      query: { ...parsed.query, dialect: dialect as 0 | 1 | 2 | 3 },
      mode: 'visual',
      parseError: null,
      notice: null,
    };
  }
  return {
    query: fallbackDefault,
    mode: 'sql',
    parseError: parsed.reason,
    notice: null,
  };
}

export const QueryEditor = forwardRef<QueryEditorRef, QueryEditorProps>(function QueryEditor(
  props,
  ref,
) {
  const {
    datasources,
    datasourceId,
    expectKind,
    sql,
    initialQuery,
    allowLegacyParse = true,
    resetKey,
    timeFormat,
    compact = false,
    onApply,
    onManualSqlChange,
    onDirtyChange,
  } = props;

  const datasource = datasources.find((item) => item.id === datasourceId);
  const initialDialect = datasource?.kind ?? initialQuery?.dialect ?? initialQuery?.kind ?? 0;
  const [draft, setDraft] = useState<EditorSession>(() =>
    createSession(
      sql,
      initialQuery,
      allowLegacyParse,
      expectKind,
      initialDialect,
      timeFormat,
    ),
  );
  const [draftDirty, setDraftDirty] = useState(
    draft.parseError !== null || draft.notice !== null,
  );
  const [datasourceNotice, setDatasourceNotice] = useState<string | null>(null);
  const [legacyTimeStorage, setLegacyTimeStorage] = useState<TimeStorage | undefined>();

  const [tables, setTables] = useState<DccTableSchemaVo[]>([]);
  const [schemaLoading, setSchemaLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [schemaNonce, setSchemaNonce] = useState(0);

  const query = draft.query;
  const mode = draft.mode;
  const dialect = (datasource?.kind ?? query.dialect ?? 0) as 0 | 1 | 2 | 3;
  const queryRef = useRef(query);
  const modeRef = useRef(mode);
  const buildErrorRef = useRef<string | null>(null);
  const sqlRef = useRef(sql);
  const dirtyRef = useRef(false);
  const lastNotifiedDirtyRef = useRef<boolean | null>(null);
  const justAppliedSqlRef = useRef<string | null>(null);
  const previousSqlRef = useRef(sql);
  const previousResetKeyRef = useRef(resetKey);
  const previousExpectKindRef = useRef(expectKind);
  const previousTimeFormatRef = useRef(timeFormat);
  const previousDatasourceIdRef = useRef(datasourceId);

  queryRef.current = query;
  modeRef.current = mode;
  sqlRef.current = sql;

  const mutateQuery = (updater: (previous: QueryModel) => QueryModel) => {
    setDraft((previous) => ({
      ...previous,
      query: updater(previous.query),
      parseError: null,
    }));
    setDraftDirty(true);
  };

  // resetKey 变化表示切换了编辑记录或 rowset 侧；不能在每次 initialQuery 引用
  // 变化时重置，否则会把用户正在编辑的草稿冲掉。
  useEffect(() => {
    if (previousResetKeyRef.current === resetKey) return;
    previousResetKeyRef.current = resetKey;
    previousExpectKindRef.current = expectKind;
    previousTimeFormatRef.current = timeFormat;
    previousDatasourceIdRef.current = datasourceId;
    previousSqlRef.current = sqlRef.current;
    justAppliedSqlRef.current = null;
    setDatasourceNotice(null);
    setLegacyTimeStorage(undefined);
    setDraftDirty(false);
    setDraft(
      createSession(
        sqlRef.current,
        initialQuery,
        allowLegacyParse,
        expectKind,
        dialect,
        timeFormat,
      ),
    );
    // 只响应显式 resetKey；其余值取重置发生时的最新 render。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  // 数据源 schema 只随数据源或用户主动刷新变化，绝不随查询输入请求。
  useEffect(() => {
    let cancelled = false;
    if (!datasourceId) {
      setTables([]);
      setSchemaError(null);
      setSchemaLoading(false);
      return () => {
        cancelled = true;
      };
    }
    setSchemaLoading(true);
    setSchemaError(null);
    setTables([]);
    datasourceApi
      .schema(datasourceId)
      .then((result) => {
        if (cancelled) return;
        setTables(result.tables ?? []);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setTables([]);
        setSchemaError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) setSchemaLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [datasourceId, schemaNonce]);

  // 切换数据源后清空旧 AST，避免旧表/字段被当成新数据源的有效配置。已应用 SQL
  // 不变，只有用户点击应用才会覆盖 checkSql。
  useEffect(() => {
    if (previousDatasourceIdRef.current === datasourceId) return;
    previousDatasourceIdRef.current = datasourceId;
    const nextQuery = createDefaultQuery(expectKind, dialect);
    setDraft((current) => ({ ...current, query: nextQuery }));
    setDraftDirty(true);
    setDatasourceNotice(
      '数据源已切换，旧表、JOIN、条件和结果字段已从图形草稿移除；已应用 SQL 尚未改变，点击“应用更改”后才会覆盖。',
    );
    // 同一数据源的 kind 异步补全只影响方言生成，不应清空快照或草稿。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [datasourceId]);

  // 判据结果形态变化时保留主表、JOIN 和过滤条件，但替换不兼容的结果投影。
  useEffect(() => {
    if (previousExpectKindRef.current === expectKind) return;
    previousExpectKindRef.current = expectKind;
    const result = createDefaultQuery(expectKind, dialect).result;
    setDraft((current) => ({
      ...current,
      query: {
        ...current.query,
        expectKind,
        result,
        keepSourceProjection: expectKind === 0 && current.query.mainTable.source === 'sql'
          ? current.query.keepSourceProjection
          : false,
      },
    }));
    setDraftDirty(true);
  }, [expectKind, dialect]);

  // 判据侧主动修改时间单位时，数据库时间列的投影跟随；数字 epoch 列的单位由
  // 字段存储形式决定，不能仅根据判据单位猜测或生成不兼容 SQL。
  useEffect(() => {
    if (previousTimeFormatRef.current === timeFormat) return;
    previousTimeFormatRef.current = timeFormat;
    if (expectKind !== 3 || !timeFormat) return;
    const currentResult = queryRef.current.result;
    if (
      currentResult.kind !== 'freshness' ||
      currentResult.storage !== 'timestamp' ||
      currentResult.output === timeFormat
    ) {
      return;
    }
    mutateQuery((current) => {
      if (current.result.kind !== 'freshness') return current;
      return {
        ...current,
        result: { ...current.result, output: timeFormat },
      };
    });
    // mutateQuery 每次 render 重建，这里只响应 timeFormat。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeFormat, expectKind]);

  // 父组件接收 onApply 后会把新 SQL 写回受控 props；该次回写不应被当成外部
  // 手写修改。普通外部 SQL 变化会让旧图形草稿标记为过期。
  useEffect(() => {
    if (sql === previousSqlRef.current) return;
    previousSqlRef.current = sql;
    if (justAppliedSqlRef.current !== null && sql === justAppliedSqlRef.current) {
      justAppliedSqlRef.current = null;
      return;
    }
    // 父组件外部（或手写输入）改变了实际 SQL。即使图形 AST 没变，也不能再
    // 把旧图形快照视为与当前 SQL 对应；切回图形模式时会显示未应用状态。
    justAppliedSqlRef.current = null;
    setDraftDirty(true);
  }, [sql]);

  useEffect(() => {
    const effectiveDirty = mode === 'visual' && draftDirty;
    dirtyRef.current = effectiveDirty;
    if (lastNotifiedDirtyRef.current === effectiveDirty) return;
    lastNotifiedDirtyRef.current = effectiveDirty;
    onDirtyChange?.(effectiveDirty);
  }, [mode, draftDirty, onDirtyChange]);

  const schemaInput = useMemo<QuerySchemaInput | undefined>(() => {
    const mainIsSql = query.mainTable.source === 'sql';
    if (schemaLoading || (schemaError && !mainIsSql) || (!mainIsSql && tables.length === 0)) return undefined;
    return {
      tables: [
        ...(query.mainTable.source === 'sql'
          ? [{
              alias: effectiveAlias(query.mainTable),
              name: query.mainTable.name || 'SQL_DATASET',
              columns: (query.mainTable.outputColumns ?? []).map((name) => ({
                name,
                dataType: 'unknown',
              })),
            }]
          : []),
        ...tables.map((table) => ({
          schema: table.schema || undefined,
          name: table.name,
          columns: table.columns.map((column) => ({
            name: column.name,
            dataType: column.dataType,
          })),
        })),
      ],
    };
  }, [tables, schemaLoading, schemaError, query.mainTable]);

  const build = useMemo(
    () => buildSql(query, { kind: dialect, schema: schemaInput }),
    [query, dialect, schemaInput],
  );
  buildErrorRef.current = build.error;

  const tableContexts = useMemo<TableContext[]>(() => {
    const specs = [query.mainTable, ...query.joins];
    return specs.map((spec) => {
      const alias = effectiveAlias(spec) || (spec === query.mainTable ? 't0' : '');
      if (spec.source === 'sql') {
        return {
          alias,
          name: spec.name || 'SQL 数据集',
          source: 'sql',
          columns: (spec.outputColumns ?? []).map((name) => ({
            name,
            dataType: 'SQL 输出列（请核对名称）',
          })),
        };
      }
      const schemaTable = findSchemaTable(tables, spec);
      return {
        alias,
        name: spec.name,
        schema: spec.schema,
        comment: schemaTable?.comment,
        source: 'table',
        columns: schemaTable?.columns ?? EMPTY_COLUMNS,
      };
    });
  }, [query.mainTable, query.joins, tables]);

  const tableOptions = useMemo<TableOption[]>(
    () =>
      tables.map((table) => {
        const label = `${table.schema ? `${table.schema}.` : ''}${table.name}（${table.columns.length} 列）`;
        return {
          value: tableKey(table),
          label: withComment(label, table.comment),
        };
      }),
    [tables],
  );

  // 旧 SQL 常省略 schema，而 information_schema 返回当前库名。表名唯一时补全
  // 元数据中的 schema，只影响后续“应用”生成的 SQL，不自动改写已执行原文。
  const resolvedMainTable = useMemo(() => {
    const matched = findSchemaTable(tables, query.mainTable);
    return matched && !query.mainTable.schema?.trim()
      ? { ...query.mainTable, schema: matched.schema || undefined }
      : query.mainTable;
  }, [tables, query.mainTable]);

  const mainTableOptions = useMemo(() => {
    const options = [...tableOptions];
    if (
      resolvedMainTable.name &&
      !options.some((option) => option.value === tableKey(resolvedMainTable))
    ) {
      const label = `${resolvedMainTable.schema ? `${resolvedMainTable.schema}.` : ''}${resolvedMainTable.name}（当前配置，schema 未返回）`;
      options.unshift({ value: tableKey(resolvedMainTable), label });
    }
    return options;
  }, [tableOptions, resolvedMainTable]);

  const applyDraft = (): QueryEditorApplyPayload | null => {
    if (modeRef.current !== 'visual' || !datasourceId || !build.valid || !build.sql) {
      return null;
    }
    const currentQuery = queryRef.current;
    const matchedMain = findSchemaTable(tables, currentQuery.mainTable);
    const appliedQuery: QueryModel = {
      ...currentQuery,
      dialect,
      mainTable:
        matchedMain && !currentQuery.mainTable.schema?.trim()
          ? { ...currentQuery.mainTable, schema: matchedMain.schema || undefined }
          : currentQuery.mainTable,
    };
    const result = buildSql(appliedQuery, { kind: dialect, schema: schemaInput });
    if (!result.valid || !result.sql) return null;
    const payload: QueryEditorApplyPayload = {
      sql: result.sql,
      query: appliedQuery,
      ...(result.timeFormat ? { timeFormat: result.timeFormat } : {}),
    };
    justAppliedSqlRef.current = result.sql;
    setDraft((current) => ({
      ...current,
      query: appliedQuery,
      parseError: null,
      notice: null,
    }));
    onApply(payload);
    dirtyRef.current = false;
    setDraftDirty(false);
    return payload;
  };

  useImperativeHandle(ref, () => ({
    apply: applyDraft,
    isDirty: () => dirtyRef.current,
    getMode: () => modeRef.current,
    getError: () => buildErrorRef.current,
  }));

  const changeMode = (nextMode: QueryEditorMode) => {
    setDraft((current) => ({ ...current, mode: nextMode }));
  };

  const handleManualSqlChange = (nextSql: string) => {
    sqlRef.current = nextSql;
    setDraftDirty(true);
    setDraft((current) => ({ ...current, parseError: null }));
    onManualSqlChange?.(nextSql);
  };

  const tryParseManualSql = () => {
    const parsed = parseLegacySql(sqlRef.current, dialect, expectKind, legacyTimeStorage);
    if (parsed.status === 'unsupported') {
      setDraftDirty(true);
      setDraft((current) => ({ ...current, mode: 'sql', parseError: parsed.reason }));
      return;
    }
    setDraft({
      query: { ...parsed.query, dialect },
      mode: 'visual',
      parseError: null,
      notice: parsed.warnings.length ? parsed.warnings.join('；') : null,
    });
    // 转换成功只代表草稿可编辑，不代表已经替换实际 SQL；仍需点击应用。
    setDraftDirty(true);
  };

  const replaceMainTable = (nextMainTable: NonNullable<QueryModel['mainTable']>, message: string) => {
    const alias = nextMainTable.alias?.trim() || query.mainTable.alias?.trim() || 't0';
    const nextResult = createDefaultQuery(expectKind, dialect).result;
    mutateQuery((current) => ({
      ...current,
      keepSourceProjection: false,
      mainTable: { ...nextMainTable, alias },
      // 主表变化后旧字段不能继续隐藏在条件/结果中；JOIN 保留，但 ON 中引用
      // 旧主表别名的一侧也必须重选，避免同名字段被静默当成新主表字段。
      filter: null,
      result: nextResult,
      joins: current.joins.map((join) => ({
        ...join,
        on: join.on.map((key) => ({
          left:
            key.left.table === alias ? { ...key.left, column: '' } : key.left,
          right:
            key.right.table === alias ? { ...key.right, column: '' } : key.right,
        })),
      })),
    }));
    setDatasourceNotice(message);
  };

  const selectMainTable = (key: string) => {
    const identity = decodeTableKey(key);
    if (!identity || !identity.name) return;
    const actual = tables.find((table) => tableKey(table) === key);
    replaceMainTable(
      {
        source: 'table',
        schema: actual?.schema ?? identity.schema,
        name: identity.name,
        alias: query.mainTable.alias?.trim() || 't0',
      },
      '主表已更换：旧 SQL 数据集、过滤条件、返回字段以及引用主表的 ON 字段已清空。请完善 JOIN 和结果配置后再应用。',
    );
  };

  const editSqlAsDataset = () => {
    const sourceSql = sqlRef.current.trim();
    const sourceError = validateSourceSql(sourceSql);
    if (sourceError) {
      setDraft((current) => ({ ...current, mode: 'sql', parseError: sourceError }));
      return;
    }
    const inferred = inferSourceOutputColumns(sourceSql, dialect as 0 | 1 | 2 | 3);
    const fallback = createDefaultQuery(expectKind, dialect);
    const keepSourceProjection = expectKind === 0;
    const nextResult = keepSourceProjection
      ? { kind: 'exists' as const, columns: [], distinct: false, castText: false }
      : fallback.result;
    setDraft((current) => ({
      mode: 'visual',
      parseError: null,
      notice: inferred.length
        ? `已保守识别 ${inferred.length} 个显式输出别名；请核对并补充其余输出列。外层条件作用于原 SQL 的结果行，点击“应用更改”后才会替换当前 SQL。`
        : '无法可靠推断输出列名，请在“SQL 数据集”中手动添加 SELECT 的实际输出列。原 SQL 会完整保留为派生表，点击“应用更改”后才会替换当前 SQL。',
      query: {
        ...fallback,
        dialect,
        keepSourceProjection,
        mainTable: {
          source: 'sql',
          name: 'SQL_DATASET',
          alias: current.query.mainTable.alias?.trim() || 't0',
          sourceSql,
          outputColumns: inferred,
        },
        result: nextResult,
      },
    }));
    setDraftDirty(true);
  };

  const addJoin = () => {
    const usedIndexes = query.joins.map((join) => {
      const match = /^t(\d+)$/.exec(effectiveAlias(join));
      return match ? Number(match[1]) : 0;
    });
    let suffix = Math.max(0, ...usedIndexes) + 1;
    while ([query.mainTable, ...query.joins].some((table) => effectiveAlias(table) === `t${suffix}`)) {
      suffix += 1;
    }
    const alias = `t${suffix}`;
    const previousAlias = tableContexts[tableContexts.length - 1]?.alias || effectiveAlias(query.mainTable);
    const join: JoinSpec = {
      type: 'inner',
      schema: '',
      name: '',
      alias,
      on: [
        {
          left: { table: previousAlias, column: '' },
          right: { table: alias, column: '' },
        },
      ],
    };
    mutateQuery((current) => ({ ...current, joins: [...current.joins, join] }));
  };

  const changeTableAlias = (target: 'main' | number, rawAlias: string) => {
    mutateQuery((current) => {
      const table = target === 'main' ? current.mainTable : current.joins[target];
      if (!table) return current;
      const previous = effectiveAlias(table);
      // 输入过程中允许空白；失焦时再规范化。引用先跟随当前输入，清空时
      // 自动回落到真实表名，避免正在编辑时所有字段都变成悬空引用。
      const alias = rawAlias;
      const next = alias.trim() || table.name.trim();
      const renamed = next && next !== previous
        ? renameTableAliasReferences(current, previous, next)
        : current;
      if (target === 'main') {
        return { ...renamed, mainTable: { ...renamed.mainTable, alias } };
      }
      return {
        ...renamed,
        joins: renamed.joins.map((join, joinIndex) =>
          joinIndex === target ? { ...join, alias } : join,
        ),
      };
    });
  };

  const updateJoin = (index: number, patch: Partial<JoinSpec>) => {
    mutateQuery((current) => ({
      ...current,
      joins: current.joins.map((join, joinIndex) =>
        joinIndex === index ? { ...join, ...patch } : join,
      ),
    }));
  };

  const selectJoinTable = (index: number, key: string) => {
    const identity = decodeTableKey(key);
    if (!identity?.name) return;
    const actual = tables.find((table) => tableKey(table) === key);
    const join = query.joins[index];
    if (!join) return;
    const alias = effectiveAlias(join);
    mutateQuery((current) => {
      const cleared = clearAliasReferences(current, alias);
      return {
        ...cleared,
        joins: cleared.joins.map((item, joinIndex) =>
          joinIndex === index
            ? {
                ...item,
                schema: actual?.schema ?? identity.schema,
                name: identity.name,
                on: [
                  {
                    left: { table: tableContexts[index]?.alias ?? '', column: '' },
                    right: { table: alias, column: '' },
                  },
                ],
              }
            : item,
        ),
      };
    });
    setDatasourceNotice(
      `JOIN ${index + 1} 的表已更换；该别名在 ON、过滤、排序和结果中的旧字段均已清空，请重新选择后再应用。`,
    );
  };

  const removeJoin = (index: number) => {
    const alias = effectiveAlias(query.joins[index]);
    mutateQuery((current) => ({
      ...current,
      joins: current.joins.filter((_, joinIndex) => joinIndex !== index),
    }));
    setDatasourceNotice(
      `已移除 JOIN${alias ? `（${alias}）` : ''}。若过滤、ON、排序或返回字段仍引用该别名，校验会阻止应用，请按错误提示重选或删除。`,
    );
  };

  const patchResult = <K extends QueryResult['kind']>(
    kind: K,
    patch: Partial<Extract<QueryResult, { kind: K }>>,
  ) => {
    mutateQuery((current) => {
      if (current.result.kind !== kind) return current;
      return {
        ...current,
        result: { ...current.result, ...patch } as QueryResult,
      };
    });
  };

  const mainErrors = build.errors.filter(
    (error) => error.includes('主表') || error.startsWith('请选择主表'),
  );
  const filterErrors = build.errors.filter((error) => error.startsWith('过滤条件'));
  const resultErrors = build.errors.filter(
    (error) =>
      !error.startsWith('过滤条件') &&
      !/^第 \d+ 个 JOIN/.test(error) &&
      !error.includes('主表') &&
      !error.startsWith('请选择主表'),
  );

  const result = query.result;
  const orders = result.kind === 'scalar' ? result.orderBy ?? [] : [];
  const isSqlDataset = query.mainTable.source === 'sql';
  const canAddJoin = isSqlDataset || !!query.mainTable.name;
  const hasSelectedMainColumns = tableContexts[0]?.columns.length > 0;

  const schemaAlert = schemaError ? (
    <Alert
      type="warning"
      showIcon
      className="dcc-qe-section-alert"
      message="读取数据源表结构失败"
      description={
        <div className="dcc-qe-schema-error">
          <span>{schemaError}</span>
          <Button size="small" icon={<RefreshCw />} onClick={() => setSchemaNonce((value) => value + 1)}>
            重新读取
          </Button>
          <Typography.Text type="secondary">也可以切换到手写 SQL，原文不会被清空。</Typography.Text>
        </div>
      }
    />
  ) : !schemaLoading && tables.length === 0 && datasourceId ? (
    <Alert
      type="warning"
      showIcon
      className="dcc-qe-section-alert"
      message="数据源没有返回可选择的表"
      description="请确认账号具有元数据读取权限，或点击刷新；仍可切换到手写 SQL。"
      action={
        <Button size="small" icon={<RefreshCw />} onClick={() => setSchemaNonce((value) => value + 1)}>
          刷新
        </Button>
      }
    />
  ) : null;

  return (
    <div className={`dcc-qe${compact ? ' dcc-qe-compact' : ''}`}>
      <div className="dcc-qe-mode-bar">
        <Segmented
          value={mode}
          options={[
            { value: 'visual', label: '可视化构建' },
            { value: 'sql', label: '手写 SQL' },
          ]}
          onChange={(value) => changeMode(value as QueryEditorMode)}
        />
        <div className="dcc-qe-status">
          {mode === 'visual' ? (
            <Tag color={draftDirty ? 'warning' : 'success'}>
              {draftDirty ? '有未应用更改' : '无未应用的图形更改'}
            </Tag>
          ) : (
            <Tag color="blue">手写 SQL 是实际执行内容</Tag>
          )}
          {mode === 'sql' && draftDirty && <Tag color="warning">图形草稿与当前 SQL 不一致</Tag>}
          {!compact && (
            <Typography.Text type="secondary">
              图形编辑不会自动覆盖 checkSql，只有点击“应用更改”才生效。
            </Typography.Text>
          )}
        </div>
      </div>

      {draft.notice && (
        <Alert
          type="warning"
          showIcon
          closable
          className="dcc-qe-section-alert"
          message="请核对图形配置"
          description={draft.notice}
          onClose={() => setDraft((current) => ({ ...current, notice: null }))}
        />
      )}
      {datasourceNotice && (
        <Alert
          type="warning"
          showIcon
          closable
          className="dcc-qe-section-alert"
          message="表或数据源已变化"
          description={datasourceNotice}
          onClose={() => setDatasourceNotice(null)}
        />
      )}
      {draft.parseError && (
        <Alert
          type="error"
          showIcon
          closable
          className="dcc-qe-section-alert"
          message="无法可靠拆解原 SQL；原文未修改"
          description={(
            <div className="dcc-qe-parse-error">
              <div>{draft.parseError}</div>
              {mode === 'sql' && sql.trim() && (
                <div className="dcc-qe-parse-recovery">
                  <span>不必理解原 SQL 内部结构，也可以把它作为数据集，在外层继续配置过滤、JOIN 和返回列。</span>
                  <Button size="small" onClick={editSqlAsDataset}>以此 SQL 为基础图形化编辑</Button>
                </div>
              )}
            </div>
          )}
          onClose={() => setDraft((current) => ({ ...current, parseError: null }))}
        />
      )}
      {!datasourceId && (
        <Alert
          type="info"
          showIcon
          className="dcc-qe-section-alert"
          message="请先选择数据源"
          description="数据源位于上半部分的基本信息中；未选择前不能应用图形查询。"
        />
      )}

      {mode === 'sql' ? (
        <div className="dcc-qe-sql-mode">
          <Alert
            type="info"
            showIcon
            className="dcc-qe-section-alert"
            message="当前手写 SQL 会直接作为实际执行内容"
            description="每次编辑都会同步到表单，但不会自动更新图形快照。可随时切回可视化继续编辑旧草稿；转换成功并点击应用后才会替换这段 SQL。"
          />
          <Input.TextArea
            value={sql}
            onChange={(event) => handleManualSqlChange(event.target.value)}
            className="dcc-sql dcc-qe-sql-input"
            rows={compact ? 8 : 12}
            placeholder="在此输入只读 SELECT 查询"
            spellCheck={false}
          />
          <div className="dcc-qe-sql-actions">
            <Button icon={<Check />} onClick={tryParseManualSql}>
              完整拆解并转为可视化
            </Button>
            <Button onClick={editSqlAsDataset}>保留原文，图形化外层编辑</Button>
            {expectKind === 3 && (
              <Select
                allowClear
                value={legacyTimeStorage}
                className="dcc-qe-legacy-storage"
                placeholder="数字 epoch 列单位（转换时可选）"
                options={[
                  { value: 'epochMs', label: '数字列：毫秒 epoch' },
                  { value: 'epochSec', label: '数字列：秒 epoch' },
                ]}
                onChange={(value?: TimeStorage) => setLegacyTimeStorage(value)}
              />
            )}
            <Typography.Text type="secondary">
              无法识别的 WITH、子查询、复杂 JOIN/函数会保留手写，不会猜测性改写。
              {expectKind === 3 ? ' 数字 epoch 的毫秒/秒无法从 SQL 本身判断，需要时请显式选择。' : ''}
            </Typography.Text>
          </div>
        </div>
      ) : (
        <div className="dcc-qe-visual">
          <section className="dcc-qe-section">
            <div className="dcc-qe-section-heading">
              <span className="dcc-qe-section-index">1</span>
              <div>
                <Typography.Text strong>数据源与主表</Typography.Text>
                <div className="dcc-qe-section-subtitle">字段引用固定带表别名，避免多表同名字段歧义。</div>
              </div>
              <span className="dcc-qe-flex-spacer" />
              <Button
                size="small"
                icon={<RefreshCw />}
                loading={schemaLoading}
                onClick={() => setSchemaNonce((value) => value + 1)}
              >
                刷新表结构
              </Button>
            </div>
            {schemaAlert}
            <div className="dcc-qe-main-table-row">
              {isSqlDataset ? (
                <Tag color="processing" className="dcc-qe-dataset-tag">现有 SQL 数据集</Tag>
              ) : (
                <QuerySelect
                  disabled={!datasourceId}
                  value={resolvedMainTable.name ? tableKey(resolvedMainTable) : undefined}
                  className="dcc-qe-main-table-select"
                  placeholder={schemaLoading ? '正在读取表结构…' : '搜索并选择主表'}
                  emptyText={schemaLoading ? '正在读取表结构…' : '没有可选表，请刷新或检查数据源权限'}
                  options={mainTableOptions}
                  onChange={(key) => {
                    if (typeof key === 'string') selectMainTable(key);
                  }}
                />
              )}
              {isSqlDataset ? (
                <label className="dcc-qe-table-alias" title="派生表必须有外层别名，供过滤和返回字段引用">
                  <span>别名</span>
                  <Input
                    value={query.mainTable.alias ?? ''}
                    placeholder="t0"
                    aria-label="SQL 数据集外层表别名"
                    spellCheck={false}
                    onChange={(event) => changeTableAlias('main', event.target.value)}
                  />
                </label>
              ) : (
                <label className="dcc-qe-table-alias" title="可修改字段引用别名；留空则使用真实表名且不写 AS">
                  <span>别名</span>
                  <Input
                    value={query.mainTable.alias ?? ''}
                    placeholder={query.mainTable.name || '留空使用表名'}
                    aria-label="主表别名，留空使用真实表名"
                    spellCheck={false}
                    onChange={(event) => changeTableAlias('main', event.target.value)}
                  />
                </label>
              )}
              {isSqlDataset ? (
                <Button
                  size="small"
                  onClick={() => replaceMainTable(
                    { source: 'table', schema: '', name: '', alias: query.mainTable.alias || 't0' },
                    '已退出 SQL 数据集；请选择普通数据表。旧过滤、返回字段和 ON 引用已清空，原数据集 SQL 在重新进入前可从手写 SQL 找回（未应用前不会覆盖实际 SQL）。',
                  )}
                >
                  切换为数据表
                </Button>
              ) : (
                <Button size="small" onClick={editSqlAsDataset}>使用当前 SQL 作为数据集</Button>
              )}
              {!isSqlDataset && query.mainTable.name && !hasSelectedMainColumns && !schemaLoading && !schemaError && tables.length > 0 && (
                <Typography.Text type="warning">该表未返回字段，请刷新 schema 或改用 SQL 数据集。</Typography.Text>
              )}
            </div>
            {isSqlDataset && (
              <SqlDatasetEditor
                table={query.mainTable}
                dialect={dialect}
                onChange={(patch) => mutateQuery((current) => ({
                  ...current,
                  mainTable: { ...current.mainTable, ...patch },
                }))}
              />
            )}
            {mainErrors.length > 0 && (
              <div className="dcc-qe-inline-errors" role="alert">
                {mainErrors.map((error) => (
                  <div key={error}>{error}</div>
                ))}
              </div>
            )}
          </section>

          <section className="dcc-qe-section">
            <div className="dcc-qe-section-heading">
              <span className="dcc-qe-section-index">2</span>
              <div>
                <Typography.Text strong>关联 JOIN（可选）</Typography.Text>
                <div className="dcc-qe-section-subtitle">仅支持 INNER / LEFT JOIN 和等值 ON 条件，不生成无 ON 的关联。</div>
              </div>
              <span className="dcc-qe-flex-spacer" />
              <Button type="dashed" size="small" icon={<Plus />} disabled={!canAddJoin} onClick={addJoin}>
                添加 JOIN
              </Button>
            </div>
            {query.joins.length === 0 && (
              <Typography.Text type="secondary">未添加 JOIN 时只查询主表。</Typography.Text>
            )}
            <div className="dcc-qe-join-list">
              {query.joins.map((join, index) => (
                <JoinEditor
                  key={index}
                  join={join}
                  index={index}
                  tables={tableContexts}
                  tableOptions={tableOptions}
                  errors={build.errors}
                  canAddCondition={canAddJoin}
                  onChange={(patch) => updateJoin(index, patch)}
                  onAliasChange={(alias) => changeTableAlias(index, alias)}
                  onTableChange={(key) => selectJoinTable(index, key)}
                  onRemove={() => removeJoin(index)}
                />
              ))}
            </div>
          </section>

          <section className="dcc-qe-section">
            <div className="dcc-qe-section-heading">
              <span className="dcc-qe-section-index">3</span>
              <div>
                <Typography.Text strong>过滤条件</Typography.Text>
                <div className="dcc-qe-section-subtitle">最多两层条件组；相对时间按目标数据库当前时间计算。</div>
              </div>
            </div>
            {query.filter ? (
              <ConditionGroupEditor
                group={query.filter}
                depth={1}
                pathLabel="过滤条件"
                errors={filterErrors}
                tables={tableContexts}
                onChange={(group) =>
                  mutateQuery((current) => ({
                    ...current,
                    filter: group.children.length ? group : null,
                  }))
                }
              />
            ) : (
              <div className="dcc-qe-empty-filter">
                <Typography.Text type="secondary">未设置 WHERE 条件，表示查询全表。</Typography.Text>
                <Button
                  size="small"
                  type="dashed"
                  icon={<Plus />}
                  disabled={!canAddJoin}
                  onClick={() =>
                    mutateQuery((current) => ({
                      ...current,
                      filter: { combinator: 'and', children: [createCondition(tableContexts)] },
                    }))
                  }
                >
                  添加过滤条件
                </Button>
              </div>
            )}
          </section>

          <section className="dcc-qe-section">
            <div className="dcc-qe-section-heading">
              <span className="dcc-qe-section-index">4</span>
              <div>
                <Typography.Text strong>返回结果 / 聚合 / 排序</Typography.Text>
                <div className="dcc-qe-section-subtitle">
                  {expectKind === 0
                    ? '明细可返回多列，不自动添加检测 LIMIT。'
                    : expectKind === 4
                      ? '结果集对比只接受一列 key，并忽略顺序。'
                      : '该判据必须保持一行一列，避免破坏既有结果集契约。'}
                </div>
              </div>
            </div>

            {result.kind === 'exists' && (
              <div className="dcc-qe-result-grid">
                {isSqlDataset && (
                  <div className="dcc-qe-result-wide">
                    <Checkbox
                    checked={query.keepSourceProjection === true}
                    onChange={(event) => mutateQuery((current) => ({
                      ...current,
                      keepSourceProjection: event.target.checked,
                      result: current.result.kind === 'exists'
                        ? {
                            ...current.result,
                            columns: event.target.checked ? [] : current.result.columns,
                            distinct: event.target.checked ? false : current.result.distinct,
                            ...(event.target.checked ? { outputAlias: undefined } : {}),
                          }
                        : current.result,
                    }))}
                    >
                      保留原 SQL 的全部输出列（生成 t0.*，不再加 DISTINCT/CAST）
                    </Checkbox>
                  </div>
                )}
                <label className="dcc-qe-field-block dcc-qe-result-wide">
                  <Typography.Text>返回明细列（可空 = *）</Typography.Text>
                  <FieldMultiSelect
                    disabled={query.keepSourceProjection === true}
                    value={result.columns ?? []}
                    tables={tableContexts}
                    onChange={(refs) => {
                      const oldColumns = result.columns ?? [];
                      const columns = refs.map((ref) => {
                        const old = oldColumns.find(
                          (column) => column.table === ref.table && column.column === ref.column,
                        );
                        return {
                          ...ref,
                          ...(old?.outputAlias ? { outputAlias: old.outputAlias } : {}),
                        };
                      });
                      patchResult('exists', { columns });
                    }}
                  />
                </label>
                <Checkbox
                  checked={result.distinct === true}
                  disabled={query.keepSourceProjection === true}
                  onChange={(event) => patchResult('exists', { distinct: event.target.checked })}
                >
                  DISTINCT 去重
                </Checkbox>
                {(result.columns?.length ?? 0) > 0 && !query.keepSourceProjection && (
                  <div className="dcc-qe-output-columns dcc-qe-result-wide">
                    <Typography.Text strong>输出顺序与列别名</Typography.Text>
                    {(result.columns ?? []).map((column, index) => {
                      const updateColumns = (columns: typeof result.columns) => patchResult('exists', { columns });
                      const move = (offset: number) => {
                        const next = [...(result.columns ?? [])];
                        const target = index + offset;
                        if (target < 0 || target >= next.length) return;
                        [next[index], next[target]] = [next[target], next[index]];
                        updateColumns(next);
                      };
                      return (
                        <div className="dcc-qe-output-column-row" key={`${refKey(column)}-${index}`}>
                          <span className="dcc-qe-order-index">{index + 1}</span>
                          <FieldSelect
                            value={column}
                            tables={tableContexts}
                            onChange={(ref) => {
                              const next = [...(result.columns ?? [])];
                              next[index] = {
                                ...(ref ?? { table: '', column: '' }),
                                ...(column.outputAlias ? { outputAlias: column.outputAlias } : {}),
                              };
                              updateColumns(next);
                            }}
                          />
                          <Input
                            className="dcc-qe-output-alias-input"
                            value={column.outputAlias ?? ''}
                            placeholder="输出列别名；留空不使用 AS"
                            onChange={(event) => {
                              const next = [...(result.columns ?? [])];
                              next[index] = { ...column, outputAlias: event.target.value };
                              updateColumns(next);
                            }}
                          />
                          <Button size="small" disabled={index === 0} onClick={() => move(-1)}>上移</Button>
                          <Button size="small" disabled={index === (result.columns?.length ?? 0) - 1} onClick={() => move(1)}>下移</Button>
                          <Button
                            size="small"
                            type="text"
                            danger
                            icon={<Trash2 />}
                            aria-label={`移除返回列 ${index + 1}`}
                            onClick={() => updateColumns((result.columns ?? []).filter((_, i) => i !== index))}
                          />
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {result.kind === 'count' && (
              <div className="dcc-qe-result-grid">
                <div className="dcc-qe-field-block">
                  <Typography.Text>计数方式</Typography.Text>
                  <Segmented
                    value={result.column ? 'column' : 'all'}
                    options={[
                      { value: 'all', label: 'count(*) 计数行数' },
                      { value: 'column', label: '指定非空列计数' },
                    ]}
                    onChange={(value) => {
                      if (value === 'all') {
                        patchResult('count', { column: null, distinct: false });
                      } else {
                        patchResult('count', { column: firstField(tableContexts) });
                      }
                    }}
                  />
                </div>
                {result.column && (
                  <label className="dcc-qe-field-block">
                    <Typography.Text>计数列（忽略 NULL）</Typography.Text>
                    <FieldSelect
                      value={result.column}
                      tables={tableContexts}
                      onChange={(column) => patchResult('count', { column })}
                    />
                  </label>
                )}
                <Checkbox
                  checked={result.distinct === true}
                  disabled={!result.column}
                  onChange={(event) => patchResult('count', { distinct: event.target.checked })}
                >
                  COUNT(DISTINCT column)
                </Checkbox>
                <label className="dcc-qe-field-block dcc-qe-output-alias">
                  <Typography.Text>输出列名（可选）</Typography.Text>
                  <Input
                    value={result.outputAlias ?? ''}
                    placeholder="例如 VALUE；留空不添加 AS"
                    onChange={(event) =>
                      patchResult('count', { outputAlias: event.target.value })
                    }
                  />
                </label>
              </div>
            )}

            {result.kind === 'scalar' && (
              <div className="dcc-qe-result-grid">
                <label className="dcc-qe-field-block">
                  <Typography.Text>取值字段</Typography.Text>
                  <FieldSelect
                    value={result.column ?? null}
                    tables={tableContexts}
                    onChange={(column) => patchResult('scalar', { column })}
                  />
                </label>
                <label className="dcc-qe-field-block">
                  <Typography.Text>取值方式</Typography.Text>
                  <Select
                    value={result.aggregation}
                    options={AGGREGATION_OPTIONS}
                    onChange={(aggregation: ScalarAggregation) => {
                      if (aggregation === 'first') {
                        patchResult('scalar', {
                          aggregation,
                          limit: 1,
                          legacy: false,
                        });
                      } else {
                        patchResult('scalar', {
                          aggregation,
                          orderBy: [],
                          limit: undefined,
                          legacy: false,
                        });
                      }
                    }}
                  />
                </label>
                {result.aggregation === 'first' && (
                  <div className="dcc-qe-order-editor dcc-qe-result-wide">
                    <div className="dcc-qe-order-head">
                      <Typography.Text strong>多字段排序（按顺序生效）</Typography.Text>
                      <Button
                        size="small"
                        type="dashed"
                        icon={<Plus />}
                        onClick={() => patchResult('scalar', {
                          orderBy: [...orders, { field: firstField(tableContexts), direction: 'desc' }],
                        })}
                      >
                        添加排序
                      </Button>
                    </div>
                    {orders.length === 0 && <Typography.Text type="warning">未配置排序，第一行返回结果不确定。</Typography.Text>}
                    {orders.map((order, index) => {
                      const updateOrders = (next: NonNullable<typeof result.orderBy>) => patchResult('scalar', { orderBy: next });
                      const move = (offset: number) => {
                        const next = [...orders];
                        const target = index + offset;
                        if (target < 0 || target >= next.length) return;
                        [next[index], next[target]] = [next[target], next[index]];
                        updateOrders(next);
                      };
                      return (
                        <div className="dcc-qe-order-row" key={index}>
                          <span className="dcc-qe-order-index">{index + 1}</span>
                          <FieldSelect
                            value={order.field}
                            tables={tableContexts}
                            placeholder={`排序字段 ${index + 1}`}
                            onChange={(field) => {
                              const next = [...orders];
                              next[index] = { ...order, field: field ?? { table: '', column: '' } };
                              updateOrders(next);
                            }}
                          />
                          <Select
                            value={order.direction}
                            options={[
                              { value: 'desc', label: '倒序 DESC' },
                              { value: 'asc', label: '正序 ASC' },
                            ]}
                            onChange={(direction: SortDirection) => {
                              const next = [...orders];
                              next[index] = { ...order, direction };
                              updateOrders(next);
                            }}
                          />
                          <Button size="small" disabled={index === 0} onClick={() => move(-1)}>上移</Button>
                          <Button size="small" disabled={index === orders.length - 1} onClick={() => move(1)}>下移</Button>
                          <Button
                            size="small"
                            type="text"
                            danger
                            icon={<Trash2 />}
                            aria-label={`删除排序 ${index + 1}`}
                            onClick={() => updateOrders(orders.filter((_, i) => i !== index))}
                          />
                        </div>
                      );
                    })}
                    <Typography.Text type="secondary" className="dcc-qe-result-note">
                      新配置的第一行查询固定 LIMIT 1；旧 SQL 缺少 LIMIT 时会保留原形态并给出警告。
                    </Typography.Text>
                  </div>
                )}
                <label className="dcc-qe-field-block dcc-qe-output-alias">
                  <Typography.Text>输出列名（可选）</Typography.Text>
                  <Input
                    value={result.outputAlias ?? ''}
                    placeholder="例如 VALUE；留空不添加 AS"
                    onChange={(event) =>
                      patchResult('scalar', { outputAlias: event.target.value })
                    }
                  />
                </label>
              </div>
            )}

            {result.kind === 'freshness' && (
              <div className="dcc-qe-result-grid">
                <label className="dcc-qe-field-block">
                  <Typography.Text>时间字段</Typography.Text>
                  <FieldSelect
                    value={result.column ?? null}
                    tables={tableContexts}
                    onChange={(column) => patchResult('freshness', { column })}
                  />
                </label>
                <label className="dcc-qe-field-block">
                  <Typography.Text>字段存储形式</Typography.Text>
                  <Select
                    value={result.storage}
                    options={STORAGE_OPTIONS}
                    onChange={(storage: TimeStorage) => {
                      const output: TimeFormat =
                        storage === 'epochMs'
                          ? 'epochMs'
                          : storage === 'epochSec'
                            ? 'epochSec'
                            : result.output;
                      patchResult('freshness', { storage, output });
                    }}
                  />
                </label>
                <label className="dcc-qe-field-block">
                  <Typography.Text>输出 / 判据时间单位</Typography.Text>
                  <Select
                    value={result.output}
                    options={TIME_FORMAT_OPTIONS}
                    onChange={(output: TimeFormat) => patchResult('freshness', { output })}
                  />
                </label>
                <Typography.Text type="secondary" className="dcc-qe-result-note">
                  {result.storage === 'timestamp'
                    ? 'SQL 取最新时间并由数据库转换为 epoch；应用时会把输出单位同步给判据。'
                    : `数字列直接取 MAX，输出单位必须与存储一致（${result.storage === 'epochMs' ? '毫秒' : '秒'}）。`}
                  空结果和 NULL 仍按断流处理。
                </Typography.Text>
                <label className="dcc-qe-field-block dcc-qe-output-alias">
                  <Typography.Text>输出列名（可选）</Typography.Text>
                  <Input
                    value={result.outputAlias ?? ''}
                    placeholder="例如 VALUE；留空不添加 AS"
                    onChange={(event) =>
                      patchResult('freshness', { outputAlias: event.target.value })
                    }
                  />
                </label>
              </div>
            )}

            {result.kind === 'rowset' && (
              <div className="dcc-qe-result-grid">
                <label className="dcc-qe-field-block">
                  <Typography.Text>唯一 key 字段（一列）</Typography.Text>
                  <FieldSelect
                    value={result.column ?? null}
                    tables={tableContexts}
                    onChange={(column) => patchResult('rowset', { column })}
                  />
                </label>
                <Checkbox
                  checked={result.distinct !== false}
                  onChange={(event) => patchResult('rowset', { distinct: event.target.checked })}
                >
                  DISTINCT 去重（推荐）
                </Checkbox>
                <label className="dcc-qe-field-block dcc-qe-output-alias">
                  <Typography.Text>输出列名（可选）</Typography.Text>
                  <Input
                    value={result.outputAlias ?? ''}
                    placeholder="例如 VALUE；留空不添加 AS"
                    onChange={(event) =>
                      patchResult('rowset', { outputAlias: event.target.value })
                    }
                  />
                </label>
              </div>
            )}

            {resultErrors.length > 0 && (
              <div className="dcc-qe-inline-errors" role="alert">
                {resultErrors.map((error) => (
                  <div key={error}>{error}</div>
                ))}
              </div>
            )}
          </section>

          <section className="dcc-qe-section dcc-qe-preview-section">
            <div className="dcc-qe-section-heading">
              <span className="dcc-qe-section-index">5</span>
              <div>
                <Typography.Text strong>SQL 预览与应用</Typography.Text>
                <div className="dcc-qe-section-subtitle">
                  预览只用于核对；点击应用后才写入实际 checkSql 和图形快照。
                </div>
              </div>
              <span className="dcc-qe-flex-spacer" />
              <Button
                type="primary"
                icon={<Check />}
                disabled={!build.valid || !build.sql || !datasourceId}
                onClick={applyDraft}
              >
                应用更改
              </Button>
            </div>

            <Input.TextArea
              readOnly
              value={build.sql}
              rows={compact ? 3 : 5}
              className="dcc-sql dcc-qe-sql-preview"
              placeholder={
                build.valid
                  ? '配置完成后在此预览 SQL'
                  : '当前配置尚未通过校验，补齐必填项后才会生成可应用 SQL'
              }
            />

            {build.errors.length > 0 && (
              <Alert
                type="error"
                showIcon
                className="dcc-qe-validation-alert"
                message={`还有 ${build.errors.length} 个问题，修正后才能应用`}
                description={
                  <ul className="dcc-qe-error-list">
                    {build.errors.map((error) => (
                      <li key={error}>{error}</li>
                    ))}
                  </ul>
                }
              />
            )}
            {build.warnings.length > 0 && (
              <Alert
                type="warning"
                showIcon
                className="dcc-qe-validation-alert"
                message="可以应用，但请确认以下风险"
                description={
                  <ul className="dcc-qe-error-list">
                    {build.warnings.map((warning) => (
                      <li key={warning}>{warning}</li>
                    ))}
                  </ul>
                }
              />
            )}
            <div className="dcc-qe-preview-footer">
              <Typography.Text type="secondary">
                {build.valid
                  ? '校验已通过；应用后仍可切换手写 SQL 继续修改。'
                  : '错误会阻止生成和应用，不会用空 SQL 或猜测配置覆盖原文。'}
              </Typography.Text>
              {build.timeFormat && <Tag color="processing">应用时同步时间单位：{build.timeFormat}</Tag>}
            </div>
          </section>
        </div>
      )}
    </div>
  );
});

export default QueryEditor;
