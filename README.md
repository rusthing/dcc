# DCC（Data Check Center，数据检查中心）

定时用**只读 SQL** 扫描业务库：数据不符合预期就向报警中心上报，数据恢复正常时由本服务显式上报「已恢复」。报警不会因为「没人再报」而消失——停用、删除、进程挂掉都只算「巡检终止」，不能冒充恢复。服务全程只读，不提供任何「修复」能力。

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
│   ├── src/svc/            # 业务逻辑（扫描、判据、状态机、报警同步）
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

一节判据 = 一条只读 SQL + 一份**强类型参数**。参数存在 `dcc_check_item.expect_json`，但保存时由服务端
`ExpectRule` 解析、校验并回写规范 JSON：字段拼错、缺必填项、类型不匹配都会直接 400，不会落库后
再出现「配了但永远不报警 / 永远报警」。

| 判据 | SQL 结果要求 | 参数 |
|---|---|---|
| `exists-none` | 返回异常明细行，0 行正常；**不要求第一列是文本** | 无 |
| `count-range` | 一行一列整数计数 | `{"min":0,"max":5}`，至少一个边界 |
| `scalar` | 一行一列值 | `{"op":"eq","value":"1","valueType":"text"}`；`op` 支持 `eq/ne/gt/gte/lt/lte/between` |
| `freshness` | 一行一列 epoch 时间；无行或聚合结果为 NULL 都判「数据断流」 | `{"maxAgeMs":300000,"timeFormat":"epochMs"}`；`timeFormat` 可选 `epochMs/epochSec` |
| `rowset-match` | 一行一列 key 集合 | `{"expectSql":"SELECT ..."}` |

`scalar` 的比较类型只有两种：`text`（去首尾空白后字符串比较）和 `number`（十进制精确比较，不经过
`f64`，金额和长整数不会在阈值附近误判）。`gt/gte/lt/lte/between` 只能按数字比较，`eq/ne` 两种都行。
历史写法 `{"min":10,"max":20}` 仍可解析，保存时会规范成 `{"op":"between","min":"10","max":"20","valueType":"number"}`。

约定：需要取值的判据（`count-range` / `scalar` / `freshness` / `rowset-match`）第一列会被自动读取为文本、
整数、小数或布尔；金额等高精度值仍建议显式转文本（PG 用 `::text`，MySQL 用 `CAST(... AS CHAR)`）。
`exists-none` 只看有没有行，第一列是什么类型都不影响判定。除 `exists-none` 外，SQL 必须严格返回一行一列；
多行、多列都会判「执行失败」并给出实际行/列数，不会悄悄只看第一行。

### 检查规则怎么配

页面按用户配置顺序分为三步：**① 确定检查哪些数据 → ② 设置异常判定条件 → ③ 试跑并确认**。

- 第 1 步先选数据源，再通过主表、可选 JOIN、AND/OR 条件组和返回字段确定数据范围；第 2 步只展示当前判据的阈值控件（计数上下限、比较方式、最大年龄、期望 key 集合），并实时说明何时正常、何时异常。参数不再手写 JSON，保存时由前端拼成规范 JSON，服务端再校验；
- 图形构建器支持 IN/NOT IN、BETWEEN、前缀/后缀、字段比较和相对时间等常用条件。图形修改只更新实时预览，点击「应用更改」后才写入实际执行的 `checkSql`；手写 SQL 一旦修改，旧图形快照即失效。常见单表 SQL 可在编辑时保守回填，无法可靠识别的复杂 SQL 保留手写原文并说明原因，不做猜测性改写；
- `query_builder_json` 只保存版本化的编辑器快照（包括结果集一致判据的期望侧），用于再次打开时完整恢复图形状态，**不参与 SQL 执行、判据或报警**。实际执行始终以 `checkSql` / `expectJson` 为准；
- 「更多 → 复制新建」可复用已有规则的数据源、取数、判据、分组和执行参数，只需填写新的唯一编码与名称、调整点位条件后重新试跑；复制项不会继承原事件码、静默状态、运行状态或已试跑结果；
- 样本行数上限属于「执行与报警」中的展示设置，只截断报警样本，不参与 SQL、结果行数或异常判定；
- 保存前可以点「试跑当前配置」：`POST /dcc/check-item/test-draft` 用正在编辑的 SQL / 判据 / 超时执行一次，不落库、不改状态、不报警，先看到实际值、样本与判定结果；
- 新鲜度的「SQL 返回的时间单位」必须与 SQL 一致：图形生成会把数据库 `timestamp` 列转成毫秒或秒 epoch，也可以直接读 `bigint` 毫秒 / 秒时间戳，生成时同步判据的 `timeFormat`。

