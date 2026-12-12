import type { AppConfig, Authz } from "@/lib/app-config";
import { BUILTIN_MENUS, BUILTIN_PERM_URNS } from "@/components/layout/builtin-menus";

/** dcc 外壳差异；检查规则、试跑与通知目标请求留在本仓领域模块。 */
export const appConfig: AppConfig = {
  code: "dcc",
  scopeClass: "dcc-federated",
  brandName: "数据检查中心",
  brandSubtitle: "数据源 · 检查项 · 运行记录",
  footerName: "DCC",
  footerDescription: "取数过滤 · 异常判定 · 巡检记录",
  commandBrand: "dcc-web",
  shellPrefsKey: "dcc.shell.collapsed",
  renderRootMenu: true,
  homePath: null,
  authzFallback: (userId: string, reason: string): Authz | null => {
    if (!import.meta.env.DEV) return null;
    return {
      userId,
      roles: [],
      perms: [],
      menus: BUILTIN_MENUS,
      permUrns: BUILTIN_PERM_URNS,
      scopes: [],
      loadedAt: String(Date.now()),
      ephemeral: true,
      reason,
    } as Authz;
  },
  authzNotice: (authz: Authz): string | null =>
    authz.ephemeral
      ? "adm 暂不可用，当前以开发内置菜单运行；动态菜单与页面授权请启动 adm-svr。"
      : null,
  headerAccessory: null,
  fullBleed: null,
};
