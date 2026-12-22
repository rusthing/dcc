import { test } from 'vitest';
import assert from 'node:assert/strict';

import createQuery, {
  QUERY_MODEL_VERSION,
  buildSql,
  compareDecimal,
  createDefaultQuery,
  createSnapshot,
  deserializeSnapshot,
  inferSourceOutputColumns,
  parseLegacySql,
  renameTableAliasReferences,
  serializeSnapshot,
  validate,
  validateSourceSql,
} from './queryModel.ts';

const ref = (table, column) => ({ table, column });
const value = (value, valueType) => ({ kind: 'value', value, ...(valueType ? { valueType } : {}) });
const condition = (table, column, op, right) => ({ field: ref(table, column), op, ...(right ? { right } : {}) });
const group = (combinator, children) => ({ combinator, children });

function validQuery(kind = 2, expectKind = 2) {
  const query = createDefaultQuery(expectKind, kind);
  query.mainTable = { schema: '', name: 'PLC_STATUS', alias: 'p' };
  if (query.result.column !== undefined && query.result.kind !== 'count') {
    query.result.column = ref('p', query.result.kind === 'freshness' ? 'UPDATE_TIMESTAMP' : 'VALUE');
  }
  return query;
}

function okSql(query, options) {
  const result = buildSql(query, options);
  assert.equal(result.error, null, result.errors.join('；'));
  assert.ok(result.sql, '应生成 SQL');
  return result;
}

function badSql(query, pattern, options) {
  const result = buildSql(query, options);
  assert.equal(result.sql, '');
  assert.equal(result.valid, false);
  assert.ok(result.error, '应有第一条中文错误');
  if (pattern) {
    if (pattern instanceof RegExp) assert.match(result.errors.join('\n'), pattern);
    else assert.ok(result.errors.join('\n').includes(pattern), `应包含错误：${pattern}`);
  }
  return result;
}

function supported(sql, kind = 2, expectKind) {
  const parsed = parseLegacySql(sql, kind, expectKind);
  assert.equal(parsed.status, 'supported', parsed.status === 'unsupported' ? parsed.reason : '应识别');
  return parsed.query;
}

function unsupported(sql, kind = 2, expectKind) {
  const parsed = parseLegacySql(sql, kind, expectKind);
  assert.equal(parsed.status, 'unsupported');
  assert.ok(parsed.reason.trim().length > 0);
  return parsed.reason;
}

test('默认工厂与五种结果形态的初始 AST 符合版本契约', () => {
  assert.equal(createQuery, createDefaultQuery);
  for (const kind of [0, 1, 2, 3, 4]) {
    const query = createQuery(kind, 0);
    assert.equal(query.version, QUERY_MODEL_VERSION);
    assert.equal(query.expectKind, kind);
    assert.equal(query.result.kind, ['exists', 'count', 'scalar', 'freshness', 'rowset'][kind]);
    assert.deepEqual(query.joins, []);
  }
});

