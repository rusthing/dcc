import type { AdmMenuContract } from "@/lib/adm-contract";

/** 仅 DEV 且 adm 不可用时使用；生产严格依赖 /adm/auth/me。 */
export const BUILTIN_MENUS: AdmMenuContract[] = [
  ["001", "overview", "概览", "/", "gauge"],
  ["002", "datasources", "数据源", "/datasources", "database"],
  ["004", "check-items", "检查项", "/check-items", "list-checks"],
  ["005", "notify", "通知设置", "/notify", "bell"],
  ["006", "runs", "运行记录", "/runs", "history"],
].map(([treeCode, code, name, path, icon]) => ({
  id: `builtin-${code}`,
  appId: "dcc",
  treeCode,
  code,
  name,
  path,
  component: code,
  linkType: 1,
  icon,
  keepAlive: false,
  visible: true,
  enabled: true,
}));

/** 开发兜底只绕过前端界面门；dcc/msg 后端与网关仍独立鉴权。 */
export const BUILTIN_PERM_URNS = [
  "GET:/dcc/check-item",
  "GET:/dcc/check-item/overview",
  "GET:/dcc/check-item/page-by-group",
  "GET:/dcc/check-item/list",
  "GET:/dcc/check-group",
  "GET:/dcc/check-group/tree",
  "POST:/dcc/check-group",
  "PUT:/dcc/check-group",
  "DELETE:/dcc/check-group/{id}",
  "GET:/dcc/datasource",
  "GET:/dcc/datasource/page",
  "GET:/dcc/check-run",
  "GET:/dcc/check-run/page",
  "GET:/dcc/check-state/list",
  "GET:/msg/message/list",
  "GET:/msg/message-target/list",
  "GET:/msg/message-target-channel/list",
  "GET:/msg/target-category/list",
  "GET:/msg/target-category-channel/list",
  "GET:/msg/channel/list",
];
