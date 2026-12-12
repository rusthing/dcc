import type { ExpectKind } from '../../api/types';
import { buildExpectJson, type RuleFormValues } from './rule.ts';

export interface TestKeyInput {
  datasourceId?: string | null;
  checkSql?: string | null;
  expectKind?: number | null;
  rule?: RuleFormValues;
  sampleLimit?: number | null;
  timeoutMs?: number | null;
  intervalMs?: number | string | null;
  severity?: number | null;
}

/** 当前检查项配置指纹；执行、调度或报警配置变化后均需重新确认。 */
export function testKeyOf(values: TestKeyInput): string {
  const kind = (values.expectKind ?? 0) as ExpectKind;
  return JSON.stringify({
    datasourceId: values.datasourceId ?? '',
    checkSql: (values.checkSql ?? '').trim(),
    expectKind: kind,
    expectJson: buildExpectJson(kind, values.rule ?? {}),
    sampleLimit: values.sampleLimit ?? 20,
    timeoutMs: Number(values.timeoutMs ?? 10000),
    intervalMs: String(values.intervalMs ?? ''),
    severity: Number(values.severity ?? -1),
  });
}

export interface ExecutionSnapshot {
  testKey: string;
  intervalMs: string;
  severity: number;
}

export type ExecutionFormValues = TestKeyInput;

/** 完整执行快照；testKey 已包含周期和级别，另保留字段便于审计与兼容调用。 */
export function executionSnapshotOf(values: ExecutionFormValues): ExecutionSnapshot {
  return {
    testKey: testKeyOf(values),
    intervalMs: String(values.intervalMs ?? ''),
    severity: Number(values.severity ?? -1),
  };
}

export function sameExecutionSnapshot(
  left: ExecutionSnapshot | null | undefined,
  right: ExecutionSnapshot | null | undefined,
): boolean {
  return !!left && !!right &&
    left.testKey === right.testKey &&
    left.intervalMs === right.intervalMs &&
    left.severity === right.severity;
}

/**
 * 只有已保存记录且执行配置相对打开时完全未变，才允许在基本信息页沿用
 * “只改名称/分组/备注、不重新试跑”的旧便利。新增、无有效快照或任何执行
 * 配置变化都必须走当前配置的试跑门禁。
 */
export function canSkipTestOnBasicStep(
  saved: ExecutionSnapshot | null | undefined,
  current: ExecutionSnapshot,
): boolean {
  return sameExecutionSnapshot(saved, current);
}
