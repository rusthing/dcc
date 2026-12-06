# dcc-web

数据检查中心控制台，消费 `dcc-svr` 的 `/dcc/**` 接口。

## 页面

| 路由 | 用途 |
|---|---|
| `/` | 概览：检查项状态分布、静默数、最近运行 |
| `/datasources` | 数据源：新增 / 编辑 / 试连 / 启停；连接串加密落库、不回显 |
| `/check-items` | 检查项：SQL + 判据 + 周期；试跑、立即执行、静默、启停 |
| `/runs` | 运行记录：按检查项 / 状态筛选，展开看实测值与样本 |

## 开发

```bash
cd dcc/dcc-web
corepack pnpm install
corepack pnpm dev          # http://localhost:5177
```

Vite 把 `/dcc/**` 反代到 `VITE_PROXY_TARGET`（dcc-svr 的端口由框架分配并登记到
注册中心，从启动日志或注册中心取真实值；未设置时回退 `http://127.0.0.1:9013`，
端口不是这个值时必须显式指定）。`VITE_MSG_PROXY_TARGET` 指向 msg-svr（默认
`http://127.0.0.1:9002`），通知设置页直接读写它的消息目标。

## 构建

```bash
corepack pnpm build        # tsc --noEmit + vite build，产物在 dist/
```

生产态 `VITE_API_BASE=/dcc-svr`、`VITE_PUBLIC_BASE=/dcc-web`：网关把 `/dcc-svr`
前缀剥掉再转给 dcc-svr，静态资源挂在 `/dcc-web/`。

## 认证

当前没有登录页：写接口的 `X-User-Id` 从六端共用的 `adm.auth.session` 读取，
读不到时退回系统账号 `0`（开发态免登录的口径）。接入统一登录 / 联邦入口时，
按 `alarm-web` 的 `auth/`、`federation/` 补齐即可，页面与 API 层不需要改。

## 已知取舍

- 检查项列表的「当前状态」由前端关联 `/dcc/check-state/list` 得到；检查项表本身
  没有 status 列，所以列表不做状态筛选，避免做出一个服务端不生效的假筛选。
- 试跑不落库，所以运行记录里看不到试跑。
