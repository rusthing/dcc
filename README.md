# DCC（Data Check Center，数据检查中心）

定时用**只读 SQL** 扫描业务库：数据不符合预期就向报警中心上报；恢复正常后停止上报，由报警中心合并窗口到期自动销警。服务全程只读，不提供任何「修复」能力。

## 它解决什么问题

- 业务库里的脏数据、断流、计数异常，通常要等业务方发现才有人处理；
- 巡检脚本散落在 cron / 笔记本里，改了没记录、报警没收敛、恢复靠手点；
- 这套服务把「检查项」变成一条可维护的记录：一条 SQL + 一种判据 + 一个周期，异常自动进报警中心，恢复自动结束。

## 项目结构

```
dcc/
├── Cargo.toml              # 工作区
├── dcc-api/                # 共享层：dic / dto / vo / mo
├── dcc-api-client/         # 四个实体的 API 客户端
├── dcc-svr/                # 服务端
│   ├── migrations/pgsql/   # create-table / create-index / init-data
│   ├── src/config/         # AppConfig 扩展：dcc 段
│   ├── src/dao/            # SeaORM 数据访问
│   ├── src/svc/            # 业务逻辑（扫描、判据、状态机、报警续命）
│   ├── src/utils/          # 加密、只读 SQL 校验、连接池、判据求值、报警接入
│   ├── src/wkr/            # jobx 执行器与计划注册
│   └── src/web/            # ctrl / router / api_doc
└── model/                  # PowerDesigner 逻辑模型与物理模型（表结构的源头）
```

## 四张表

| 表 | 作用 |
|---|---|
| `dcc_datasource` | 数据源；连接串 AES-256-GCM 加密后落库，接口不回显 |
| `dcc_check_item` | 检查项：只读 SQL + 判据 + 周期 + 严重程度 + 静默 |
| `dcc_check_state` | 每个检查项一行当前状态；`next_check_ms` 兼作执行租约 |
| `dcc_check_run` | 每次真正执行落一条运行记录，按保留天数清理 |

表结构从 `model/dcc.ldm` → `model/dcc-pgsql.pdm` 生成，迁移脚本与模型目录下的 `create-table-pgsql.sql` 保持一致。

## 五类判据

参数都在 `dcc_check_item.expect_json`：

| 判据 | SQL 形态 | 参数 |
|---|---|---|
| `exists-none` | 返回「坏行」，0 行正常 | 无 |
| `count-range` | 一行一列计数 | `{"min":0,"max":5}` |
| `scalar` | 一行一列文本 | `{"op":"eq","value":"1"}` 或 `{"min":10,"max":20}` |
| `freshness` | 一行一列毫秒时间戳 | `{"maxAgeMs":300000}` |
| `rowset-match` | 一行一列 key 集合 | `{"expectSql":"SELECT ..."}` |

约定：SQL 第一列必须能按文本读取（PG 用 `::text`，MySQL 用 `CAST(... AS CHAR)`）。`sqlx::Any` 不做跨库类型推断，复杂类型一律显式转换。

### 界面上的两种配置方式

检查项弹窗提供「图形配置 / 手写 SQL」二选一，保存结果完全等价：

- **图形配置**：选数据源 → 表 → 字段 → 简单 AND 条件 → 判据，自动生成 `checkSql` 和 `expectJson`，下方只读预览；适合日常单表巡检；
- **手写 SQL**：保留任意只读 SQL，适合子查询、多表 join、窗口函数；编辑已有项默认落在这里，避免覆盖运营写好的复杂 SQL。

表单按「基本信息 / 检查规则 / 执行调度 / 报警通知」四个 tab 分区；`code` 是报警指纹（`checkCode`），同一编码在报警中心只保留一条进行中的报警，所以编辑时锁定，不会随名称一起改。

检查项可带一个自由文本的「分组」（`group_name`，50 字符内，空表示未分组）：不需要单独的分组表，避免为一个名字多维护一套实体；列表按已有分组分 tab，表单的「分组」输入会给出已有分组候选，也可以直接敲新名字。分组只影响浏览和筛选，不参与扫描与报警。

检查项不保存负责人和接收人：接收人属于 msg 的消息中心，dcc 只上报报警事件。检查项页的「报警通知」直接调 msg-svr 的消息目标接口，读写的是同一份数据；同一严重程度（以及固定严重的执行失败）共用一组目标。`enabled` 是检查项自己的总开关，只在列表操作列切换（关掉后不扫描也不再续报），不放进新增/编辑表单；只想临时不通知用「静默」。

图形模式通过 `POST /dcc/datasource/schema` 读取 `information_schema` / `sqlite_master` 得到表和字段：PG 排除系统 schema，MySQL/MariaDB 只看当前库，SQLite 逐表读 `pragma_table_info`。标识符引用、文本转换、freshness 的 epoch 毫秒表达式都按数据库类型生成，字符串字面量做单引号转义。

只读校验在保存前做：必须以 `select` / `with` 开头，拒绝写语句、`for update`、`into outfile`、`load data` 等；随后对目标库执行一次 `EXPLAIN <sql>` 做语法预检——方言与厂商语法由数据库自己判断，不真正执行查询。数据源暂时连不上时跳过预检并告警，不阻塞规则保存；执行仍用只读账号 + 单次超时，超时直接 abort 查询任务。

