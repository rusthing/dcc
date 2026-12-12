import { describe, expect, it } from "vitest";
import { titleOfPath } from "@/federation/title";
import { BUILTIN_MENUS } from "@/components/layout/builtin-menus";

describe("dcc 联邦标题", () => {
  it("优先使用权限菜单真实名称并在 authz 返回后更新", () => {
    expect(titleOfPath("/check-items", [])).toBe("检查项");
    const renamed = BUILTIN_MENUS.map((menu) =>
      menu.component === "check-items" ? { ...menu, name: "巡检规则（租户定制）" } : menu,
    );
    expect(titleOfPath("/check-items", renamed)).toBe("巡检规则（租户定制）");
    const rootRenamed = BUILTIN_MENUS.map((menu) =>
      menu.path === "/" ? { ...menu, name: "检查总览（租户）" } : menu,
    );
    expect(titleOfPath("/", rootRenamed)).toBe("检查总览（租户）");
  });

  it("覆盖全部菜单、详情子路径和个人中心", () => {
    expect(titleOfPath("/datasources/123", BUILTIN_MENUS)).toBe("数据源");
    expect(titleOfPath("/check-groups", BUILTIN_MENUS)).toBe("事件分类");
    expect(titleOfPath("/notify", [])).toBe("通知设置");
    expect(titleOfPath("/runs", [])).toBe("运行记录");
    expect(titleOfPath("/profile", [])).toBe("个人中心");
    expect(titleOfPath("/unknown", [])).toBe("数据检查中心");
  });
});
