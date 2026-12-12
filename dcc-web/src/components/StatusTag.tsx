import { Tag } from '@/components/ui/compat';
import type { CheckStatus } from '../api/types';
import { STATUS_COLOR, STATUS_LABEL } from '../dic';

/** 检查状态标签：正常 / 不符合预期 / 执行失败 */
export function StatusTag({ status }: { status: CheckStatus }) {
  return <Tag color={STATUS_COLOR[status]}>{STATUS_LABEL[status]}</Tag>;
}
