/**
 * # SQL 图形生成器
 *
 * 只负责把「数据源 → 表 → 字段 → AND 条件」拼成一条只读 SQL，**不直接改表单
 * 的值**：用户点「生成并填入 SQL」后才覆盖检查 SQL。因此它既可以当新手的
 * 脚手架，也不会在编辑已有检查项时悄悄替换运营手写的 SQL。
 *
 * 判据参数（计数上下限、比较方式、最大年龄）在表单的「检查规则」里配置，这里
 * 只按判据类型生成对应形态的 SQL；跨库差异集中在标识符引用、文本转换、epoch
 * 表达式三个 helper 里。
 */

import { CheckOutlined, DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { Alert, Button, Col, Divider, Input, Row, Select, Space, Typography } from 'antd';
import { useEffect, useMemo, useState } from 'react';
import { datasourceApi } from '../../api/datasource';
import type {
  DatasourceKind,
  DccDatasourceVo,
  DccTableSchemaVo,
  ExpectKind,
  TimeFormat,
} from '../../api/types';
import { isDecimal } from './rule';

type Agg = 'first' | 'max' | 'min' | 'sum' | 'avg';
type CondOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'is_null' | 'not_null';
type TimeStorage = 'timestamp' | 'epochMs' | 'epochSec';

interface Condition {
  key: number;
  column: string;
  op: CondOp;
  valueType: 'text' | 'number';
  value: string;
}

const AGG_OPTIONS: { value: Agg; label: string }[] = [
  { value: 'first', label: '第一行（可加排序）' },
  { value: 'max', label: '最大值' },
  { value: 'min', label: '最小值' },
  { value: 'sum', label: '求和' },
  { value: 'avg', label: '平均值' },
];

const COND_OPTIONS: { value: CondOp; label: string }[] = [
  { value: 'eq', label: '等于' },
  { value: 'ne', label: '不等于' },
  { value: 'gt', label: '大于' },
  { value: 'gte', label: '大于等于' },
  { value: 'lt', label: '小于' },
  { value: 'lte', label: '小于等于' },
  { value: 'like', label: '包含' },
  { value: 'is_null', label: '为空' },
  { value: 'not_null', label: '不为空' },
];

const TIME_STORAGE_OPTIONS: { value: TimeStorage; label: string }[] = [
  { value: 'timestamp', label: 'timestamp / datetime（数据库时间类型）' },
  { value: 'epochMs', label: 'bigint 毫秒时间戳' },
  { value: 'epochSec', label: 'bigint 秒时间戳' },
];

function tableKey(table: DccTableSchemaVo): string {
  return table.schema ? `${table.schema}.${table.name}` : table.name;
}

function quoteIdent(kind: DatasourceKind, name: string): string {
  if (kind === 1 || kind === 2) return `\`${name.replace(/`/g, '``')}\``;
  return `"${name.replace(/"/g, '""')}"`;
}

function tableRef(kind: DatasourceKind, table?: DccTableSchemaVo): string {
  if (!table) return '';
  if (kind === 3 || !table.schema) return quoteIdent(kind, table.name);
  return `${quoteIdent(kind, table.schema)}.${quoteIdent(kind, table.name)}`;
}

function castText(kind: DatasourceKind, expr: string): string {
  if (kind === 0) return `(${expr})::text`;
  if (kind === 1 || kind === 2) return `cast(${expr} as char)`;
  return `cast(${expr} as text)`;
}

/** freshness：数据库时间类型 → epoch 毫秒 */
function epochMsMax(kind: DatasourceKind, column: string): string {
  const col = quoteIdent(kind, column);
  if (kind === 0) return `((extract(epoch from max(${col})) * 1000)::bigint)::text`;
  if (kind === 1 || kind === 2) {
    // unix_timestamp 对带毫秒的 datetime 会返回小数；先取整再转文本，避免
    // 生成 `1699999999123.000` 这种无法被整数判据解析的值
    return `cast(cast(unix_timestamp(max(${col})) * 1000 as signed) as char)`;
  }
  return `cast(cast((julianday(max(${col})) - 2440587.5) * 86400000 as integer) as text)`;
}

