import { describe, expect, it } from 'vitest';
import type {
  MsgChannelRow,
  MsgMessageRow,
  MsgMessageTargetChannelRow,
  MsgMessageTargetRow,
  MsgTargetCategoryChannelRow,
  MsgTargetCategoryRow,
} from '../../api/msg';
import type { DccCheckItemVo } from '../../api/types';
import {
  buildNotifySnapshot,
  coverageOf,
  describeMatchLabels,
  describeTarget,
  effectiveChannelsOf,
  modeOfTarget,
  planCopy,
  recipientKinds,
  statusOfItem,
  summaryOfItem,
  targetKeyOf,
  validateTargetDraft,
  type NotifySnapshot,
} from './notify-model';

const channels: MsgChannelRow[] = [
  { id: '4', channelType: 'sms', name: '短信渠道', enabled: true },
  { id: '5', channelType: 'email', name: '邮件渠道', enabled: true },
  { id: '6', channelType: 'sse', name: 'Web 客户端渠道', enabled: true },
  { id: '7', channelType: 'locator', name: '定位卡渠道', enabled: true },
  { id: '8', channelType: 'wecom', name: '企业微信', enabled: false },
];

const categories: MsgTargetCategoryRow[] = [
  { id: '1', code: 'user', name: '用户', allowBroadcast: true, targetKeys: null },
  { id: '2', code: 'role', name: '角色', allowBroadcast: true, targetKeys: null },
  { id: '3', code: 'org', name: '组织', allowBroadcast: true, targetKeys: null },
  { id: '4', code: 'screen', name: '大屏', allowBroadcast: true, targetKeys: null },
  { id: '5', code: 'locator-card-no', name: '定位卡', allowBroadcast: false, targetKeys: 'locatorCodes,locatorCode' },
];

const categoryChannels: MsgTargetCategoryChannelRow[] = [
  { id: 'c1', targetCategoryId: '1', channelId: '4' },
  { id: 'c2', targetCategoryId: '1', channelId: '5' },
  { id: 'c3', targetCategoryId: '1', channelId: '6' },
  { id: 'c4', targetCategoryId: '2', channelId: '4' },
  { id: 'c5', targetCategoryId: '2', channelId: '5' },
  { id: 'c6', targetCategoryId: '4', channelId: '4' },
  { id: 'c7', targetCategoryId: '5', channelId: '7' },
];

function item(overrides: Partial<DccCheckItemVo>): DccCheckItemVo {
  return {
    id: '1',
    code: 'core_freshness',
    eventCode: 'dcc.check.1',
    name: '核心表断流',
    groupId: null,
    datasourceId: '1',
    checkSql: 'select 1',
    expectKind: 0,
    expectJson: null,
    sampleLimit: 20,
    severity: 2,
    intervalMs: '60000',
    timeoutMs: '3000',
    enabled: true,
    createrId: '0',
    createMs: '0',
    updaterId: '0',
    updateMs: '0',
    ...overrides,
  };
}

function snapshotOf(input: {
  messages?: MsgMessageRow[];
  targets?: MsgMessageTargetRow[];
  bindings?: MsgMessageTargetChannelRow[];
}): NotifySnapshot {
  return buildNotifySnapshot({
    messages: input.messages ?? [{ id: 'm1', eventCode: 'dcc.check.1', name: '核心表断流', enabled: true }],
    targets: input.targets ?? [],
    bindings: input.bindings ?? [],
    categories,
    categoryChannels,
    channels,
  });
}