表单按「基本信息 / 检查规则 / 执行与报警」三个 tab 分区，`severity` 在「执行与报警」里；`code` 是报警指纹（`checkCode`），同一编码在报警中心只保留一条进行中的报警，所以编辑时锁定，不会随名称一起改。

检查项挂在独立的分组树上：列表按整棵子树筛选，表单用树选择，未分组单独展示。分组只影响浏览和筛选，不参与扫描与报警。

检查项不保存负责人和接收人：接收人属于 msg 的消息中心，dcc 只上报报警事件。通知目标在独立的「通知设置」页维护，直接调 msg-svr 的消息目标接口，读写的是同一份数据；**默认所有检查项共用这一组目标**，需要区分时给目标加「生效条件」（见下文「通知目标怎么按事件分流」），四档严重程度由报警中心的级别规则路由到队列。`enabled` 是检查项自己的总开关，只在列表操作列切换；数据源列表的 `enabled` 是服务端语义——停用后扫描直接跳过所有引用它的检查项，存量项也不会再跑。只想临时不通知用「静默」，可以提前取消。

图形生成通过 `POST /dcc/datasource/schema` 读取 `information_schema` / `sqlite_master` 得到表和字段：PG 排除系统 schema，MySQL/MariaDB 只看当前库，SQLite 逐表读 `pragma_table_info`。标识符引用、文本转换、freshness 的 epoch 表达式都按数据库类型生成，字符串字面量做单引号转义。

只读有三层：① 保存前守卫必须以 `select` / `with` 开头，拒绝写语句、`select ... into`、`for update`、`into outfile`、`load data` 等；② 保存前对目标库执行一次 `EXPLAIN <sql>` 做语法预检（方言与厂商语法由数据库自己判断，不真正执行查询）；③ 执行时 PG/MySQL 开只读事务，SQLite 用 `mode=ro` + `query_only`。数据源暂时连不上时跳过预检并告警，不阻塞规则保存；仍应使用只读账号，单次超时会直接 abort 查询任务。守卫只是输入提示，不是 SQL 解析器，**真正的权限边界是数据库账号**。

## 调度与恢复语义

- jobx 里注册一个执行器 `dcc.scan` 和一个固定 tick（默认 30s）的计划，消费组保证多副本只跑一份；
- 每轮取 `next_check_ms <= now`（新检查项没有状态也算到期）的检查项并发执行（默认 4）；
- 执行完写 `dcc_check_run`，upsert `dcc_check_state`，`next_check_ms = now + interval_ms`；手动「立即执行」照常落记录，但不改原有 `next_check_ms`；执行失败返回错误提示，不再弹绿色成功；
- 报警只在**状态迁移**时动作，按 `[dcc.scan].concurrency` 有界并发，整轮受 `alarm_sync_timeout_ms`（默认 5s）截止，失败保留标记等下一轮重试：
  - 异常 / 执行失败且没有未收尾的报警 → 上报成立；
  - 状态在异常与执行失败之间变化 → 重报一次（两者级别不同）；
  - 数据恢复正常且存在未收尾的报警 → 上报结束（`Recovered`）；
  - 检查项停用、数据源停用 → 上报结束（`Stopped`，巡检终止，不是恢复）；
  - 持续异常 → 什么都不做。报警已经在报警中心挂着，不会有人替它销警；