/** freshness：数据库时间类型 → epoch 秒 */
function epochSecMax(kind: DatasourceKind, column: string): string {
  const col = quoteIdent(kind, column);
  if (kind === 0) return `(extract(epoch from max(${col}))::bigint)::text`;
  if (kind === 1 || kind === 2) {
    return `cast(cast(unix_timestamp(max(${col})) as signed) as char)`;
  }
  return `cast(cast((julianday(max(${col})) - 2440587.5) * 86400 as integer) as text)`;
}

/** 数字 epoch 列：直接取最大值再转文本 */
function maxAsText(kind: DatasourceKind, column: string): string {
  return castText(kind, `max(${quoteIdent(kind, column)})`);
}

function literal(condition: Condition): string {
  const value = condition.value.trim();
  if (condition.valueType === 'number') return value || '0';
  return `'${value.replace(/'/g, "''")}'`;
}

function whereClause(kind: DatasourceKind, conditions: Condition[]): string {
  const parts = conditions
    .filter((condition) => condition.column && condition.op)
    .filter(
      (condition) =>
        condition.op === 'is_null' ||
        condition.op === 'not_null' ||
        condition.value.trim() !== '',
    )
    .map((condition) => {
      const left = quoteIdent(kind, condition.column);
      if (condition.op === 'is_null') return `${left} is null`;
      if (condition.op === 'not_null') return `${left} is not null`;
      const op: Record<Exclude<CondOp, 'is_null' | 'not_null'>, string> = {
        eq: '=',
        ne: '<>',
        gt: '>',
        gte: '>=',
        lt: '<',
        lte: '<=',
        like: 'like',
      };
      if (condition.op === 'like') {
        const pattern = literal(condition);
        return kind === 1 || kind === 2
          ? `${left} like concat('%', ${pattern}, '%')`
          : `${left} like '%' || ${pattern} || '%'`;
      }
      return `${left} ${op[condition.op]} ${literal(condition)}`;
    });
  return parts.length ? ` where ${parts.join(' and ')}` : '';
}