describe('通知覆盖模型 · 渠道解析', () => {
  it('显式绑定全部停用时不回退类别默认，且判为致命异常', () => {
    const snapshot = snapshotOf({
      messages: [{ id: 'm1', eventCode: 'dcc.check.1', name: '核心表断流', enabled: true }],
      targets: [{ id: 't1', messageId: 'm1', targetCategoryId: '2', targetId: '12', matchLabels: '' }],
      bindings: [{ id: 'b1', messageTargetId: 't1', channelId: '8' }],
    });
    const eff = effectiveChannelsOf(snapshot.targetsByMessageId.get('m1')![0], snapshot);
    expect(eff.inherited).toBe(false);
    expect(eff.configuredIds).toEqual(['8']);
    expect(eff.fatal).toBe(true);
    expect(eff.disabledChannels.map((c) => c.name)).toEqual(['企业微信']);
    expect(eff.issues).toContain('渠道「企业微信」已停用');
    expect(eff.issues).toContain('没有可用渠道，不会投递');
    // 不能因为显式绑定不可用就展示成角色默认的短信/邮件
    expect(eff.enabledChannels).toHaveLength(0);
  });

  it('未绑定显式渠道时跟随类别默认渠道（全量绑定）', () => {
    const snapshot = snapshotOf({
      targets: [{ id: 't1', messageId: 'm1', targetCategoryId: '2', targetId: '12', matchLabels: '' }],
    });
    const eff = effectiveChannelsOf(snapshot.targetsByMessageId.get('m1')![0], snapshot);
    expect(eff.inherited).toBe(true);
    expect(eff.configuredIds).toEqual(['4', '5']);
    expect(eff.enabledChannels.map((c) => c.name)).toEqual(['短信渠道', '邮件渠道']);
    expect(eff.fatal).toBe(false);
    expect(eff.issues).toEqual([]);
  });

  it('user 目标自动追加启用中的 sse，不算致命；role/org 不追加', () => {
    const snapshot = snapshotOf({
      targets: [
        { id: 't1', messageId: 'm1', targetCategoryId: '1', targetId: '2', matchLabels: '' },
        { id: 't2', messageId: 'm1', targetCategoryId: '2', targetId: '12', matchLabels: '' },
      ],
      bindings: [{ id: 'b1', messageTargetId: 't1', channelId: '8' }],
    });
    const [userTarget, roleTarget] = snapshot.targetsByMessageId.get('m1')!;
    const userEff = effectiveChannelsOf(userTarget, snapshot);
    expect(userEff.fatal).toBe(false);
    expect(userEff.disabledChannels.map((c) => c.name)).toEqual(['企业微信']);
    expect(userEff.implicitSse?.id).toBe('6');
    expect(userEff.enabledChannels.map((c) => c.id)).toContain('6');
    // 配置的渠道（企业微信）停用了，仍属于需要提示的异常
    expect(userEff.issues).toContain('渠道「企业微信」已停用');

    const roleEff = effectiveChannelsOf(roleTarget, snapshot);
    expect(roleEff.implicitSse).toBeNull();
    expect(roleEff.enabledChannels.map((c) => c.name)).toEqual(['短信渠道', '邮件渠道']);
  });

  it('类别默认渠道被停用时标记异常', () => {
    const snapshot = buildNotifySnapshot({
      messages: [{ id: 'm1', eventCode: 'dcc.check.1', name: '核心表断流', enabled: true }],
      targets: [{ id: 't1', messageId: 'm1', targetCategoryId: '4', targetId: '', matchLabels: '' }],
      bindings: [],
      categories,
      categoryChannels: [{ id: 'c1', targetCategoryId: '4', channelId: '8' }],
      channels,
    });
    const eff = effectiveChannelsOf(snapshot.targetsByMessageId.get('m1')![0], snapshot);
    expect(eff.fatal).toBe(true);
    expect(eff.issues).toContain('渠道「企业微信」已停用');
  });
});

describe('通知覆盖模型 · 目标模式与状态', () => {
  it('非空 targetId 优先于 targetKeys；空 targetId 在带 targetKeys 类别上为按标签', () => {
    const category = categories.find((c) => c.code === 'locator-card-no')!;
    expect(modeOfTarget({ id: 't', messageId: 'm', targetCategoryId: '5', targetId: 'C009', matchLabels: '' }, category)).toBe('pick');
    expect(modeOfTarget({ id: 't', messageId: 'm', targetCategoryId: '5', targetId: '', matchLabels: '' }, category)).toBe('label');
  });

  it('消息未登记 / 已停用 / 无目标 / 正常 + 停用项统计', () => {
    const missingSnapshot = snapshotOf({ messages: [] });
    const missing = statusOfItem(item({ id: 'a', eventCode: 'dcc.check.a' }), missingSnapshot);
    expect(missing.status).toBe('issue');
    expect(missing.messageState).toBe('missing');

    const disabledMessageSnapshot = snapshotOf({
      messages: [{ id: 'm1', eventCode: 'dcc.check.1', name: '核心表断流', enabled: false }],
    });
    const disabledMessage = statusOfItem(item({ id: 'b' }), disabledMessageSnapshot);
    expect(disabledMessage.status).toBe('issue');
    expect(disabledMessage.messageState).toBe('disabled');

    const uncoveredSnapshot = snapshotOf({});
    expect(statusOfItem(item({ id: 'c' }), uncoveredSnapshot).status).toBe('uncovered');

    const coveredSnapshot = snapshotOf({
      targets: [{ id: 't1', messageId: 'm1', targetCategoryId: '2', targetId: '12', matchLabels: '' }],
    });
    const covered = statusOfItem(item({ id: 'd' }), coveredSnapshot);
    expect(covered.status).toBe('covered');

    const stats = coverageOf(
      [
        item({ id: 'a', eventCode: 'dcc.check.a' }),
        item({ id: 'b', eventCode: 'dcc.check.3' }),
        item({ id: 'c', eventCode: 'dcc.check.2' }),
        item({ id: 'd', eventCode: 'dcc.check.1' }),
        item({ id: 'e', eventCode: 'dcc.check.1', enabled: false }),
      ],
      buildNotifySnapshot({
        messages: [
          { id: 'm1', eventCode: 'dcc.check.1', name: '核心表断流', enabled: true },
          { id: 'm2', eventCode: 'dcc.check.2', name: '订单异常', enabled: true },
          { id: 'm3', eventCode: 'dcc.check.3', name: '计费缺失', enabled: false },
        ],
        targets: [{ id: 't1', messageId: 'm1', targetCategoryId: '2', targetId: '12', matchLabels: '' }],
        bindings: [],
        categories,
        categoryChannels,
        channels,
      }),
    );
    expect(stats).toMatchObject({ total: 5, enabled: 4, disabled: 1, covered: 1, uncovered: 1, issue: 2 });
  });

  it('摘要包含实际可用渠道（user 含固有 sse）', () => {
    const snapshot = snapshotOf({
      targets: [{ id: 't1', messageId: 'm1', targetCategoryId: '1', targetId: '2', matchLabels: '' }],
      bindings: [{ id: 'b1', messageTargetId: 't1', channelId: '4' }],
    });
    const summary = summaryOfItem(item({}), snapshot);
    expect(summary.tone).toBe('default');
    expect(summary.text).toContain('短信渠道');
    expect(summary.text).toContain('Web 客户端渠道');
  });
});

