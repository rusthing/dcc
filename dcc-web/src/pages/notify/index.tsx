/**
 * # 通知设置
 *
 * 按检查项维护报警接收目标：一条检查项对应消息中心的一条消息，目标配在它自己
 * 那条消息上。页面提供覆盖总览（未配置/配置异常）与单项配置入口；想让多项共用
 * 同一组人，用「复制到其他检查项」批量套用。
 */

import { NotifyTargets } from './NotifyTargets';

export default function NotifyPage() {
  return <NotifyTargets />;
}
