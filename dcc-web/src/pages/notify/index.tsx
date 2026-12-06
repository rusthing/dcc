/** # 通知设置
 *
 * 报警接收目标是全局配置：所有检查项的异常报警与执行失败共用一条消息，级别
 * 只决定队列。放到独立页面，避免让人误以为某条检查项有自己的接收人。
 */

import { Card, Typography } from 'antd';
import { NotifyTargets } from './NotifyTargets';

export default function NotifyPage() {
  return (
    <Card title="报警通知目标" extra={<Typography.Text type="secondary">全局生效</Typography.Text>}>
      <NotifyTargets />
    </Card>
  );
}
