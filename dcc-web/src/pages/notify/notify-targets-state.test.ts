import { describe, expect, it } from "vitest";
import source from "./NotifyTargets.tsx?raw";
import drawer from "./NotifyTargetDrawer.tsx?raw";
import copyDrawer from "./NotifyCopyDrawer.tsx?raw";
import msgApiSource from "../../api/msg.ts?raw";

/**
 * 页面源码级护栏：防止后续维护退回到「逐项拉取 / 渠道只取启用 / 术语直出 / 静默默认覆盖」
 * 这些已被源码核实的坑。数值口径与状态机由 `notify-model.test.ts` 覆盖。
 */
describe("dcc 通知设置页面护栏", () => {
  it("主页面一次拉全量并按覆盖状态筛选，保留失败重试与深链", () => {
    expect(source).toContain("Promise.allSettled([");
    expect(source).toContain("buildNotifySnapshot");
    expect(source).toContain("coverageOf");
    expect(source).toContain("statusOfItem");
    expect(source).toContain("useSearchParams");
    expect(source).toContain("next.set('item', id)");
    expect(source).toContain("ErrorBlock");
    expect(source).toContain("消息中心配置读取失败");
    // 分组改为按名称点选的下拉（父组带整棵子树），关键字不再拿 groupId 数字凑数
    expect(source).toContain("groupOptionsOf(groupTree)");
    expect(source).toContain("groupIdSetOf(groupTree, groupFilter)");
    expect(source).toContain("UNGROUPED_GROUP");
    expect(source).toContain("按分组筛选");
    expect(source).not.toContain("搜索检查项名称 / 编码 / 分组");
    // 主体始终左右分栏，不能退回 xl 断点（窄屏会塌成上下堆叠）
    expect(source).toContain("grid-cols-[minmax(240px,300px)_minmax(0,1fr)]");
    expect(source).not.toContain("xl:grid-cols-[340px_minmax(0,1fr)]");
    // 不再按检查项逐条拉消息/目标
    expect(source).not.toContain("messageByEventCode(");
  });

  it("添加/编辑抽屉：目录选人、显式校验、保存原条件、用户目标提示固有站内渠道", () => {
    expect(drawer).toContain("<DirectoryPicker");
    expect(drawer).toContain("validateTargetDraft");
    expect(drawer).toContain("channelOptionsFor");
    expect(drawer).toContain("matchLabels: editingTarget?.matchLabels ?? ''");
    expect(drawer).toContain("channelIds: channelMode === 'inherit' ? [] : channelIds");
    expect(drawer).toContain("用户目标另含站内 Web 提醒（系统固有）");
    // 目录失败时显式降级为按 ID 填写
    expect(drawer).toContain("目录读取失败");
    expect(drawer).toContain("按 ID 填写");
    // 人员类别不再按 allowBroadcast 提供留空（由 recipientKinds 只给大屏 all）
    expect(drawer).not.toContain("allowBroadcast");
  });

  it("批量套用：默认不勾选、仅勾选未配置、先预览后套用、只补不改", () => {
    expect(copyDrawer).toContain("planCopy");
    expect(copyDrawer).toContain("仅勾选未配置");
    expect(copyDrawer).toContain("套用预览");
    expect(copyDrawer).toContain("已新增");
    expect(copyDrawer).toContain("matchLabels: src.matchLabels ?? ''");
    expect(copyDrawer).toContain("matchLabels: hit.matchLabels ?? ''");
    // 默认空选：useState 初始化为空集合
    expect(copyDrawer).toContain("useState<Set<string>>(() => new Set())");
  });

  it("msg 接口：渠道取全量、目标支持无参全量并带 matchLabels", () => {
    expect(msgApiSource).toContain("targets: (messageId?: Id)");
    expect(msgApiSource).toContain("matchLabels: string");
    expect(msgApiSource).toContain("messages: ()");
    expect(msgApiSource).not.toContain("{ enabled: true }");
  });
});
