/** # 通知设置
 *
 * 报警接收目标按检查项配置：一条检查项一条消息，目标配在它自己那条消息上。
 * 想让多项共用同一组人，用页面里的「复制到其它检查项」一次套用。
 */

import { Card, Typography } from '@/components/ui/compat';
import { NotifyTargets } from './NotifyTargets';

export default function NotifyPage() {
  return (
    <Card title="报警通知目标" extra={<Typography.Text type="secondary">按检查项</Typography.Text>}>
      <NotifyTargets />
    </Card>
  );
}