export function SqlCheckBuilder({
  datasources,
  datasourceId,
  expectKind,
  timeFormat,
  sampleLimit,
  onApply,
}: {
  datasources: DccDatasourceVo[];
  datasourceId: string;
  expectKind: ExpectKind;
  /** 判据里已选的时间单位；图形生成会按它选时间值的存储形式 */
  timeFormat?: TimeFormat;
  sampleLimit: number;
  onApply: (payload: { sql: string; timeFormat?: TimeFormat }) => void;
}) {
  const datasource = datasources.find((item) => item.id === datasourceId);
  const kind: DatasourceKind = datasource?.kind ?? 0;

  const [tables, setTables] = useState<DccTableSchemaVo[]>([]);
  const [loading, setLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [tableKeyValue, setTableKeyValue] = useState('');
  const [conditions, setConditions] = useState<Condition[]>([]);
  const [agg, setAgg] = useState<Agg>('max');
  const [valueColumn, setValueColumn] = useState('');
  const [timeColumn, setTimeColumn] = useState('');
  // 只描述“列里存的是什么”，不拿判据单位猜；具体列类型由下面的 effect 识别。
  // 初始给 timestamp 是安全默认，数字列会在拿到字段类型后自动切到 epochMs/Sec。
  const [timeStorage, setTimeStorage] = useState<TimeStorage>('timestamp');
  const [orderColumn, setOrderColumn] = useState('');
  const [orderDirection, setOrderDirection] = useState<'asc' | 'desc'>('desc');

  useEffect(() => {
    if (!datasource?.id) {
      setTables([]);
      setSchemaError(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setSchemaError(null);
    datasourceApi
      .schema(datasource.id)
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
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [datasource?.id]);

  useEffect(() => {
    if (!tables.length) {
      setTableKeyValue('');
      return;
    }
    if (!tables.some((table) => tableKey(table) === tableKeyValue)) {
      setTableKeyValue(tableKey(tables[0]));
    }
  }, [tables, tableKeyValue]);

  const selectedTable = tables.find((table) => tableKey(table) === tableKeyValue);
  const columns = selectedTable?.columns ?? [];
  const columnKey = columns.map((column) => `${column.name}:${column.dataType}`).join('|');

  useEffect(() => {
    const first = columns[0]?.name ?? '';
    setValueColumn(first);
    const time =
      columns.find((column) => /time|date|_at$|created|updated/i.test(column.name))?.name ?? first;
    setTimeColumn(time);
    setOrderColumn(time);
    setConditions([]);
    // columns 身份随 schema 重取而变；用 columnKey 避免同表重复重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTable?.schema, selectedTable?.name, columnKey]);

  // 时间列是数据库时间类型还是数字 epoch，按字段类型猜一个默认；用户仍可手动改。
  // 数字列默认跟随判据的 timeFormat，避免 bigint 秒列被生成成毫秒表达式。
  useEffect(() => {
    if (expectKind !== 3 || !timeColumn) return;
    const type = columns.find((column) => column.name === timeColumn)?.dataType.toLowerCase() ?? '';
    if (/timestamp|datetime|date|time/.test(type)) setTimeStorage('timestamp');
    else if (/int|bigint|numeric|decimal/.test(type)) {
      setTimeStorage(timeFormat === 'epochSec' ? 'epochSec' : 'epochMs');
    }
    // columns 身份随 schema 重取而变；用 columnKey 避免同表重复重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [timeColumn, columnKey, expectKind, timeFormat]);

  const sql = useMemo(() => {
    const from = tableRef(kind, selectedTable);
    if (!from) return '';
    const where = whereClause(kind, conditions);

    if (expectKind === 0) {
      // 明细行是异常样本：取全部列（非文本列在样本里显示 null），只限制行数
      const limit = Number.isFinite(sampleLimit) ? Math.max(1, Math.trunc(sampleLimit)) : 20;
      return `select * from ${from}${where} limit ${limit}`;
    }
    if (expectKind === 1) {
      return `select ${castText(kind, 'count(*)')} from ${from}${where}`;
    }
    if (expectKind === 2) {
      if (!valueColumn) return '';
      if (agg === 'first') {
        const order = orderColumn
          ? ` order by ${quoteIdent(kind, orderColumn)} ${orderDirection}`
          : '';
        return `select ${castText(kind, quoteIdent(kind, valueColumn))} from ${from}${where}${order} limit 1`;
      }
      return `select ${castText(kind, `${agg}(${quoteIdent(kind, valueColumn)})`)} from ${from}${where}`;
    }
    if (expectKind === 3) {
      if (!timeColumn) return '';
      if (timeStorage === 'timestamp') {
        const expr = timeFormat === 'epochSec' ? epochSecMax : epochMsMax;
        return `select ${expr(kind, timeColumn)} from ${from}${where}`;
      }
      if (timeStorage === 'epochSec') return `select ${epochSecMax(kind, timeColumn)} from ${from}${where}`;
      return `select ${maxAsText(kind, timeColumn)} from ${from}${where}`;
    }
    if (!valueColumn) return '';
    return `select distinct ${castText(kind, quoteIdent(kind, valueColumn))} from ${from}${where}`;
  }, [
    agg,
    conditions,
    expectKind,
    kind,
    orderColumn,
    orderDirection,
    sampleLimit,
    selectedTable,
    timeColumn,
    timeFormat,
    timeStorage,
    valueColumn,
  ]);

  /** 生成时要把 freshness 的时间单位同步给判据，否则 SQL 与判据会错位 */
  const timeFormatOfSql = (): TimeFormat | undefined => {
    if (expectKind !== 3) return undefined;
    if (timeStorage === 'epochSec') return 'epochSec';
    if (timeStorage === 'timestamp' && timeFormat === 'epochSec') return 'epochSec';
    return 'epochMs';
  };

  const conditionError = useMemo(() => {
    for (const condition of conditions) {
      if (condition.op === 'is_null' || condition.op === 'not_null') continue;
      if (condition.valueType === 'number' && condition.value.trim() && !isDecimal(condition.value)) {
        return `条件「${condition.column}」填的是数字，但值 ` + condition.value + ' 不是合法数字';
      }
    }
    return null;
  }, [conditions]);

  const addCondition = () => {
    setConditions((prev) => [
      ...prev,
      {
        key: Date.now() + prev.length,
        column: columns[0]?.name ?? '',
        op: 'eq',
        valueType: 'text',
        value: '',
      },
    ]);
  };

  const patchCondition = (key: number, patch: Partial<Condition>) => {
    setConditions((prev) => prev.map((item) => (item.key === key ? { ...item, ...patch } : item)));
  };

  const needValueColumn = expectKind === 2 || expectKind === 4;
  const needTimeColumn = expectKind === 3;
  const columnOptions = columns.map((column) => ({
    value: column.name,
    label: column.dataType ? `${column.name} (${column.dataType})` : column.name,
  }));

  return (
    <Space direction="vertical" size={12} style={{ width: '100%' }}>
      <Alert
        type="info"
        showIcon
        message="选表、选字段、加条件，点下面的按钮生成 SQL；生成后仍可在上方文本框继续手改。"
      />
      {schemaError && (
        <Alert
          type="warning"
          showIcon
          message="读取表结构失败，可以直接手写 SQL"
          description={schemaError}
        />
      )}

      <Row gutter={12}>
        <Col span={needValueColumn || needTimeColumn ? 14 : 24}>
          <Typography.Text type="secondary">表</Typography.Text>
          <Select
            showSearch
            loading={loading}
            style={{ width: '100%', marginTop: 4 }}
            placeholder={loading ? '读取表结构…' : '选择表'}
            value={tableKeyValue || undefined}
            optionFilterProp="label"
            onChange={setTableKeyValue}
            options={tables.map((table) => ({
              value: tableKey(table),
              label: `${tableKey(table)}（${table.columns.length} 列）`,
            }))}
            notFoundContent={loading ? '读取中' : '没有可选表'}
          />
        </Col>
        {(needValueColumn || needTimeColumn) && (
          <Col span={10}>
            <Typography.Text type="secondary">{needTimeColumn ? '时间字段' : '取值字段'}</Typography.Text>
            <Select
              showSearch
              style={{ width: '100%', marginTop: 4 }}
              placeholder="选择字段"
              value={needTimeColumn ? timeColumn || undefined : valueColumn || undefined}
              optionFilterProp="label"
              onChange={(value: string) => (needTimeColumn ? setTimeColumn(value) : setValueColumn(value))}
              options={columnOptions}
            />
          </Col>
        )}
      </Row>

      {expectKind === 2 && (
        <Row gutter={12}>
          <Col span={8}>
            <Typography.Text type="secondary">取值方式</Typography.Text>
            <Select style={{ width: '100%', marginTop: 4 }} value={agg} onChange={setAgg} options={AGG_OPTIONS} />
          </Col>
          {agg === 'first' && (
            <>
              <Col span={8}>
                <Typography.Text type="secondary">排序字段（可留空）</Typography.Text>
                <Select
                  allowClear
                  showSearch
                  style={{ width: '100%', marginTop: 4 }}
                  placeholder="不排序时第一行不确定"
                  value={orderColumn || undefined}
                  optionFilterProp="label"
                  onChange={(value?: string) => setOrderColumn(value ?? '')}
                  options={columnOptions}
                />
              </Col>
              <Col span={8}>
                <Typography.Text type="secondary">排序方向</Typography.Text>
                <Select
                  style={{ width: '100%', marginTop: 4 }}
                  value={orderDirection}
                  onChange={setOrderDirection}
                  options={[
                    { value: 'desc', label: '倒序（最新在前）' },
                    { value: 'asc', label: '正序' },
                  ]}
                />
              </Col>
            </>
          )}
        </Row>
      )}

      {expectKind === 3 && (
        <Row gutter={12}>
          <Col span={12}>
            <Typography.Text type="secondary">时间字段的存储形式</Typography.Text>
            <Select
              style={{ width: '100%', marginTop: 4 }}
              value={timeStorage}
              onChange={setTimeStorage}
              options={TIME_STORAGE_OPTIONS}
            />
          </Col>
          <Col span={12}>
            <Typography.Text type="secondary">说明</Typography.Text>
            <Typography.Text style={{ display: 'block', marginTop: 10 }} type="secondary">
              {timeStorage === 'timestamp'
                ? '生成 SQL 会把数据库时间转成毫秒 epoch'
                : timeStorage === 'epochSec'
                  ? '判据的时间单位也要切到「秒时间戳」'
                  : '生成 SQL 直接取数字列的最大值'}
            </Typography.Text>
          </Col>
        </Row>
      )}

      <Divider titlePlacement="start" plain style={{ margin: '4px 0' }}>
        过滤条件（AND）
      </Divider>

      {conditions.length === 0 && (
        <Typography.Text type="secondary">不加条件表示整表；需要按状态、时间等过滤时再加。</Typography.Text>
      )}

      {conditions.map((condition) => (
        <Row gutter={8} key={condition.key} align="middle">
          <Col span={7}>
            <Select
              showSearch
              style={{ width: '100%' }}
              value={condition.column || undefined}
              placeholder="字段"
              optionFilterProp="label"
              onChange={(value: string) => patchCondition(condition.key, { column: value })}
              options={columnOptions}
            />
          </Col>
          <Col span={5}>
            <Select
              style={{ width: '100%' }}
              value={condition.op}
              onChange={(value: CondOp) => patchCondition(condition.key, { op: value })}
              options={COND_OPTIONS}
            />
          </Col>
          <Col span={3}>
            <Select
              style={{ width: '100%' }}
              value={condition.valueType}
              disabled={condition.op === 'is_null' || condition.op === 'not_null'}
              onChange={(value: 'text' | 'number') => patchCondition(condition.key, { valueType: value })}
              options={[
                { value: 'text', label: '文本' },
                { value: 'number', label: '数字' },
              ]}
            />
          </Col>
          <Col span={8}>
            <Input
              style={{ width: '100%' }}
              disabled={condition.op === 'is_null' || condition.op === 'not_null'}
              value={condition.value}
              onChange={(event) => patchCondition(condition.key, { value: event.target.value })}
              placeholder="值"
            />
          </Col>
          <Col span={1}>
            <Button
              type="text"
              danger
              icon={<DeleteOutlined />}
              onClick={() => setConditions((prev) => prev.filter((item) => item.key !== condition.key))}
            />
          </Col>
        </Row>
      ))}

      <Button type="dashed" icon={<PlusOutlined />} onClick={addCondition} disabled={!columns.length} block>
        添加条件
      </Button>

      {conditionError && <Alert type="error" showIcon message={conditionError} />}

      <Divider titlePlacement="start" plain style={{ margin: '4px 0' }}>
        生成结果
      </Divider>
      <Input.TextArea
        readOnly
        rows={4}
        className="dcc-sql"
        value={sql || '（选表后生成）'}
        placeholder="选表后自动生成"
      />
      <Space>
        <Button
          type="primary"
          icon={<CheckOutlined />}
          disabled={!sql || !!conditionError}
          onClick={() => onApply({ sql, timeFormat: timeFormatOfSql() })}
        >
          生成并填入 SQL
        </Button>
        <Typography.Text type="secondary">
          {expectKind === 0
            ? `最多取 ${Math.max(1, sampleLimit)} 行样本`
            : expectKind === 3
              ? '生成后请确认判据里的时间单位一致'
              : '判据参数请在上面的规则区配置'}
        </Typography.Text>
      </Space>
    </Space>
  );
}
