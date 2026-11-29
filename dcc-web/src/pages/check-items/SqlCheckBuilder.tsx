/**
 * # SQL 检查图形配置
 *
 * 把「一条只读 SQL + 一条判据」拆成可选项：数据源 → 表 → 字段 → 简单 AND
 * 条件 → 判据。生成结果仍是普通 `checkSql` / `expectJson`，保存后与手写模式
 * 完全等价，复杂 SQL 随时可以切回手写。
 *
 * 跨库差异只集中在下面几个 helper：标识符引用、文本转换、epoch 毫秒表达式；
 * 其余部分三种库通用。
 */

import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import { Alert, Button, Col, Divider, Input, InputNumber, Row, Select, Space, Typography } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import { datasourceApi } from '../../api/datasource';
import type {
  DatasourceKind,
  DccDatasourceVo,
  DccTableSchemaVo,
  ExpectKind,
} from '../../api/types';

type Agg = 'first' | 'max' | 'min' | 'sum' | 'avg';
type CompareOp = 'eq' | 'ne' | 'range';
type CondOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'like' | 'is_null' | 'not_null';

interface Condition {
  key: number;
  column: string;
  op: CondOp;
  valueType: 'text' | 'number';
  value: string;
}

const AGG_OPTIONS: { value: Agg; label: string }[] = [
  { value: 'first', label: '第一行' },
  { value: 'max', label: '最大值' },
  { value: 'min', label: '最小值' },
  { value: 'sum', label: '求和' },
  { value: 'avg', label: '平均值' },
];

