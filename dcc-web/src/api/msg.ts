/**
 * # 消息中心（msg-svr）接口
 *
 * 报警通知的接收人属于消息中心，不落 dcc 库。dcc 只做按检查项的展示与入口，
 * 读写同一份 msg 数据，保证配置只有一份。
 *
 * 配置类接口全部走 `#[router(crud)]` 生成的 `/list` 无参全量（与 msg-web
 * `loadMsgConfigBundle` 同口径）；不要按消息逐条拉取。
 *
 * 开发态 `MSG_API_BASE` 留空，由 vite 把 `/msg/**` 反代到 msg-svr:9002；生产态
 * 网关前缀是 `/msg-rs-svr`，见 `.env.production`。
 */

import { MSG_API_BASE, apiDeleteAt, apiGetListAt, apiPostAt, apiPutAt } from './client';
import type { Id } from './types';

/** 消息（list 返回含停用消息，调用方据 `enabled` 判断是否投得出去） */
export interface MsgMessageRow {
  id: Id;
  eventCode: string;
  name: string;
  enabled: boolean;
  persisted?: boolean;
  simEnabled?: boolean;
}

/** 目标类别 */
export interface MsgTargetCategoryRow {
  id: Id;
  code: string;
  name: string;
  allowBroadcast: boolean;
  /** 类别声明的目标标识键（逗号分隔，从消息 labels 取）；人员类别一般没有 */
  targetKeys?: string | null;
}

/** 渠道（list 返回全部渠道，包含停用；停用渠道要展示为不可用） */
export interface MsgChannelRow {
  id: Id;
  channelType: string;
  name: string;
  enabled: boolean;
}

/** 目标类别绑定的渠道（默认渠道集：每一条都是该类别的默认渠道） */
export interface MsgTargetCategoryChannelRow {
  id: Id;
  targetCategoryId: Id;
  channelId: Id;
}

/** 消息目标 */
export interface MsgMessageTargetRow {
  id: Id;
  messageId: Id;
  targetCategoryId: Id;
  targetId: string;
  /** 生效条件；空串表示无条件。dcc 新建的目标固定为空串，已有条件原样保留 */
  matchLabels: string;
}

/** 消息目标 → 渠道绑定（显式指定；没有行表示跟随类别默认渠道） */
export interface MsgMessageTargetChannelRow {
  id: Id;
  messageTargetId: Id;
  channelId: Id;
}

/** 新增/修改消息目标的请求体 */
export interface MsgMessageTargetInput {
  id?: Id;
  messageId: Id;
  targetCategoryId: Id;
  targetId: string;
  /** 新增时固定空串；修改时带回原值，避免清掉消息中心里配置的生效条件 */
  matchLabels: string;
  /** 显式渠道；空数组表示未指定（投递时回退类别默认渠道），不能省略 */
  channelIds: Id[];
}

export const msgApi = {
  /** 全量消息（含停用消息，供覆盖率识别「消息已停用」） */
  messages: (): Promise<MsgMessageRow[]> =>
    apiGetListAt<MsgMessageRow>(MSG_API_BASE, '/msg/message/list'),
  /** 按事件编码查消息；查不到返回 null。单条场景用；整页读取用 messages() */
  messageByEventCode: async (eventCode: string): Promise<MsgMessageRow | null> => {
    const rows = await apiGetListAt<MsgMessageRow>(MSG_API_BASE, '/msg/message/list', { eventCode });
    return rows.find((row) => row.eventCode === eventCode) ?? null;
  },
  /** 全量消息目标；传 messageId 时只取该消息的目标 */
  targets: (messageId?: Id): Promise<MsgMessageTargetRow[]> =>
    apiGetListAt<MsgMessageTargetRow>(
      MSG_API_BASE,
      '/msg/message-target/list',
      messageId ? { messageId } : undefined,
    ),
  /** 全量显式渠道绑定 */
  bindings: (): Promise<MsgMessageTargetChannelRow[]> =>
    apiGetListAt<MsgMessageTargetChannelRow>(MSG_API_BASE, '/msg/message-target-channel/list'),
  categories: (): Promise<MsgTargetCategoryRow[]> =>
    apiGetListAt<MsgTargetCategoryRow>(MSG_API_BASE, '/msg/target-category/list'),
  /** 全部渠道，含 enabled=false 的停用渠道：界面必须能看见停用绑定而不是回落默认 */
  channels: (): Promise<MsgChannelRow[]> =>
    apiGetListAt<MsgChannelRow>(MSG_API_BASE, '/msg/channel/list'),
  categoryChannels: (): Promise<MsgTargetCategoryChannelRow[]> =>
    apiGetListAt<MsgTargetCategoryChannelRow>(MSG_API_BASE, '/msg/target-category-channel/list'),
  addTarget: (input: MsgMessageTargetInput): Promise<MsgMessageTargetRow> =>
    apiPostAt<MsgMessageTargetRow>(MSG_API_BASE, '/msg/message-target', input),
  modifyTarget: (input: MsgMessageTargetInput & { id: Id }): Promise<MsgMessageTargetRow> =>
    apiPutAt<MsgMessageTargetRow>(MSG_API_BASE, '/msg/message-target', input),
  removeTarget: (id: Id): Promise<MsgMessageTargetRow> =>
    apiDeleteAt<MsgMessageTargetRow>(MSG_API_BASE, `/msg/message-target/${id}`),
};