## 调度与恢复语义

- jobx 里注册一个执行器 `dcc.scan` 和一个固定 tick（默认 30s）的计划，消费组保证多副本只跑一份；
- 每轮取 `next_check_ms <= now`（新检查项没有状态也算到期）的检查项并发执行（默认 4）；
- 执行完写 `dcc_check_run`，upsert `dcc_check_state`，`next_check_ms = now + interval_ms`；
- 异常持续期间**每轮重报一次** trigger 续命；恢复 / 停用 / 删除后停止上报；
- 每轮顺带清理已删除检查项遗留的 `dcc_check_state` 行（硬删没有级联钩子；运行记录保留作历史）；
- 每个检查项只存 `interval_ms`；jobx 侧是一个全局 `dcc.scan` 计划（默认 30s tick），不为单个检查项建计划。`interval_ms` 必须是 tick 的整数倍，前端下拉步长和后端保存校验都按实际 tick 限制（tick 配成 20s 就按 20s 算）。
- 报警策略 `auto_recover = true`，合并窗口（默认 90s）到期由报警中心恢复任务销警。恢复时延上限 ≈ 窗口 + 报警中心恢复任务粒度，本地 `recovered_ms` 只用于页面即时展示。
- 通知目标（发给谁、走哪个渠道）在 msg 的消息队列 / 消息目标里配，按报警事件策略关联；dcc 不重复存接收人。

报警指纹是 `checkCode`，所以一个检查项在报警中心最多一条进行中的报警；级别由检查项 `severity` 映射到报警中心的 `default_general` / `default_major` / `default_severe` / `default_urgent`。

启动时自动登记事件来源、4 档异常策略、1 条执行失败策略，**只补不改**：模板、窗口、提醒间隔都是运营数据，重启不覆盖。

## 接口

| 方法与路径 | 用途 |
|---|---|
| `POST /dcc/datasource/test-connection` | 用已保存的连接串试连 |
| `POST /dcc/datasource/schema` | 读取数据源的表与字段，供检查项图形化配置 |
| `POST /dcc/check-item/run` | 立即执行一次 |
| `POST /dcc/check-item/test` | 试跑：只返回判据结果，不落库、不报警 |
| `POST /dcc/check-item/silence` | 设置静默截止时间 |
| `GET /dcc/check-item/groups` | 返回已有的非空分组名，供列表 tab 和表单候选 |
| `GET /dcc/check-item/scan-config` | 返回 jobx 计划名、执行器和实际 tick，供前端限制周期 |
| `GET /dcc/check-item/overview` | 总数 / 启用数 / 各状态计数 |
| `/dcc/datasource`、`/dcc/check-item` | CRUD |
| `/dcc/check-state`、`/dcc/check-run` | 只读查询（`skip` 掉了全部写方法） |

## 配置

`dcc-svr/dcc-svr.toml` 已带完整注释。两处必须自己改：

1. `[db].url`；
2. `[dcc.security].datasource-key`：32 字节的 base64，AES-256-GCM 主密钥。**不要进 git**，生产以配置中心为准。换密钥后旧密文解不开，需要在数据源页面重新保存连接串。

没配 `[api.alarm]` 时服务仍可启动，检查结果只落库不通知（仅用于排查）。配了就必须登记成功，否则启动失败——检查项的意义就是异常能被看见。

## 前端接口地址

`dcc-web` 有两个后端：

- `VITE_API_BASE`：dcc-svr，开发态留空走 `/dcc/**` 代理，生产态是 `/dcc-svr`；
- `VITE_MSG_API_BASE`：msg-svr，开发态留空走 `/msg/**` 代理（`VITE_MSG_PROXY_TARGET` 默认 `http://127.0.0.1:9002`），生产态是 `/msg-rs-svr`。

生产网关把 `/msg-rs-svr` 前缀剥掉后转给 msg-svr，后面的 `/msg/message-target/**` 是服务自身路由；通知目标不经过 dcc-svr 转发，避免 dcc 多存一份接收人。

## 构建与运行

```bash
cd dcc
cargo check -p dcc-svr
cargo run -p dcc-svr --bin dcc-svr
```

三种 feature 组合都要编过：

```bash
cargo check -p dcc-api
cargo check -p dcc-api --features server
cargo check -p dcc-api-client
```

## 已知边界

- 只支持「一条 SQL 的结果」类判据；跨表关联请写进 SQL，不要指望服务端拼；
- 图形配置只覆盖单表 + 简单 AND 条件；`rowset-match` 的对比 SQL 仍需手写，双表两边条件尚未图形化；
- 不支持修复 / 回写，只读账号即可；
- 运行记录默认保留 7 天，按 `history_retention_days` 清理；
- 数据库类型限 sqlx 0.9 还在维护的 PostgreSQL / MySQL / MariaDB / SQLite；SQL Server 驱动已从 sqlx 移除，暂不支持；
- `model/*.pdb` / `*.ldb` 是 PowerDesigner 的图文件，本轮未提交，打开模型后另存即可生成。
