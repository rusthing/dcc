import type { ComponentType } from "react";
import Dashboard from "@/pages/Dashboard";
import CheckItemPage from "@/pages/check-items";
import DatasourcePage from "@/pages/datasources";
import NotifyPage from "@/pages/notify";
import RunPage from "@/pages/runs";

/** 全部菜单 cp、直达地址与旧 component 别名的唯一登记处。 */
export const PAGE_COMPONENTS: Record<string, ComponentType> = {
  overview: Dashboard,
  datasources: DatasourcePage,
  "check-items": CheckItemPage,
  notify: NotifyPage,
  runs: RunPage,
};

/** 页面主查询使用真实 GET URN；根资源 URN 可覆盖其 page/tree 子资源授权。 */
export const PAGE_PERMS: Record<string, string> = {
  datasources: "GET:/dcc/datasource/page",
  // 事件分组已并入检查项：分类树的读取/写入接口由该页按操作分别调用，页面门只看检查项主查询
  "check-items": "GET:/dcc/check-item/page-by-group",
  runs: "GET:/dcc/check-run/page",
};

/** 聚合页与跨服务通知页没有单一 dcc 列表 URN，明确记录实际依赖与补齐条件。 */
export const PAGE_PERM_EXCEPTIONS: Record<string, string> = {
  overview: "检查总览读取 GET:/dcc/check-item/overview、GET:/dcc/check-item/list、GET:/dcc/check-item/scan-config、GET:/dcc/check-run/search/page；按卡片权限显隐，无独立 overview 页面 URN，新增统计卡片时复核",
  notify: "通知设置整页读取 msg-svr 的 /msg/message/list、/msg/message-target/list、/msg/message-target-channel/list、/msg/target-category/list、/msg/target-category-channel/list、/msg/channel/list，（分组名称展示另读 dcc 的 GET:/dcc/check-group/tree，失败退回分组 #id）以及 adm 只读目录 /adm/user/list、/adm/role/list、/adm/org/list（+ /adm/role-group/list，失败时降级为按 ID 填写），dcc route.jsonl 不含这些跨服务 URN；不新增 dcc 页面 URN。复核：msg 菜单/权限清单、网关提供统一页面授权，或 adm authz 切 enforce 时为使用本页的角色补 GET:/adm/user/list、GET:/adm/role/list、GET:/adm/org/list。",
};

/** 后端菜单未及时下发时仍保留直达入口；path 为去掉前导斜杠的路由。 */
export const STATIC_ROUTES: Array<{ path: string; component: string }> = [
  { path: "datasources", component: "datasources" },
  { path: "check-items", component: "check-items" },
  { path: "notify", component: "notify" },
  { path: "runs", component: "runs" },
];

export const LEGACY_COMPONENT_ALIASES: Record<string, string> = {
  // 菜单数据比前端晚同步时仍可能下发 check-groups cp：落到合并后的检查项页，别显示未登记页
  "check-groups": "check-items",
};

/** 旧书签地址只在有明确历史证据时登记；事件分组已并入检查项页。 */
export const LEGACY_PATH_REDIRECTS: Record<string, string> = {
  "check-groups": "/check-items",
};

export function resolveComponent(component?: string): ComponentType | undefined {
  if (!component) return undefined;
  return PAGE_COMPONENTS[component] ?? PAGE_COMPONENTS[LEGACY_COMPONENT_ALIASES[component]];
}

export function isRegisteredComponent(component?: string): boolean {
  return Boolean(resolveComponent(component));
}