- 每轮顺带清理已删除检查项遗留的 `dcc_check_state` 行，**删之前**先按 `dcc.check.<ID>` 给它挂着的报警收尾（`Stopped`）；收尾失败就留着状态行等下一轮，因为检查项删掉后只剩这一条线索能找到那条报警；
- 每个检查项只存 `interval_ms`；jobx 侧是一个全局 `dcc.scan` 计划（默认 30s tick），不为单个检查项建计划。`interval_ms` 必须是 tick 的整数倍，前端下拉步长和后端保存校验都按实际 tick 限制（tick 配成 20s 就按 20s 算）。
- 报警策略登记为 `auto_recover = false`、`allow_manual_close = false`：合并窗口到期**不会**销警（窗口只能说明没人再报了，说明不了数据正常），报警中心的「处理完成 / 忽略」也全部关闭，也不写 `hold_ms`（没有「粘性保持」的意义）。本服务是这类报警的**唯一真源**，结束只有一条路：本服务上报「条件已恢复 / 巡检终止」；
- 「有没有未收尾的报警」记在 `dcc_check_state.alerted_status`（报的是哪种状态）+ `last_alert_ms`（最近一次上报成功时间）上，只有报警中心确认收下或确认收尾之后才改。这样「报过了但以为没报成」或反之都不会发生，也就不会留下谁也收不了尾的孤儿报警；
- 进程挂掉、jobx 计划停摆、网络断开时，报警会一直挂着，直到巡检链路恢复后由本服务收尾。需要人工终止时，到 DCC 停用检查项或数据源，由本服务上报 `Stopped`；报警中心不提供人工销警入口。这是有意的取舍：**假恢复比迟恢复更难被发现**。
- 通知目标（发给谁、走哪个渠道）在 msg 的消息队列 / 消息目标里配，按报警事件策略关联；dcc 不重复存接收人。

报警指纹是 `checkCode`，所以一个检查项在报警中心最多一条进行中的报警；级别由检查项 `severity` 映射到报警中心的 `default_general` / `default_major` / `default_severe` / `default_urgent`。

启动时自动登记事件来源，并为**每条检查项**登记一条事件策略 `dcc.check.<检查项ID>`（异常与执行失败共用）+ 4 条严重程度级别规则，**只补不改**：模板、提醒间隔、合并窗口都是运营在报警中心维护的数据，重启不覆盖。例外是检查中心自己拥有的字段——名称、分类、`msg_event_code`（必须为空）、`auto_recover`（必须 false）、`allow_manual_close`（必须 false）、`hold_ms`（必须为空）以及防抖三项（必须为未启用）：它们决定报警叫什么、发到哪条消息、谁能收尾、能否成立，偏离了会被纠正并记日志。事件码随检查项生成后锁定，改检查编码不会让报警「换身份」；登记失败直接拒绝启动，不做「报警静默降级」。

**事件名称就是检查项名称**，不做拼接或改写。因此检查项名称受报警中心的字段约束：不超过 50 字（`alarm_event_policy.name` 是 `varchar(50)`）且全局唯一（唯一键 `AK_NAME_ALARM_EVENT_POLICY`）。dcc 侧在保存前校验长度与本地唯一性，并顺带问一次报警中心有没有别的系统占了同名事件；改了名字，`after_write` 钩子会把策略名称同步过去；消息中心的同名消息由报警中心按契约自动纠正（名称只在这一处维护，别在消息中心手工改报警消息的名字——会被纠正回去）。

消息中心那边是**一条检查项一条消息**：事件编码就是这条检查项的报警事件码 `dcc.check.<检查项ID>`，名称就是检查项名称（报警中心登记策略时按 `event_code` + 策略名称登记，名称偏离契约会被自动纠正回去）。投递记录上的标题来自报警标题（「<检查项名>：<状态>」），模板留空——文案由报警策略渲染，msg 侧不重渲染。

## 通知目标按检查项配置

「通知设置」页按检查项维护接收目标：选中一项，改的就是这一项那条消息的目标，别的项不受影响。选项很少（只有十几项共用同一组人）时用页面上的「复制到其它检查项」一次套用，**不要**指望一处「全局目标」——那会变成「看着像某项自己的接收人，其实改了影响所有人」。

为什么不是「一条共享消息 + 生效条件分流」：消息名只能有一个，共享就会退化成事件码，和「事件名称＝检查项名称」直接冲突；目标也变成一堆靠 JSON 条件互相遮挡的行。生效条件本身仍然保留（`msg_message_target.match_labels`，报文 labels 包含全部键值且相等才投递），用于在**一条消息内部**按级别或按报警细分，比如「紧急级别额外抄送大屏」：条件写 `{"alertLevelId":"4"}`。报警通知报文带的标签：

| 键 | 值 | 用途 |
| --- | --- | --- |
| `policyCode` | `dcc.check.<检查项ID>` | 本条报警的事件码 |
| `alertLevelId` | 级别 ID | 按**严重程度**分流 |
| `alertId` | 报警 ID | 只投某条报警（排障时用） |