test('TR-2.1：16/16 脱敏 NAME/TITLE 组合完整恢复，原 SQL 不变', () => {
  const pairs = [
    ['LINE1_PUMP01', '一号线/泵组/01'],
    ['LINE1_PUMP02', '一号线/泵组/02'],
    ['LINE1_VALVE03', '一号线/阀门/03'],
    ['LINE2_MOTOR01', '二号线/电机/01'],
    ['LINE2_MOTOR02', '二号线/电机/02'],
    ['LINE2_TEMP04', '二号线/温度/04'],
    ['BOILER_TEMP01', '锅炉/温度/01'],
    ['BOILER_PRESS02', '锅炉/压力/02'],
    ['TANK_LEVEL01', '罐区/液位/01'],
    ['TANK_FLOW02', '罐区/流量/02'],
    ['COMP_AIR01', '空压站/压力/01'],
    ['COMP_AIR02', '空压站/流量/02'],
    ['HVAC_RETURN01', '空调/回风温度/01'],
    ['HVAC_SUPPLY02', '空调/送风温度/02'],
    ['WATER_PH01', '水处理/PH/01'],
    ['WATER_TURB02', '水处理/浊度/02'],
  ];
  assert.equal(pairs.length, 16);
  for (const [name, title] of pairs) {
    const sql = `SELECT CAST(VALUE AS TEXT) AS VALUE FROM PLC_STATUS WHERE (NAME = '${name}' AND TITLE = '${title}')`;
    const original = sql;
    const parsed = parseLegacySql(sql, 2, 2);
    assert.equal(parsed.status, 'supported', `${name}: ${parsed.reason ?? ''}`);
    const query = parsed.query;
    assert.equal(sql, original);
    assert.equal(query.mainTable.name, 'PLC_STATUS');
    assert.equal(query.mainTable.alias, undefined);
    assert.equal(query.result.kind, 'scalar');
    assert.equal(query.result.aggregation, 'first');
    assert.deepEqual(query.result.column, ref('PLC_STATUS', 'VALUE'));
    assert.equal(query.result.outputAlias, 'VALUE');
    assert.equal(query.result.castText, true);
    assert.equal(query.filter.combinator, 'and');
    assert.equal(query.filter.children.length, 2);
    assert.deepEqual(query.filter.children.map((item) => item.field.column), ['NAME', 'TITLE']);
    assert.deepEqual(query.filter.children.map((item) => item.op), ['eq', 'eq']);
    assert.equal(query.filter.children[0].right.value, name);
    assert.equal(query.filter.children[1].right.value, title);
    assert.equal(query.filter.children[0].right.valueType, 'text');
    assert.equal(query.filter.children[1].right.valueType, 'text');

    const regenerated = okSql(query);
    assert.match(regenerated.sql, /`PLC_STATUS`\.`NAME` = '/);
    assert.match(regenerated.sql, /`PLC_STATUS`\.`TITLE` = '/);
    assert.equal(regenerated.warnings.length >= 1, true);
  }
});

test('TR-2.2：嵌套 AND/OR 生成明确括号，超过两层被拦截', () => {
  const query = validQuery();
  query.filter = group('and', [
    condition('p', 'NAME', 'eq', value('泵')),
    group('or', [
      condition('p', 'VALUE', 'gt', value(10, 'number')),
      condition('p', 'VALUE', 'lt', value(0, 'number')),
      group('and', [condition('p', 'ENABLED', 'eq', value(1, 'number'))]),
    ]),
  ]);
  const result = badSql(query, '嵌套超过 2 层');
  assert.ok(result.errors.join('\n').includes('最多支持两层'));

  query.filter.children[1].children.pop();
  const sql = okSql(query).sql;
  assert.match(sql, /where `p`\.`NAME` = '泵' and \(`p`\.`VALUE` > 10 or `p`\.`VALUE` < 0\)/);

  const reparsed = supported(sql, 2, 2);
  assert.equal(reparsed.filter.combinator, 'and');
  assert.equal(reparsed.filter.children[1].combinator, 'or');
  assert.equal(reparsed.filter.children[1].children.length, 2);
});

test('TR-2.2：IN/NOT IN/BETWEEN/LIKE 变体/NULL/字段比较生成正确 SQL', () => {
  const query = validQuery(0);
  query.filter = group('and', [
    condition('p', 'NAME', 'in', value(['A', "O'Reilly", 'C'])),
    condition('p', 'CODE', 'not_in', value(['X', 'Y'])),
    condition('p', 'VALUE', 'between', value([1.5, 9])),
    condition('p', 'TITLE', 'like', value('温度')),
    condition('p', 'NAME', 'not_like', value('停用')),
    condition('p', 'TITLE', 'starts_with', value('一号')),
    condition('p', 'TITLE', 'ends_with', value('温度')),
    condition('p', 'REMARK', 'is_null'),
    condition('p', 'UPDATED_AT', 'not_null'),
    condition('p', 'LIMIT_VALUE', 'gte', { kind: 'field', field: ref('p', 'MIN_VALUE') }),
  ]);
  const sql = okSql(query).sql;
  assert.match(sql, /"p"\."NAME" in \('A', 'O''Reilly', 'C'\)/);
  assert.match(sql, /"p"\."CODE" not in \('X', 'Y'\)/);
  assert.match(sql, /"p"\."VALUE" between 1\.5 and 9/);
  assert.match(sql, /"p"\."TITLE" like '%温度%'/);
  assert.match(sql, /"p"\."NAME" not like '%停用%'/);
  assert.match(sql, /"p"\."TITLE" like '一号%'/);
  assert.match(sql, /"p"\."TITLE" like '%温度'/);
  assert.match(sql, /"p"\."REMARK" is null/);
  assert.match(sql, /"p"\."UPDATED_AT" is not null/);
  assert.match(sql, /"p"\."LIMIT_VALUE" >= "p"\."MIN_VALUE"/);

  const reparsed = supported(sql, 0, 2);
  const ops = reparsed.filter.children.map((item) => item.op);
  assert.deepEqual(ops, ['in', 'not_in', 'between', 'like', 'not_like', 'starts_with', 'ends_with', 'is_null', 'not_null', 'gte']);
  assert.deepEqual(reparsed.filter.children[0].right.value, ['A', "O'Reilly", 'C']);
  assert.deepEqual(reparsed.filter.children[2].right.value, ['1.5', '9']);
  assert.deepEqual(reparsed.filter.children[9].right, { kind: 'field', field: ref('p', 'MIN_VALUE') });
});

test('MySQL 字符串中的反斜杠、NUL、换行和单引号被转义', () => {
  const query = validQuery(1, 0);
  query.result = { kind: 'exists', columns: [], castText: false };
  query.filter = group('and', [condition('p', 'NAME', 'eq', value("a\\b'c\nd"))]);
  const sql = okSql(query).sql;
  assert.match(sql, /'a\\\\b''c\\nd'/);
  const reparsed = supported(sql, 1, 0);
  assert.equal(reparsed.filter.children[0].right.value, "a\\b'c\nd");
});

test('TR-2.2：相对时间由目标数据库时钟计算并包含 now 上界', () => {
  for (const [kind, lower, now] of [
    [0, `now() - interval '15 minutes'`, 'now()'],
    [1, 'date_sub(now(), interval 15 minute)', 'now()'],
    [2, 'date_sub(now(), interval 2 hour)', 'now()'],
    [3, "datetime('now', '-7 days')", "datetime('now')"],
  ]) {
    const query = validQuery(kind);
    const unit = kind === 2 ? 'hour' : kind === 3 ? 'day' : 'minute';
    const amount = kind === 2 ? 2 : kind === 3 ? 7 : 15;
    query.filter = group('and', [
      condition('p', 'UPDATE_TIMESTAMP', 'gte', {
        kind: 'relativeTime',
        relativeTime: { amount, unit, storage: 'timestamp' },
      }),
    ]);
    const sql = okSql(query).sql;
    assert.match(sql, new RegExp(lower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    assert.match(sql, / >= /);
    assert.ok(sql.includes(`and "p"."UPDATE_TIMESTAMP" <= ${now}`) || sql.includes(`and \`p\`.\`UPDATE_TIMESTAMP\` <= ${now}`));
  }

  const query = validQuery(2);
  query.filter = group('and', [
    condition('p', 'UPDATED_MS', 'gte', {
      kind: 'relativeTime',
      relativeTime: { amount: 5, unit: 'minute', storage: 'epochMs' },
    }),
  ]);
  const sql = okSql(query).sql;
  assert.match(sql, /unix_timestamp\(\) \* 1000 as signed\) - 300000/);
  assert.match(sql, /<= cast\(unix_timestamp\(\) \* 1000 as signed\)/);
});

test('TR-2.3：INNER/LEFT JOIN、同名字段和多关联键均带别名', () => {
  const query = validQuery(2);
  query.joins = [
    {
      type: 'inner',
      name: 'PLC_GROUP',
      alias: 'g',
      on: [
        { left: ref('p', 'GROUP_ID'), right: ref('g', 'ID') },
        { left: ref('p', 'PLC_ID'), right: ref('g', 'PLC_ID') },
      ],
    },
    {
      type: 'left',
      name: 'PLC_TITLE',
      alias: 't',
      on: [{ left: ref('g', 'TITLE_ID'), right: ref('t', 'ID') }],
    },
  ];
  query.filter = group('and', [
    condition('p', 'TITLE', 'eq', value('一号')),
    condition('t', 'TITLE', 'eq', value('一号')),
    condition('g', 'ENABLED', 'eq', value(1, 'number')),
  ]);
  const sql = okSql(query).sql;
  assert.match(sql, /from `PLC_STATUS` as `p` inner join `PLC_GROUP` as `g` on `p`\.`GROUP_ID` = `g`\.`ID` and `p`\.`PLC_ID` = `g`\.`PLC_ID`/);
  assert.match(sql, /left join `PLC_TITLE` as `t` on `g`\.`TITLE_ID` = `t`\.`ID`/);
  assert.match(sql, /`p`\.`TITLE` = '一号' and `t`\.`TITLE` = '一号'/);

  query.joins = [];
  badSql(query, /不存在或已移除的表别名「g」/);
  badSql(query, /不存在或已移除的表别名「t」/);
});

test('TR-2.3：schema 映射支持原表名到界面别名并发现悬空字段', () => {
  const query = validQuery(0);
  query.filter = group('and', [condition('p', 'NAME', 'eq', value('A'))]);
  const schema = [
    { name: 'PLC_STATUS', columns: ['NAME', 'TITLE', 'VALUE', 'UPDATE_TIMESTAMP'] },
  ];
  okSql(query, { schema });
  query.filter.children[0].field.column = 'MISSING';
  badSql(query, /不存在于已提供的表结构/, { schema });

  query.filter.children[0].field = ref('p', 'NAME');
  query.mainTable.alias = 'renamed';
  badSql(query, /已移除的表别名「p」/);
});

test('TR-2.5：非法数字、空值、空 IN、坏 BETWEEN、空 JOIN 和悬空引用被拦截', () => {
  const numeric = validQuery();
  numeric.filter = group('and', [condition('p', 'VALUE', 'eq', value('12.3.4', 'number'))]);
  badSql(numeric, /不是合法数字/);

  const empty = validQuery();
  empty.filter = group('and', [condition('p', 'NAME', 'eq', value('   '))]);
  badSql(empty, /不能为空/);

  const emptyIn = validQuery();
  emptyIn.filter = group('and', [condition('p', 'ID', 'in', value([]))]);
  badSql(emptyIn, /IN\/NOT IN 不能为空/);

  const missingBound = validQuery();
  missingBound.filter = group('and', [condition('p', 'VALUE', 'between', value([1]))]);
  badSql(missingBound, /必须且只能包含下限、上限/);

  const reversed = validQuery();
  reversed.filter = group('and', [condition('p', 'VALUE', 'between', value(['10', '9.99']))]);
  badSql(reversed, /下限 10 大于上限 9\.99/);

  const badJoin = validQuery();
  badJoin.joins = [{ type: 'left', name: 'OTHER', alias: 'o', on: [] }];
  badSql(badJoin, /至少需要一个等值关联条件/);

  const dangling = validQuery();
  dangling.result.column = ref('removed', 'VALUE');
  badSql(dangling, /不存在或已移除的表别名「removed」/);

  const emptyGroup = validQuery();
  emptyGroup.filter = group('or', []);
  badSql(emptyGroup, /空条件组/);
});

test('十进制边界比较不经过 Number，可识别大整数与高精度倒序', () => {
  assert.equal(compareDecimal('9007199254740993', '9007199254740992'), 1);
  assert.equal(compareDecimal('0.1000000000000000000000001', '0.1'), 1);
  assert.equal(compareDecimal('-10.01', '-10.1'), 1);
  assert.equal(compareDecimal('-0.000', '0'), 0);
  assert.equal(compareDecimal('2.0', '2.00'), 0);
});

test('count/exists/scalar/freshness/rowset 均保持各自结果契约', () => {
  const exists = validQuery(2, 0);
  const existsSql = okSql(exists).sql;
  assert.match(existsSql, /^select \* from/);
  assert.doesNotMatch(existsSql, /limit 1/);
  exists.result = {
    kind: 'exists',
    columns: [ref('p', 'NAME'), { ...ref('p', 'VALUE'), outputAlias: 'v' }],
    distinct: false,
    castText: false,
  };
  assert.match(okSql(exists).sql, /select `p`\.`NAME`, `p`\.`VALUE` as `v`/);

  const count = validQuery(2, 1);
  assert.match(okSql(count).sql, /select cast\(count\(\*\) as char\) from/);
  count.result.column = ref('p', 'VALUE');
  count.result.distinct = true;
  assert.match(okSql(count).sql, /count\(distinct `p`\.`VALUE`\)/);

  const scalar = validQuery(2, 2);
  scalar.result.aggregation = 'max';
  assert.match(okSql(scalar).sql, /cast\(max\(`p`\.`VALUE`\) as char\)/);
  scalar.result.aggregation = 'first';
  scalar.result.orderBy = [{ field: ref('p', 'UPDATE_TIMESTAMP'), direction: 'desc' }];
  assert.match(okSql(scalar).sql, /order by `p`\.`UPDATE_TIMESTAMP` desc limit 1/);

  const noOrder = validQuery(2, 2);
  const warned = okSql(noOrder);
  assert.match(warned.warnings.join('\n'), /未配置排序/);
  noOrder.result.limit = null;
  badSql(noOrder, /必须明确 LIMIT 1/);

  const freshness = validQuery(2, 3);
  freshness.result = {
    kind: 'freshness',
    column: ref('p', 'UPDATE_TIMESTAMP'),
    storage: 'timestamp',
    output: 'epochMs',
    castText: true,
  };
  assert.match(okSql(freshness).sql, /unix_timestamp\(max\(`p`\.`UPDATE_TIMESTAMP`\)\) \* 1000/);
  freshness.result.output = 'epochSec';
  const sec = okSql(freshness);
  assert.equal(sec.timeFormat, 'epochSec');
  assert.match(sec.sql, /unix_timestamp\(max\(`p`\.`UPDATE_TIMESTAMP`\)\) as signed\) as char/);
  freshness.result = {
    kind: 'freshness',
    column: ref('p', 'UPDATED_MS'),
    storage: 'epochMs',
    output: 'epochMs',
    castText: true,
  };
  assert.match(okSql(freshness).sql, /cast\(max\(`p`\.`UPDATED_MS`\) as char\)/);
  freshness.result.output = 'epochSec';
  badSql(freshness, /不能直接按秒输出/);

  for (const dialect of [0, 1, 2, 3]) {
    for (const output of ['epochMs', 'epochSec']) {
      const timeQuery = validQuery(dialect, 3);
      timeQuery.result = {
        kind: 'freshness',
        column: ref('p', 'UPDATE_TIMESTAMP'),
        storage: 'timestamp',
        output,
        castText: true,
      };
      const generated = okSql(timeQuery).sql;
      const parsed = supported(generated, dialect, 3);
      assert.equal(parsed.result.storage, 'timestamp');
      assert.equal(parsed.result.output, output);
      assert.equal(parsed.result.column.column, 'UPDATE_TIMESTAMP');
      assert.equal(okSql(parsed).sql, generated);
    }
  }

  const epochQuery = validQuery(2, 3);
  epochQuery.result = {
    kind: 'freshness',
    column: ref('p', 'UPDATED_MS'),
    storage: 'epochMs',
    output: 'epochMs',
    castText: true,
  };
  const epochSql = okSql(epochQuery).sql;
  unsupported(epochSql, 2, 3);
  const epochParsed = parseLegacySql(epochSql, 2, 3, 'epochMs');
  assert.equal(parseLegacySql(epochSql, 2, 3, 'epochSec').status, 'supported');
  assert.equal(parseLegacySql(epochSql, 2, 3, 'timestamp').status, 'unsupported');
  assert.equal(epochParsed.status, 'supported');
  assert.equal(epochParsed.query.result.storage, 'epochMs');
  assert.equal(okSql(epochParsed.query).sql, epochSql);

  const rowset = validQuery(2, 4);
  assert.match(okSql(rowset).sql, /^select distinct cast\(`p`\.`VALUE` as char\) from/);
  rowset.result.distinct = false;
  assert.match(okSql(rowset).sql, /^select cast/);
});

test('TR-2.4：旧版 select */count/cast/聚合/order limit/AND 等值均可保守回填', () => {
  const exists = supported('SELECT * FROM PLC_STATUS WHERE ENABLED = 1', 2, 0);
  assert.equal(exists.result.kind, 'exists');
  assert.deepEqual(exists.result.columns, []);
  assert.equal(exists.filter.children[0].right.value, '1');

  const count = supported('SELECT COUNT(*) AS total FROM PLC_STATUS WHERE NAME = \'A\'', 2, 1);
  assert.equal(count.result.kind, 'count');
  assert.equal(count.result.column, null);
  assert.equal(count.result.outputAlias, 'total');

  for (const agg of ['max', 'min', 'sum', 'avg']) {
    const query = supported(`SELECT CAST(${agg.toUpperCase()}(VALUE) AS TEXT) AS VALUE FROM PLC_STATUS`, 0, 2);
    assert.equal(query.result.aggregation, agg);
    assert.equal(query.result.castText, true);
    assert.equal(query.result.limit, null);
    assert.equal(query.result.legacy, true);
    assert.equal(validate(query).valid, true);
  }

  const first = supported(
    "SELECT VALUE FROM PLC_STATUS WHERE NAME = 'A' AND TITLE = 'B' ORDER BY UPDATE_TIMESTAMP DESC LIMIT 1",
    2,
    2,
  );
  assert.equal(first.result.aggregation, 'first');
  assert.equal(first.result.limit, 1);
  assert.equal(first.result.orderBy[0].field.column, 'UPDATE_TIMESTAMP');
  assert.equal(first.result.orderBy[0].direction, 'desc');
  assert.equal(first.filter.children.length, 2);

  const rowset = supported('SELECT DISTINCT `NAME` FROM `PLC_STATUS`', 2, 4);
  assert.equal(rowset.result.kind, 'rowset');
  assert.equal(rowset.result.distinct, true);
  assert.equal(rowset.result.column.column, 'NAME');

  const fieldCompare = supported('SELECT VALUE FROM PLC_STATUS WHERE MIN_VALUE <= MAX_VALUE', 2, 2);
  assert.equal(fieldCompare.filter.children[0].right.kind, 'field');

  const pgCast = supported('SELECT (VALUE)::text AS VALUE FROM PLC_STATUS', 0, 2);
  assert.equal(pgCast.result.castText, true);
  assert.equal(pgCast.result.column.column, 'VALUE');
});

test('TR-2.4：WITH/子查询/复杂函数/DECIMAL CAST/GROUP/未知片段不支持', () => {
  const reasons = [
    unsupported("WITH x AS (SELECT * FROM t) SELECT * FROM x"),
    unsupported('SELECT * FROM (SELECT * FROM PLC_STATUS) x'),
    unsupported('SELECT * FROM PLC_STATUS WHERE ID IN (SELECT ID FROM OTHER)'),
    unsupported("SELECT COALESCE(VALUE, '0') FROM PLC_STATUS"),
    unsupported('SELECT CAST(VALUE AS DECIMAL(10, 2)) AS VALUE FROM PLC_STATUS'),
    unsupported('SELECT VALUE FROM PLC_STATUS GROUP BY VALUE'),
    unsupported('SELECT VALUE FROM PLC_STATUS UNION SELECT VALUE FROM OTHER'),
    unsupported("SELECT VALUE FROM PLC_STATUS WHERE NAME = 'A' OR UNKNOWN_FUNC(VALUE) > 1"),
    unsupported("SELECT VALUE FROM PLC_STATUS WHERE NAME = 'A' ORDER BY COMPLEX_FUNC(TS)"),
    unsupported('SELECT VALUE FROM PLC_STATUS LIMIT 10'),
    unsupported('SELECT * FROM PLC_STATUS; DELETE FROM PLC_STATUS'),
    unsupported('SELECT * FROM PLC_STATUS WHERE'),
  ];
  assert.ok(reasons.every((reason) => reason.includes('请') || reason.length > 0));
});

test('未知片段不会被忽略：表后额外 token、WHERE 残留和不支持的 LIKE 均拒绝', () => {
  unsupported('SELECT VALUE FROM PLC_STATUS EXTRA MORE WHERE NAME = \'A\'');
  unsupported("SELECT VALUE FROM PLC_STATUS WHERE NAME = 'A' AND (TITLE = 'B'");
  unsupported("SELECT VALUE FROM PLC_STATUS WHERE NAME LIKE 'A%B%'");
  unsupported("SELECT VALUE FROM PLC_STATUS WHERE VALUE = OTHER_FUNC(1)");
  unsupported('SELECT VALUE FROM PLC_STATUS WHERE VALUE = 1 OFFSET 2');
  unsupported('SELECT VALUE FROM PLC_STATUS WHERE NAME = "A"', 2, 2);
  unsupported('SELECT * AS X FROM PLC_STATUS', 2, 0);
  unsupported('SELECT VALUE FROM PLC_STATUS WHERE NAME = \'A\' ESCAPE \'\\\\\'');
  unsupported('SELECT VALUE FROM PLC_STATUS WHERE UPDATE_TIMESTAMP >= CURRENT_TIMESTAMP', 2, 2);
  unsupported('SELECT VALUE FROM PLC_STATUS WHERE REMARK = NULL', 2, 2);
  unsupported('SELECT VALUE FROM PLC_STATUS WHERE ENABLED = TRUE', 2, 2);
});

test('TR-2.4：生成 SQL → 解析 → 快照恢复 → 再生成保持语义等价', () => {
  const queries = [];

  const scalar = validQuery(0, 2);
  scalar.result.aggregation = 'first';
  scalar.result.orderBy = [{ field: ref('p', 'UPDATE_TIMESTAMP'), direction: 'desc' }];
  scalar.filter = group('and', [
    condition('p', 'NAME', 'eq', value("O'Reilly")),
    group('or', [
      condition('p', 'VALUE', 'in', value([1, 2], 'number')),
      condition('p', 'VALUE', 'between', value([5, 9], 'number')),
    ]),
  ]);
  queries.push(scalar);

  const count = validQuery(2, 1);
  count.filter = group('and', [condition('p', 'TITLE', 'starts_with', value('一号'))]);
  queries.push(count);

  const rowset = validQuery(3, 4);
  rowset.filter = group('and', [condition('p', 'REMARK', 'not_null')]);
  queries.push(rowset);

  const exists = validQuery(1, 0);
  exists.result = { kind: 'exists', columns: [], distinct: false, castText: false };
  queries.push(exists);

  for (const query of queries) {
    const first = okSql(query).sql;
    const parsed = parseLegacySql(first, query.dialect, query.expectKind);
    assert.equal(parsed.status, 'supported', parsed.status === 'unsupported' ? parsed.reason : '');
    const second = okSql(parsed.query).sql;
    const reparsed = parseLegacySql(second, query.dialect, query.expectKind);
    assert.equal(reparsed.status, 'supported');
    const third = okSql(reparsed.query).sql;
    assert.equal(second, third, '规范化后的再生成应稳定');

    const restored = roundtripSnapshot(parsed.query);
    assert.deepEqual(restored.query, parsed.query);
    assert.equal(okSql(restored.query).sql, second);
  }
});

function roundtripSnapshot(query, extras = {}) {
  const raw = serializeSnapshot(query, extras);
  const result = deserializeSnapshot(raw);
  assert.equal(result.ok, true, result.ok ? '' : result.errors.join('；'));
  return result;
}

test('AC-4：含 JOIN/嵌套/聚合/排序及 rowset 双侧配置的快照完整往返', () => {
  const actual = validQuery(2, 2);
  actual.joins = [
    { type: 'left', name: 'GROUP_TABLE', alias: 'g', on: [{ left: ref('p', 'GROUP_ID'), right: ref('g', 'ID') }] },
  ];
  actual.filter = group('and', [
    condition('p', 'NAME', 'eq', value('A')),
    group('or', [condition('g', 'ENABLED', 'eq', value(1, 'number'))]),
  ]);
  actual.result.aggregation = 'max';
  // 聚合不能带排序；另建 first 排序查询放在 expected 侧，覆盖排序往返。
  const expected = validQuery(2, 4);
  const ui = { expandedGroups: ['root', 'g1'], width: 480 };
  const snapshot = createSnapshot(actual, { expected, expectedSql: null, ui });
  const raw = JSON.stringify(snapshot);
  const restored = deserializeSnapshot(raw);
  assert.equal(restored.ok, true, restored.ok ? '' : restored.error);
  assert.deepEqual(restored.snapshot, snapshot);
  assert.equal(restored.query.joins[0].alias, 'g');
  assert.equal(restored.query.filter.children[1].combinator, 'or');
  assert.equal(restored.query.result.aggregation, 'max');
  assert.deepEqual(restored.snapshot.expected, expected);
  assert.deepEqual(restored.snapshot.ui, ui);

  const first = validQuery(2, 2);
  first.result.orderBy = [{ field: ref('p', 'UPDATE_TIMESTAMP'), direction: 'asc' }];
  const firstRestored = roundtripSnapshot(first);
  assert.deepEqual(firstRestored.query.result.orderBy, first.result.orderBy);
});

test('SQL 数据集：原查询作为派生表保留，支持外层过滤、JOIN 和快照恢复', () => {
  const sourceSql = `with latest as (
    select NAME, VALUE, UPDATED_AT from RAW_STATUS where ENABLED = 1
  ) select NAME as DEVICE_NAME, VALUE, UPDATED_AT from latest`;
  const query = validQuery(0, 0);
  query.keepSourceProjection = true;
  query.result = { kind: 'exists', columns: [], distinct: false, castText: false };
  query.mainTable = {
    source: 'sql', name: 'SQL_DATASET', alias: 't0', sourceSql,
    outputColumns: ['DEVICE_NAME', 'VALUE', 'UPDATED_AT'],
  };
  query.filter = group('and', [condition('t0', 'VALUE', 'gt', value(10, 'number'))]);
  const generated = okSql(query, { kind: 0 }).sql;
  assert.match(generated, /^select "t0"\.\* from \(/);
  assert.ok(generated.includes(sourceSql));
  assert.match(generated, /\) as "t0" where "t0"\."VALUE" > 10$/);

  const restored = roundtripSnapshot(query).query;
  assert.equal(restored.mainTable.sourceSql, sourceSql);
  assert.deepEqual(restored.mainTable.outputColumns, ['DEVICE_NAME', 'VALUE', 'UPDATED_AT']);
  assert.equal(okSql(restored).sql, generated);

  const withJoin = structuredClone(query);
  withJoin.keepSourceProjection = false;
  withJoin.result = {
    kind: 'exists', distinct: true, castText: false,
    columns: [
      { ...ref('t0', 'DEVICE_NAME'), outputAlias: '设备名称' },
      { ...ref('g', 'GROUP_NAME'), outputAlias: '分组名称' },
    ],
  };
  withJoin.joins = [{
    type: 'left', name: 'GROUPS', alias: 'g',
    on: [{ left: ref('t0', 'DEVICE_NAME'), right: ref('g', 'DEVICE_NAME') }],
  }];
  const joinSql = okSql(withJoin, {
    kind: 1,
    schema: { tables: [{ name: 'GROUPS', columns: ['DEVICE_NAME', 'GROUP_NAME'] }] },
  }).sql;
  assert.match(joinSql, /select distinct `t0`\.`DEVICE_NAME` as `设备名称`, `g`\.`GROUP_NAME` as `分组名称`/);
  assert.match(joinSql, /left join `GROUPS` as `g` on `t0`\.`DEVICE_NAME` = `g`\.`DEVICE_NAME`/);

  const oldSnapshot = createDefaultQuery(0, 0);
  const oldResult = deserializeSnapshot(JSON.stringify(oldSnapshot));
  assert.equal(oldResult.ok, true);
  assert.equal(oldResult.query.mainTable.source, undefined);
  assert.equal(oldResult.query.keepSourceProjection, undefined);
});

test('SQL 数据集：拒绝额外语句并保守推断简单输出别名', () => {
  assert.equal(validateSourceSql('select * from T'), null);
  assert.equal(validateSourceSql('select * from T;'), null);
  assert.match(validateSourceSql('select * from T; delete from T'), /只能包含一条查询/);
  assert.match(validateSourceSql("select ';' as X from T; drop table T"), /只能包含一条查询/);
  assert.match(validateSourceSql('update T set A = 1'), /SELECT 或 WITH/);
  assert.match(validateSourceSql('select * from (select 1'), /括号不配对/);

  const columns = inferSourceOutputColumns(
    "select NAME as DEVICE_NAME, VALUE, round(AVG(X), 2) as AVG_VALUE, T.Title from T",
  );
  assert.deepEqual(columns, ['DEVICE_NAME', 'VALUE', 'AVG_VALUE', 'Title']);
  assert.deepEqual(inferSourceOutputColumns('select A ID, B as NAME from T'), ['ID', 'NAME']);
  assert.deepEqual(
    inferSourceOutputColumns('select t0.NAME, VALUE, round(X, 2) from T', 1),
    ['NAME', 'VALUE'],
  );
  assert.deepEqual(
    inferSourceOutputColumns('select NAME as DEVICE_NAME from T', 0),
    ['device_name'],
  );
});

test('SQLite 实跑：SQL 数据集保留内部聚合，外层过滤作用于派生结果', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec('create table RAW_STATUS (NAME text, VALUE numeric, ENABLED integer)');
  const insert = db.prepare('insert into RAW_STATUS values (?, ?, 1)');
  insert.run('A', 5);
  insert.run('A', 15);
  insert.run('B', 20);

  const query = validQuery(0, 3);
  query.expectKind = 0;
  query.keepSourceProjection = true;
  query.result = { kind: 'exists', columns: [], distinct: false, castText: false };
  query.mainTable = {
    source: 'sql', name: 'SQL_DATASET', alias: 't0',
    sourceSql: 'select NAME as DEVICE_NAME, max(VALUE) as MAX_VALUE from RAW_STATUS group by NAME',
    outputColumns: ['DEVICE_NAME', 'MAX_VALUE'],
  };
  query.filter = group('and', [condition('t0', 'MAX_VALUE', 'gt', value(10, 'number'))]);
  const sql = okSql(query, { kind: 3 }).sql;
  const rows = db.prepare(sql).all().map((row) => ({ ...row }));
  assert.deepEqual(rows, [
    { DEVICE_NAME: 'A', MAX_VALUE: 15 },
    { DEVICE_NAME: 'B', MAX_VALUE: 20 },
  ]);
  db.close();
});

test('多字段排序与 exists 输出别名按顺序生成', () => {
  const query = validQuery(1, 2);
  query.result.orderBy = [
    { field: ref('p', 'GROUP_ID'), direction: 'asc' },
    { field: ref('p', 'UPDATED_AT'), direction: 'desc' },
  ];
  query.result.limit = 1;
  const sql = okSql(query).sql;
  assert.match(sql, /order by `p`\.`GROUP_ID` asc, `p`\.`UPDATED_AT` desc limit 1$/);
});

test('SQL 数据集：输出列未声明或重复时阻止错误字段进入执行 SQL', () => {
  const query = validQuery(0, 0);
  query.mainTable = {
    source: 'sql', name: 'SQL_DATASET', alias: 't0', sourceSql: 'select A from T', outputColumns: ['A'],
  };
  query.result = { kind: 'exists', columns: [{ ...ref('t0', 'B') }], castText: false };
  const unknown = buildSql(query);
  assert.equal(unknown.valid, false);
  assert.match(unknown.errors.join('\n'), /不存在于已提供的表结构/);

  query.mainTable.outputColumns = ['A', 'A'];
  const duplicate = validate(query);
  assert.equal(duplicate.valid, false);
  assert.match(duplicate.errors.join('\n'), /输出列「A」重复/);
});

test('表别名可修改、可省略：引用同步迁移，空结果别名不生成 AS', () => {
  const query = validQuery(1, 2);
  query.filter = group('and', [condition('p', 'NAME', 'eq', value('A', 'text'))]);
  query.result.orderBy = [{ field: ref('p', 'VALUE'), direction: 'asc' }];
  query.result.outputAlias = '   ';
  query.joins = [{
    type: 'left', name: 'PLC_GROUP', alias: 'g',
    on: [{ left: ref('p', 'GROUP_ID'), right: ref('g', 'ID') }],
  }];

  const renamed = renameTableAliasReferences(query, 'p', 'device');
  renamed.mainTable.alias = 'device';
  const renamedSql = okSql(renamed, {
    kind: 1,
    schema: { tables: [{ name: 'PLC_GROUP', columns: ['ID'] }] },
  }).sql;
  assert.match(renamedSql, /from `PLC_STATUS` as `device`/);
  assert.match(renamedSql, /`device`\.`NAME` = 'A'/);
  assert.match(renamedSql, /`device`\.`VALUE` asc/);
  assert.match(renamedSql, /`device`\.`GROUP_ID` = `g`\.`ID`/);
  assert.doesNotMatch(renamedSql, /as `\s+`/);

  const noAlias = structuredClone(renamed);
  noAlias.mainTable.alias = '';
  const fallback = renameTableAliasReferences(noAlias, 'device', 'PLC_STATUS');
  const noAliasSql = okSql(fallback, {
    kind: 1,
    schema: { tables: [{ name: 'PLC_GROUP', columns: ['ID'] }] },
  }).sql;
  assert.match(noAliasSql, /from `PLC_STATUS` left join/);
  assert.match(noAliasSql, /`PLC_STATUS`\.`NAME` = 'A'/);
  assert.match(noAliasSql, /`PLC_STATUS`\.`GROUP_ID` = `g`\.`ID`/);

  const joinAliasInput = structuredClone(fallback);
  joinAliasInput.joins[0].alias = '';
  const withoutJoinAlias = renameTableAliasReferences(joinAliasInput, 'g', 'PLC_GROUP');
  const joinAliasSql = okSql(withoutJoinAlias, {
    kind: 1,
    schema: { tables: [{ name: 'PLC_GROUP', columns: ['ID'] }] },
  }).sql;
  assert.match(joinAliasSql, /left join `PLC_GROUP` on/);
  assert.match(joinAliasSql, /`PLC_STATUS`\.`GROUP_ID` = `PLC_GROUP`\.`ID`/);

  const parsed = supported(
    'select VALUE from PLC_STATUS where NAME = \'A\'',
    1,
    2,
  );
  assert.equal(parsed.mainTable.alias, undefined);
  assert.doesNotMatch(okSql(parsed).sql, /from `PLC_STATUS` as/);
});

test('SQL 数据集外层别名不能省略，输出别名纯空白等同于不使用 AS', () => {
  const query = validQuery(1, 0);
  query.mainTable = {
    source: 'sql', name: 'SQL_DATASET', alias: 't0',
    sourceSql: 'select NAME from RAW_STATUS', outputColumns: ['NAME'],
  };
  query.result = {
    kind: 'exists', castText: false,
    columns: [{ ...ref('t0', 'NAME'), outputAlias: '   ' }],
  };
  const sql = okSql(query).sql;
  assert.match(sql, /^select `t0`\.`NAME` from \(/);
  assert.doesNotMatch(sql, / as `\s*`/);

  query.mainTable.alias = '';
  badSql(query, 'SQL 数据集必须设置外层表别名');
});

test('Review I-2：MySQL 注释边界与未知反斜杠转义不得被猜测性回填', () => {
  const noSpaceComment = parseLegacySql(
    "select VALUE from T where ID = 1--2",
    1,
    2,
  );
  assert.equal(noSpaceComment.status, 'unsupported');

  const validComment = parseLegacySql(
    "select VALUE from T where ID = 1-- 这是注释\n",
    1,
    2,
  );
  assert.equal(validComment.status, 'supported');

  for (const escape of ['\\b', '\\q']) {
    const unknownEscape = parseLegacySql(
      `select VALUE from T where NAME = 'a${escape}c'`,
      1,
      2,
    );
    assert.equal(unknownEscape.status, 'unsupported', `转义 ${escape} 应拒绝`);
  }

  const knownEscapes = parseLegacySql(
    "select VALUE from T where NAME = 'a\\nb\\t\\\\c\\'d\"e'",
    1,
    2,
  );
  assert.equal(knownEscapes.status, 'supported');
  const condition = knownEscapes.query.filter.children[0];
  assert.equal(condition.right.kind, 'value');
  assert.equal(condition.right.value, "a\nb\t\\c'd\"e");
  assert.equal(condition.right.valueType, 'text');

  // \0 可以按词法解码，但条件模型拒绝 NUL，不能生成含 NUL 的可应用配置。
  assert.equal(parseLegacySql(
    "select VALUE from T where NAME = 'a\\0b'", 1, 2,
  ).status, 'unsupported');
});

test('快照支持直接 AST 与外层版本两种形式；未知版本/坏结构返回错误', () => {
  const query = validQuery();
  const direct = deserializeSnapshot(JSON.stringify(query));
  assert.equal(direct.ok, true);
  assert.deepEqual(direct.query, query);

  const future = JSON.stringify({ version: 999, query });
  const futureResult = deserializeSnapshot(future);
  assert.equal(futureResult.ok, false);
  assert.match(futureResult.error, /不支持的图形快照版本/);

  assert.equal(deserializeSnapshot('{bad json').ok, false);
  assert.equal(deserializeSnapshot('').ok, false);
  assert.equal(deserializeSnapshot('[]').ok, false);

  const bad = { version: 1, query: { ...query, joins: 'not-array' } };
  const badResult = deserializeSnapshot(bad);
  assert.equal(badResult.ok, false);
  assert.match(badResult.errors.join('\n'), /joins 必须是数组/);

  const badCondition = structuredClone(query);
  badCondition.filter = group('and', [{ field: ref('p', 'A'), op: 'drop_table' }]);
  assert.equal(deserializeSnapshot(badCondition).ok, false);

  assert.throws(() => serializeSnapshot({ ...query, version: 2 }), /不支持序列化版本/);
  assert.equal(buildSql(null).valid, false);
});

test('SQLite 内存库实跑：JOIN/OR/BETWEEN/IN/字段比较/LIKE ESCAPE 结果正确', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  db.exec(`
    create table PLC_STATUS (
      ID integer primary key, NAME text, TITLE text, VALUE numeric,
      GROUP_ID integer, REMARK text
    );
    create table PLC_GROUP (ID integer primary key, MIN_VALUE numeric, ENABLED integer);
    insert into PLC_GROUP values (1, 10, 1), (2, 10, 1);
    insert into PLC_STATUS values
      (1, 'A', '温度一', 20, 1, 'ok'),
      (2, 'A', '其他', 4, 1, null),
      (3, 'B', '温度二', 30, 2, 'ok'),
      (4, 'A', '其他', 3, 1, 'ok'),
      (5, '100%', '普通百分号', 50, 1, 'ok'),
      (6, '100ABC', '不应匹配', 60, 1, 'ok');
  `);

  const query = validQuery(3, 2);
  query.joins = [
    { type: 'inner', name: 'PLC_GROUP', alias: 'g', on: [{ left: ref('p', 'GROUP_ID'), right: ref('g', 'ID') }] },
  ];
  query.result.orderBy = [{ field: ref('p', 'VALUE'), direction: 'desc' }];
  query.filter = group('and', [
    condition('p', 'NAME', 'in', value(['A', 'B'])),
    group('or', [
      condition('p', 'VALUE', 'between', value([1, 5], 'number')),
      condition('p', 'TITLE', 'starts_with', value('温')),
    ]),
    condition('p', 'VALUE', 'gte', { kind: 'field', field: ref('g', 'MIN_VALUE') }),
    condition('p', 'REMARK', 'not_null'),
  ]);
  const sql = okSql(query).sql;
  const row = db.prepare(sql).get();
  const actual = Number(row[Object.keys(row)[0]]);
  assert.equal(actual, 30, `实际 SQL：${sql}`);

  const countQuery = validQuery(3, 1);
  countQuery.filter = group('and', [condition('p', 'NAME', 'like', value('100%'))]);
  const countSql = okSql(countQuery).sql;
  const countRow = db.prepare(countSql).get();
  assert.equal(Number(countRow[Object.keys(countRow)[0]]), 1, `实际 SQL：${countSql}`);
  db.close();
});

test('validate 对非对象/未知方言和结果形态给出中文错误而不抛异常', () => {
  const result = validate(null);
  assert.equal(result.valid, false);
  assert.ok(result.errors[0].includes('为空'));
  const query = validQuery();
  query.dialect = 9;
  query.expectKind = 8;
  query.result.kind = 'mystery';
  const invalid = validate(query);
  assert.equal(invalid.valid, false);
  assert.match(invalid.errors.join('\n'), /方言/);
  assert.match(invalid.errors.join('\n'), /expectKind/);
});
