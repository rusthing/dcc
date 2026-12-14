import { describe, expect, it } from "vitest";
import source from "./NotifyTargets.tsx?raw";

describe("dcc 通知目标三态", () => {
  it("无目标时仍挂载 SpecTable，由 tbody 渲染空态并保留刷新", () => {
    expect(source).not.toContain(") : targets.length === 0 ? (");
    expect(source).toContain("<SpecTable<MsgMessageTargetRow>");
    expect(source).toContain('dataSource={targets}');
    expect(source).toContain('locale={{ emptyText: error ? "消息目标加载失败，请点击工具栏刷新重试" : "这一项还没有消息目标，报警不会发给任何人" }}');
    expect(source).toContain(") : !message && !error && !loading ? (");
    expect(source).toContain('onReload={() => void loadTargets(item)}');
    expect(source).toContain('error ? "检查项加载失败" : "还没有检查项"');
    expect(source).toContain('onClick={() => void loadBase()}');
    expect(source).toContain("消息中心还没有事件 ${item.eventCode} 的消息");
  });
});
