import { test } from 'vitest';
import assert from 'node:assert/strict';

function contains(actual, expected) {
  assert.ok(String(actual ?? '').includes(expected), `应包含「${expected}」，实际：${actual}`);
}

import {
  buildExpectJson,
  defaultRule,
  describeRule,
  parseExpectJson,
  validateRule,
} from './rule.ts';

function roundTrip(kind, rule) {
  const json = buildExpectJson(kind, rule);
  const parsed = parseExpectJson(kind, json);
  assert.equal(parsed.error, undefined, parsed.error);
  assert.equal(validateRule(kind, parsed.rule), null);
  return { json, rule: parsed.rule, text: describeRule(kind, parsed.rule) };
}

test('五类判据默认值与合法参数均可序列化、回填和描述', () => {
  contains(describeRule(0, {}), '0 行时正常');
  assert.equal(validateRule(0, {}), null);

  const count = roundTrip(1, { countMin: 0, countMax: 100 });
  assert.deepEqual(JSON.parse(count.json), { min: 0, max: 100 });
  contains(count.text, '0～100');

  const scalar = roundTrip(2, {
    scalarOp: 'gte', scalarValueType: 'number', scalarValue: '0.05',
  });
  assert.deepEqual(JSON.parse(scalar.json), { op: 'gte', valueType: 'number', value: '0.05' });
  contains(scalar.text, '大于等于 0.05');

  const between = roundTrip(2, {
    scalarOp: 'between', scalarMin: '-1.25', scalarMax: '999999999999999999999',
  });
  assert.equal(JSON.parse(between.json).min, '-1.25');
  contains(between.text, '-1.25～999999999999999999999');

  const freshness = roundTrip(3, { maxAge: 5, maxAgeUnit: 60000, timeFormat: 'epochSec' });
  assert.deepEqual(JSON.parse(freshness.json), { maxAgeMs: 300000, timeFormat: 'epochSec' });
  contains(freshness.text, '5 分钟');
  contains(freshness.text, '查不到记录或时间为空');

  const rowset = roundTrip(4, { expectSql: "select code from expected" });
  assert.equal(JSON.parse(rowset.json).expectSql, 'select code from expected');
  contains(rowset.text, '缺失或多余');
});

test('非法计数、单值、区间、新鲜度和集合 SQL 均在保存前拦截', () => {
  contains(validateRule(1, { countMin: null, countMax: null }), '至少填一个边界');
  contains(validateRule(1, { countMin: 9, countMax: 2 }), '大于上限');
  contains(validateRule(1, { countMin: 1.5 }), '整数');

  contains(validateRule(2, { scalarOp: 'eq', scalarValue: ' ' }), '必须填期望值');
  contains(validateRule(2, { scalarOp: 'gt', scalarValueType: 'text', scalarValue: '1' }), '只能按数字');
  contains(validateRule(2, { scalarOp: 'eq', scalarValueType: 'number', scalarValue: '1e3' }), '合法数字');
  contains(validateRule(2, {
    scalarOp: 'between', scalarMin: '10', scalarMax: '2',
  }), '大于上限');
  contains(validateRule(2, {
    scalarOp: 'between', scalarMin: '9007199254740993', scalarMax: '9007199254740992',
  }), '大于上限');
  contains(validateRule(2, {
    scalarOp: 'between',
    scalarMin: '0.1000000000000000000000001',
    scalarMax: '0.1',
  }), '大于上限');
  assert.equal(validateRule(2, {
    scalarOp: 'between',
    scalarMin: '0.1000000000000000000000001',
    scalarMax: '0.1000000000000000000000002',
  }), null);
  assert.equal(validateRule(2, {
    scalarOp: 'between', scalarMin: '9007199254740992', scalarMax: '9007199254740993',
  }), null);

  contains(validateRule(3, { maxAge: 0, timeFormat: 'epochMs' }), '大于 0');
  contains(validateRule(3, { maxAge: 10, timeFormat: undefined }), '时间单位');
  contains(validateRule(4, { expectSql: '  ' }), '对比 SQL');
});

test('历史 camelCase / snake_case 与旧区间写法可回填，坏 JSON 不崩溃', () => {
  const freshness = parseExpectJson(3, '{"max_age_ms":300000,"time_format":"epoch_sec"}');
  assert.equal(freshness.error, undefined);
  assert.equal(freshness.rule.maxAge, 5);
  assert.equal(freshness.rule.maxAgeUnit, 60000);
  assert.equal(freshness.rule.timeFormat, 'epochSec');

  const legacyRange = parseExpectJson(2, '{"min":10,"max":20}');
  assert.equal(legacyRange.error, undefined);
  assert.equal(legacyRange.rule.scalarOp, 'between');
  assert.equal(legacyRange.rule.scalarMin, '10');
  assert.equal(legacyRange.rule.scalarMax, '20');

  const rowset = parseExpectJson(4, '{"expect_sql":"select 1"}');
  assert.equal(rowset.rule.expectSql, 'select 1');

  const broken = parseExpectJson(2, '{not-json');
  contains(broken.error, '不是合法 JSON');
  assert.equal(broken.rule.scalarOp, defaultRule(2).scalarOp);
});
