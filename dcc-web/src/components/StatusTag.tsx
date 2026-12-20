/**
 * # 状态标签（dcc 侧）
 *
 * 标签渲染统一走 kit 的 `ui/status-tag`，这里只把检查状态的字典接上去。
 */
import { StatusTag as KitStatusTag, type StatusItem } from '@/components/ui/status-tag';
import type { CheckStatus } from '../api/types';
import { STATUS_COLOR, STATUS_LABEL } from '../dic';

const CHECK_STATUS_ITEMS: StatusItem<CheckStatus>[] = (
  Object.keys(STATUS_LABEL) as unknown as CheckStatus[]
).map((value) => ({
  value: Number(value) as CheckStatus,
  label: STATUS_LABEL[value],
  color: STATUS_COLOR[value],
}));

/** 检查状态标签：正常 / 不符合预期 / 执行失败 */
export function StatusTag({ status }: { status: CheckStatus }) {
  return <KitStatusTag items={CHECK_STATUS_ITEMS} value={status} />;
}