describe('通知覆盖模型 · 对象类型与校验', () => {
  const snapshot = snapshotOf({});

  it('对象类型：人员必须指定对象，大屏全选，定位卡拆标签/卡号', () => {
    const kinds = recipientKinds(categories);
    expect(kinds.find((k) => k.key === '2:pick')?.subject).toBe('role');
    expect(kinds.find((k) => k.key === '4:all')?.mode).toBe('all');
    expect(kinds.some((k) => k.key === '5:label')).toBe(true);
    expect(kinds.some((k) => k.key === '5:pick')).toBe(true);
    // 人员类别不提供「全部」类型
    expect(kinds.some((k) => k.key === '1:all')).toBe(false);
  });

  it('人员类别空目标被拦截；定位卡按标签允许空 targetId', () => {
    const kinds = recipientKinds(categories);
    const userError = validateTargetDraft(
      { kindKey: '1:pick', targetId: '', channelMode: 'inherit', channelIds: [], matchLabels: '' },
      { kinds, existingTargets: [], snapshot },
    );
    expect(userError).toBe('请选择要通知的用户');

    const labelError = validateTargetDraft(
      { kindKey: '5:label', targetId: '', channelMode: 'inherit', channelIds: [], matchLabels: '' },
      { kinds, existingTargets: [], snapshot },
    );
    expect(labelError).toBeNull();

    const cardError = validateTargetDraft(
      { kindKey: '5:pick', targetId: 'C009', channelMode: 'inherit', channelIds: [], matchLabels: '' },
      { kinds, existingTargets: [], snapshot },
    );
    expect(cardError).toBeNull();
  });

  it('重复校验考虑 matchLabels：无条件重复拦截，带条件可并存', () => {
    const kinds = recipientKinds(categories);
    const existingTargets: MsgMessageTargetRow[] = [
      { id: 't1', messageId: 'm1', targetCategoryId: '2', targetId: '12', matchLabels: '' },
      { id: 't2', messageId: 'm1', targetCategoryId: '2', targetId: '18', matchLabels: '{"alertLevelId":"4"}' },
    ];
    const dupError = validateTargetDraft(
      { kindKey: '2:pick', targetId: '12', channelMode: 'inherit', channelIds: [], matchLabels: '' },
      { kinds, existingTargets, snapshot },
    );
    expect(dupError).toContain('已经配置了这个接收人');

    const conditionalHint = validateTargetDraft(
      { kindKey: '2:pick', targetId: '18', channelMode: 'inherit', channelIds: [], matchLabels: '' },
      { kinds, existingTargets, snapshot },
    );
    // 18 只存在带 alertLevelId=4 的条件行，无条件目标与之不是同一条，允许并存
    expect(conditionalHint).toBeNull();

    // 编辑原条件目标自身不算重复
    const self = validateTargetDraft(
      { kindKey: '2:pick', targetId: '18', channelMode: 'inherit', channelIds: [], matchLabels: '{"alertLevelId":"4"}' },
      { kinds, existingTargets, editingTargetId: 't2', snapshot },
    );
    expect(self).toBeNull();
  });

  it('指定渠道至少一个；无默认渠道禁止跟随', () => {
    const kinds = recipientKinds(categories);
    const explicitError = validateTargetDraft(
      { kindKey: '2:pick', targetId: '12', channelMode: 'explicit', channelIds: [], matchLabels: '' },
      { kinds, existingTargets: [], snapshot },
    );
    expect(explicitError).toBe('「指定渠道」至少选择 1 个渠道。');

    const snapshotNoDefault = buildNotifySnapshot({
      messages: [], targets: [], bindings: [], categories, categoryChannels: [], channels,
    });
    const inheritError = validateTargetDraft(
      { kindKey: '2:pick', targetId: '12', channelMode: 'inherit', channelIds: [], matchLabels: '' },
      { kinds, existingTargets: [], snapshot: snapshotNoDefault },
    );
    expect(inheritError).toBe('该类别没有默认渠道，请改为「指定渠道」。');
  });

  it('describeTarget：有目录时显示名称，无目录时回退 ID', () => {
    const target: MsgMessageTargetRow = { id: 't1', messageId: 'm1', targetCategoryId: '1', targetId: '2', matchLabels: '' };
    const category = categories[0];
    expect(describeTarget(target, category, null)).toMatchObject({ primary: '用户 #2', secondary: 'ID 2' });
    const index = {
      user: new Map([['2', { id: '2', kind: 'user' as const, label: '张伟', name: 'zhangwei', enabled: true }]]),
      role: new Map(),
      org: new Map(),
    };
    expect(describeTarget(target, category, index)).toMatchObject({ primary: '张伟', secondary: 'ID 2' });
  });
});

