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

  it("切换检查项时使旧请求失效，旧消息、目标和错误不能覆盖新项", () => {
    expect(source).toContain('const targetRequestRef = useRef(0)');
    expect(source).toContain('const itemIdRef = useRef(\'\')');
    expect(source).toContain('if (String(current.id) !== itemIdRef.current) return;');
    expect(source).toContain('requestId === targetRequestRef.current && String(current.id) === itemIdRef.current');
    expect(source).toContain('if (!isCurrent()) return;');
    expect(source).toContain('if (isCurrent()) setError');
    expect(source).toContain('onChange={(value) => selectItem(value)}');
  });
});
