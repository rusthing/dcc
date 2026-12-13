import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  PAGE_COMPONENTS,
  LEGACY_PATH_REDIRECTS,
  PAGE_PERM_EXCEPTIONS,
  PAGE_PERMS,
  STATIC_ROUTES,
  isRegisteredComponent,
  resolveComponent,
} from "@/pages/registry";

const root = resolve(__dirname, "../..");
function jsonl(path: string) {
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

describe("dcc 页面 registry / 菜单 / URN", () => {
  it("覆盖全部现行菜单 cp 与直达路由", () => {
    const menus = jsonl(resolve(root, "../data/menu.jsonl"));
    for (const menu of menus.filter((item) => item.cp)) {
      expect(PAGE_COMPONENTS[menu.cp], menu.cp).toBeTruthy();
      expect(isRegisteredComponent(menu.cp)).toBe(true);
    }
    expect(Object.keys(PAGE_COMPONENTS).sort()).toEqual([
      "check-items", "datasources", "notify", "overview", "runs",
    ]);
    for (const route of STATIC_ROUTES) expect(resolveComponent(route.component)).toBeTruthy();
  });

  it("每页都有真实 GET URN 或结构化例外，且 URN 在 route 清单中", () => {
    for (const key of Object.keys(PAGE_COMPONENTS)) {
      expect(PAGE_PERMS[key] || PAGE_PERM_EXCEPTIONS[key], key).toBeTruthy();
    }
    const routes = new Set(jsonl(resolve(root, "../data/route.jsonl")).map((route) => `${route.m}:${route.p}`));
    for (const [component, urn] of Object.entries(PAGE_PERMS)) {
      expect(urn.startsWith("GET:/dcc/"), component).toBe(true);
      expect(routes.has(urn), `${component} ${urn}`).toBe(true);
    }
    expect(PAGE_PERMS["check-items"]).toBe("GET:/dcc/check-item/page-by-group");
    expect(PAGE_COMPONENTS["check-groups"]).toBeUndefined();
    expect(resolveComponent("check-groups")).toBe(resolveComponent("check-items"));
    expect(PAGE_PERM_EXCEPTIONS.notify).toContain("msg-svr");
  });

  it("旧事件分类地址重定向到检查项", () => {
    expect(LEGACY_PATH_REDIRECTS["check-groups"]).toBe("/check-items");
    expect(STATIC_ROUTES.some((route) => route.path === "check-groups")).toBe(false);
  });

  it("manifest 与 PAGE_COMPONENTS 一致", () => {
    const manifest = JSON.parse(readFileSync(resolve(root, "../data/page-components.json"), "utf8"));
    expect(manifest.app).toBe("dcc");
    expect(manifest.components).toEqual(Object.keys(PAGE_COMPONENTS).sort());
  });
});