describe('通知覆盖模型 · 条件与批量套用', () => {
  it('match_labels 可读化；非法 JSON 原样返回', () => {
    expect(describeMatchLabels('{"alertLevelId":"4","regionId":"9"}')).toBe('alertLevelId=4，regionId=9');
    expect(describeMatchLabels('')).toBe('');
    expect(describeMatchLabels('not-json')).toBe('not-json');
  });

  it('批量套用按四元组判重，带条件目标视为新目标；补齐渠道只对显式绑定生效', () => {
    const source: MsgMessageTargetRow[] = [
      { id: 's1', messageId: 'm1', targetCategoryId: '2', targetId: '12', matchLabels: '' },
      { id: 's2', messageId: 'm1', targetCategoryId: '2', targetId: '18', matchLabels: '{"alertLevelId":"4"}' },
    ];
    const dest: MsgMessageTargetRow[] = [
      { id: 'd1', messageId: 'm2', targetCategoryId: '2', targetId: '12', matchLabels: '' },
      { id: 'd2', messageId: 'm2', targetCategoryId: '2', targetId: '18', matchLabels: '' },
      { id: 'd3', messageId: 'm2', targetCategoryId: '2', targetId: '25', matchLabels: '' },
    ];
    const bindings = new Map<string, string[]>([
      ['s1', ['4', '5']],
      ['d1', ['4']],
      ['s2', ['4']],
      ['d2', ['4']],
    ]);
    const plan = planCopy(source, dest, bindings, false);
    // s1 命中 d1；s2 因 matchLabels 不同不命中 d2，作为新目标新增
    expect(plan.added).toBe(1);
    expect(plan.existing).toBe(1);
    expect(plan.mergeChannels).toBe(0);
    expect(plan.operations).toEqual([{ kind: 'add', source: source[1] }]);

    const mergePlan = planCopy([source[0]], [dest[0]], bindings, true);
    expect(mergePlan.added).toBe(0);
    expect(mergePlan.existing).toBe(1);
    expect(mergePlan.mergeChannels).toBe(1);
    expect(mergePlan.operations).toEqual([{ kind: 'merge', sourceTargetId: 's1', targetId: 'd1', channelIds: ['4', '5'] }]);

    // 目标继承默认渠道（无绑定）时不被补齐成显式，避免冻结默认跟随
    const inheritedPlan = planCopy([source[0]], [dest[2]], new Map([['s1', ['4']]]), true);
    expect(inheritedPlan.added).toBe(1);
    expect(inheritedPlan.mergeChannels).toBe(0);
  });

  it('targetKeyOf 区分条件', () => {
    expect(targetKeyOf('1', '2', '')).not.toBe(targetKeyOf('1', '2', '{"alertLevelId":"4"}'));
  });
});
