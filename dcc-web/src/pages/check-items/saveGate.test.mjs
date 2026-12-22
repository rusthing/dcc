import { test } from 'vitest';
import assert from 'node:assert/strict';

import {
  executionSnapshotOf,
  canSkipTestOnBasicStep,
  testKeyOf,
} from './saveGate.ts';
import { defaultRule } from './rule.ts';

function base(overrides = {}) {
  return {
    datasourceId: 'ds1',
    checkSql: 'select 1',
    expectKind: 2,
    rule: { ...defaultRule(2), scalarValue: '1' },
    sampleLimit: 20,
    timeoutMs: 10000,
    intervalMs: 30000,
    severity: 1,
    ...overrides,
  };
}

test('纯基本信息变更可豁免；新增记录没有已保存快照', () => {
  const saved = executionSnapshotOf(base());
  const current = executionSnapshotOf(base());
  assert.equal(canSkipTestOnBasicStep(saved, current), true);
  assert.equal(canSkipTestOnBasicStep(null, current), false);
});

test('SQL、判据、数据源、样本、超时、周期和级别变化均不能豁免', () => {
  const saved = executionSnapshotOf(base());
  const changes = [
    { checkSql: 'select 2' },
    { rule: { ...defaultRule(2), scalarValue: '2' } },
    { expectKind: 0, rule: {} },
    { datasourceId: 'ds2' },
    { sampleLimit: 50 },
    { timeoutMs: 20000 },
    { intervalMs: 60000 },
    { severity: 3 },
  ];
  for (const change of changes) {
    const current = executionSnapshotOf(base(change));
    assert.equal(
      canSkipTestOnBasicStep(saved, current),
      false,
      `变化 ${Object.keys(change).join(',')} 后必须重新试跑/校验`,
    );
  }
});

test('周期和级别变化会使已试跑快照失效', () => {
  const tested = executionSnapshotOf(base());
  for (const change of [{ intervalMs: 60000 }, { severity: 3 }]) {
    const current = executionSnapshotOf(base(change));
    assert.notEqual(current.testKey, tested.testKey);
    assert.equal(canSkipTestOnBasicStep(tested, current), false);
  }
});

test('试跑指纹只包含检查配置，不受名称/分组/备注影响', () => {
  const a = testKeyOf(base());
  const b = testKeyOf({ ...base(), name: '只改名称', groupId: '9', remark: '备注' });
  assert.equal(a, b);
  assert.notEqual(a, testKeyOf(base({ timeoutMs: 11000 })));
  assert.notEqual(a, testKeyOf(base({ intervalMs: 60000 })));
  assert.notEqual(a, testKeyOf(base({ severity: 3 })));
});