const COMPARE_OPTIONS: { value: CompareOp; label: string }[] = [
  { value: 'eq', label: '等于' },
  { value: 'ne', label: '不等于' },
  { value: 'range', label: '区间' },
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

const AGE_UNITS = [
  { value: 1, label: '秒' },
  { value: 60, label: '分钟' },
  { value: 3600, label: '小时' },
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

/** freshness 的 epoch 毫秒；三种库的日期函数不同，这里集中处理 */
function epochMsMax(kind: DatasourceKind, column: string): string {
  const col = quoteIdent(kind, column);
  if (kind === 0) return `((extract(epoch from max(${col})) * 1000)::bigint)::text`;
  if (kind === 1 || kind === 2) return `cast(unix_timestamp(max(${col})) * 1000 as char)`;
  return `cast(cast((julianday(max(${col})) - 2440587.5) * 86400000 as integer) as text)`;
}

function literal(condition: Condition): string {
  const value = condition.value.trim();
  if (condition.valueType === 'number') return value || '0';
  return `'${value.replace(/'/g, "''")}'`;
}

function whereClause(kind: DatasourceKind, conditions: Condition[]): string {
  const parts = conditions
    .filter((condition) => condition.column && condition.op)
    .filter((condition) => condition.op === 'is_null' || condition.op === 'not_null' || condition.value.trim() !== '')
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
  datasourceCode,
  expectKind,
  onChange,
}: {
  datasources: DccDatasourceVo[];
  datasourceCode: string;
  expectKind: ExpectKind;
  onChange: (payload: { checkSql: string; expectJson: string }) => void;
}) {
  const datasource = datasources.find((item) => item.code === datasourceCode);
  const kind: DatasourceKind = datasource?.kind ?? 0;

  const [tables, setTables] = useState<DccTableSchemaVo[]>([]);
  const [loading, setLoading] = useState(false);
  const [schemaError, setSchemaError] = useState<string | null>(null);
  const [tableKeyValue, setTableKeyValue] = useState('');
  const [conditions, setConditions] = useState<Condition[]>([]);
  const [agg, setAgg] = useState<Agg>('max');
  const [valueColumn, setValueColumn] = useState('');
  const [timeColumn, setTimeColumn] = useState('');
  const [countMin, setCountMin] = useState<number | null>(0);
  const [countMax, setCountMax] = useState<number | null>(null);
  const [compareOp, setCompareOp] = useState<CompareOp>('eq');
  const [scalarValue, setScalarValue] = useState('0');
  const [scalarMin, setScalarMin] = useState<number | null>(0);
  const [scalarMax, setScalarMax] = useState<number | null>(null);
  const [age, setAge] = useState<number | null>(10);
  const [ageUnit, setAgeUnit] = useState(60);
  const [expectSql, setExpectSql] = useState('');

  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;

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
    const time = columns.find((column) => /time|date|_at$|created|updated/i.test(column.name))?.name ?? first;
    setTimeColumn(time);
    setConditions([]);
    // columns 身份随 schema 重取而变；用 columnKey 避免同表重复重置
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTable?.schema, selectedTable?.name, columnKey]);

  const sql = useMemo(() => {
    const from = tableRef(kind, selectedTable);
    if (!from) return '';
    const where = whereClause(kind, conditions);

    if (expectKind === 0) {
      return `select 1 from ${from}${where} limit 1`;
    }
    if (expectKind === 1) {
      return `select ${castText(kind, 'count(*)')} from ${from}${where}`;
    }
    if (expectKind === 2) {
      if (!valueColumn) return '';
      const expr = agg === 'first' ? castText(kind, quoteIdent(kind, valueColumn)) : castText(kind, `${agg}(${quoteIdent(kind, valueColumn)})`);
      const tail = agg === 'first' ? ' limit 1' : '';
      return `select ${expr} from ${from}${where}${tail}`;
    }
    if (expectKind === 3) {
      if (!timeColumn) return '';
      return `select ${epochMsMax(kind, timeColumn)} from ${from}${where}`;
    }
    if (!valueColumn) return '';
    return `select distinct ${castText(kind, quoteIdent(kind, valueColumn))} from ${from}${where}`;
  }, [agg, conditions, expectKind, kind, selectedTable, timeColumn, valueColumn]);

  const expectJson = useMemo(() => {
    if (expectKind === 0) return '';
    if (expectKind === 1) {
      const body: Record<string, number> = {};
      if (countMin !== null) body.min = countMin;
      if (countMax !== null) body.max = countMax;
      return JSON.stringify(body);
    }
    if (expectKind === 2) {
      if (compareOp === 'range') {
        const body: Record<string, number> = {};
        if (scalarMin !== null) body.min = scalarMin;
        if (scalarMax !== null) body.max = scalarMax;
        return JSON.stringify(body);
      }
      return JSON.stringify({ op: compareOp, value: scalarValue });
    }
    if (expectKind === 3) {
      const ms = Math.round((age ?? 0) * ageUnit * 1000);
      return JSON.stringify({ maxAgeMs: ms });
    }
    return expectSql.trim() ? JSON.stringify({ expectSql: expectSql.trim() }) : '';
  }, [age, ageUnit, compareOp, countMax, countMin, expectKind, expectSql, scalarMax, scalarMin, scalarValue]);

  useEffect(() => {
    onChangeRef.current({ checkSql: sql, expectJson });
  }, [sql, expectJson]);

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
        message="选表、选字段、加条件，下面自动生成只读 SQL；需要子查询或复杂表达式时切到「手写 SQL」。"
      />
      {schemaError && (
        <Alert
          type="warning"
          showIcon
          message="读取表结构失败，可切回手写 SQL"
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
          <Col span={8}>
            <Typography.Text type="secondary">比较</Typography.Text>
            <Select
              style={{ width: '100%', marginTop: 4 }}
              value={compareOp}
              onChange={setCompareOp}
              options={COMPARE_OPTIONS}
            />
          </Col>
          <Col span={8}>
            {compareOp === 'range' ? (
              <>
                <Typography.Text type="secondary">区间（含端点）</Typography.Text>
                <Space.Compact style={{ width: '100%', marginTop: 4 }}>
                  <InputNumber
                    style={{ width: '50%' }}
                    placeholder="最小"
                    value={scalarMin}
                    onChange={setScalarMin}
                  />
                  <InputNumber
                    style={{ width: '50%' }}
                    placeholder="最大"
                    value={scalarMax}
                    onChange={setScalarMax}
                  />
                </Space.Compact>
              </>
            ) : (
              <>
                <Typography.Text type="secondary">期望值</Typography.Text>
                <Input
                  style={{ marginTop: 4 }}
                  value={scalarValue}
                  onChange={(event) => setScalarValue(event.target.value)}
                  placeholder="按文本比较，填 0 / true / OK"
                />
              </>
            )}
          </Col>
        </Row>
      )}

      {expectKind === 1 && (
        <Row gutter={12}>
          <Col span={12}>
            <Typography.Text type="secondary">行数下限</Typography.Text>
            <InputNumber
              min={0}
              style={{ width: '100%', marginTop: 4 }}
              value={countMin}
              onChange={setCountMin}
              placeholder="不填表示不限"
            />
          </Col>
          <Col span={12}>
            <Typography.Text type="secondary">行数上限</Typography.Text>
            <InputNumber
              min={0}
              style={{ width: '100%', marginTop: 4 }}
              value={countMax}
              onChange={setCountMax}
              placeholder="不填表示不限"
            />
          </Col>
        </Row>
      )}

      {expectKind === 3 && (
        <Row gutter={12}>
          <Col span={10}>
            <Typography.Text type="secondary">最大年龄</Typography.Text>
            <InputNumber
              min={1}
              style={{ width: '100%', marginTop: 4 }}
              value={age}
              onChange={setAge}
            />
          </Col>
          <Col span={6}>
            <Typography.Text type="secondary">单位</Typography.Text>
            <Select style={{ width: '100%', marginTop: 4 }} value={ageUnit} onChange={setAgeUnit} options={AGE_UNITS} />
          </Col>
          <Col span={8}>
            <Typography.Text type="secondary">含义</Typography.Text>
            <Typography.Text style={{ display: 'block', marginTop: 10 }} type="secondary">
              最新一条记录距今不超过这个时长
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

      {expectKind === 4 && (
        <>
          <Divider titlePlacement="start" plain style={{ margin: '4px 0' }}>
            对比 SQL
          </Divider>
          <Typography.Text type="secondary">
            另一侧要返回同样的单列文本；图形配置只负责本侧表与条件。
          </Typography.Text>
          <Input.TextArea
            rows={3}
            className="dcc-sql"
            value={expectSql}
            onChange={(event) => setExpectSql(event.target.value)}
            placeholder="select code from other_table where ..."
          />
        </>
      )}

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
      <Typography.Text type="secondary" className="dcc-mono">
        判据参数：{expectJson || '（无需参数）'}
      </Typography.Text>
    </Space>
  );
}