新增检查项后，报警中心启动（或该项第一次上报）会登记出它的消息记录，但**目标要配**：消息中心里没人接收的通知等于没发。所以新增检查项之后请到「通知设置」页给它配一次目标。

每条检查项的报警策略可以单独配置一个时间语义：`debounce_ms`＝异常持续多久才真正成立（时间防抖，与次数防抖同时配置时两个条件都要满足）。`hold_ms`（恢复粘性窗口）对这类策略没有意义——它保持的是「条件消失后继续 Firing」，而这里的 Firing 本来就要持续到数据恢复正常，策略登记时留空即可。`msg_event_code` 留空：通知发到「本策略事件码对应的那条消息」，也就是检查项自己的消息记录，指到别人的消息只会让名字对不上。

msg 侧不再需要任何 dcc 专用种子数据：`20261206000000_dcc_check_event.sql` 那条共享消息 `dcc.check.breach` 已由 `20261211120000_drop-dcc-shared-breach-message.sql` 删除（只删没有目标和投递记录的）。消息由报警中心按事件策略登记。

## 接口

| 方法与路径 | 用途 |
|---|---|
| `POST /dcc/datasource/test-connection` | 用已保存的连接串试连 |
| `POST /dcc/datasource/schema` | 读取数据源的表与字段，供检查项图形化配置 |
| `POST /dcc/check-item/run` | 立即执行一次；停用项跳过，失败按错误响应返回，不改原调度周期 |
| `POST /dcc/check-item/test` | 试跑已保存项：只返回判据结果，不落库、不报警 |
| `POST /dcc/check-item/test-draft` | 试跑未保存的草稿：SQL / 判据 / 超时都可以是正在编辑的值 |
| `POST /dcc/check-item/silence` | 设置静默截止时间；`cancel=true` 明确取消静默（不收过去时间） |
| `GET /dcc/check-item/groups` | 返回已有的非空分组名，供列表 tab 和表单候选 |
| `GET /dcc/check-item/scan-config` | 返回 jobx 计划名、执行器和实际 tick，供前端限制周期 |
| `GET /dcc/check-item/overview` | 总数 / 启用数 / 各状态计数 |
| `/dcc/datasource`、`/dcc/check-item` | CRUD |
| `/dcc/check-state`、`/dcc/check-run` | 只读查询（`skip` 掉了全部写方法） |

## 配置

`dcc-svr/dcc-svr.toml` 已带完整注释。两处必须自己改：

1. `[db].url`；
2. `[dcc.security].datasource-key`：32 字节的 base64，AES-256-GCM 主密钥。**必须由配置中心或环境变量注入，不要进 git**。缺 key 直接启动失败，不会跑在明文落库的状态上；仓库里出现过的样例 key 也会被拒绝（本地开发确需使用，才显式配 `allow-dev-key = true`，启动会打告警）。换密钥后旧密文解不开，需要在数据源页面重新保存连接串。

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
cargo test -p dcc-svr --lib
cargo run -p dcc-svr --bin dcc-svr
```

前端查询模型测试与构建：

```bash
cd dcc-web
pnpm test
pnpm typecheck
pnpm build
```

三种 feature 组合都要编过：

```bash
cargo check -p dcc-api
cargo check -p dcc-api --features server
cargo check -p dcc-api-client
```

## 已知边界

- 只支持「一条 SQL 的结果」类判据；图形构建器可生成常用 INNER/LEFT JOIN 与查询条件，更深的子查询、分组维度、多级聚合和自定义表达式仍建议手写 SQL；
- 旧 SQL 的反向回填只覆盖可证明语义一致的常见单表形态，旧 JOIN / WITH / 子查询等暂不支持反向解析；由本构建器保存的 JOIN 与条件组可通过快照完整恢复；
- 相对时间过滤使用目标数据库时钟；数字 epoch 列需明确选择毫秒或秒存储形式，不能由判据的输出时间单位猜测；
- 不支持修复 / 回写，只读账号即可；
- 运行记录默认保留 7 天，按 `history_retention_days` 清理；
- 数据库类型限 sqlx 0.9 还在维护的 PostgreSQL / MySQL / MariaDB / SQLite；SQL Server 驱动已从 sqlx 移除，暂不支持；
- `model/*.pdb` / `*.ldb` 是 PowerDesigner 的图文件，本轮未提交，打开模型后另存即可生成。
