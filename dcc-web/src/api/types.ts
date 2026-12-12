/**
 * # 接口数据类型
 *
 * 与 `dcc-api` 的 VO 对齐。两条硬约定：
 *
 * 1. 所有 `u64`（ID、毫秒时间戳）线上是**字符串**，避免 19 位雪花 ID 被
 *    `JSON.parse` 截断；只有 `pageNum` / `total` 这种小计数会被 client 转成数字。
 * 2. `#[vo]` 的可空字段为 `None` 时字段直接不出现，因此一律声明成可选。
 */

/** 雪花 ID / 毫秒时间戳的线上形态 */
export type Id = string;

/** 框架统一响应包装 */
export interface Ro<T> {
  result: number;
  msg: string;
  timestamp: Id;
  extra?: T;
  detail?: string;
  code?: string;
}

/** 分页响应（已归一化，计数是数字） */
export interface PageRx<T> {
  pageNum: number;
  total: number;
  list: T[];
}

/** 分页响应线上形态 */
export interface PageRxWire<T> {
  pageNum?: string | number;
  total?: string | number;
  list?: T[];
}

/** 审计字段 */
export interface AuditFields {
  createrId: Id;
  createMs: Id;
  updaterId: Id;
  updateMs: Id;
}

/** 数据源类型：0=PG，1=MySQL，2=MariaDB，3=SQLite */
export type DatasourceKind = 0 | 1 | 2 | 3;

/** 判据类型 */
export type ExpectKind = 0 | 1 | 2 | 3 | 4;

/** 单值比较的操作符 */
export type CompareOp = 'eq' | 'ne' | 'gt' | 'gte' | 'lt' | 'lte' | 'between';

/** 期望值的比较类型：文本 / 十进制数字 */
export type ValueType = 'text' | 'number';

/** 新鲜度的时间单位 */
export type TimeFormat = 'epochMs' | 'epochSec';

/** 严重程度：0=一般，1=较重，2=严重，3=紧急 */
export type CheckSeverity = 0 | 1 | 2 | 3;

/** 检查状态：0=正常，1=不符合预期，2=执行失败 */
export type CheckStatus = 0 | 1 | 2;

/** 数据源（连接串和密码不回显） */
export interface DccDatasourceVo extends AuditFields {
  id: Id;
  name: string;
  kind: DatasourceKind;
  /** 主机；SQLite 为空 */
  host?: string | null;
  /** 端口；SQLite 为空 */
  port?: number | null;
  /** 数据库名；SQLite 存文件路径 */
  databaseName?: string | null;
  /** 只读账号用户名；SQLite 为空 */
  username?: string | null;
  maxConns: number;
  acquireTimeoutMs: Id;
  enabled: boolean;
  remark?: string | null;
}

/** 数据源字段结构：只给界面选表 / 选字段 */
export interface DccColumnSchemaVo {
  name: string;
  dataType: string;
  /** 数据库字段备注；旧后端或无备注时为空 */
  comment?: string | null;
}

/** 数据源表结构 */
export interface DccTableSchemaVo {
  schema: string;
  name: string;
  /** 数据库表备注；旧后端或无备注时为空 */
  comment?: string | null;
  columns: DccColumnSchemaVo[];
}

/** 数据源结构响应 */
export interface DccDatasourceSchemaVo {
  tables: DccTableSchemaVo[];
}

/** 检查项 */
export interface DccCheckItemVo extends AuditFields {
  id: Id;
  code: string;
  /** 报警事件码：每条检查项独立，报警策略按它配置防抖与粘性窗口 */
  eventCode: string;
  name: string;
  /** 所属分组ID；空表示未分组 */
  groupId?: Id | null;
  datasourceId: Id;
  checkSql: string;
  expectKind: ExpectKind;
  expectJson?: string | null;
  /** 可视化查询构建器快照；仅用于再次编辑恢复，不参与执行 */
  queryBuilderJson?: string | null;
  sampleLimit: number;
  severity: CheckSeverity;
  intervalMs: Id;
  timeoutMs: Id;
  silenceUntilMs?: Id | null;
  enabled: boolean;
  remark?: string | null;
}

/** 扫描计划配置（只读） */
export interface DccScanConfigVo {
  jobName: string;
  executorCode: string;
  /** jobx 全局 tick（毫秒，线上是字符串） */
  tickMs: Id;
  concurrency: number;
}

/** 检查项当前状态 */
export interface DccCheckStateVo extends AuditFields {
  id: Id;
  itemId: Id;
  status: CheckStatus;
  breachSinceMs?: Id | null;
  lastOkMs?: Id | null;
  lastRunMs?: Id | null;
  nextCheckMs: Id;
  breachCount: number;
  lastAlertMs?: Id | null;
  recoveredMs?: Id | null;
  actualJson?: string | null;
  sampleJson?: string | null;
  errorMsg?: string | null;
}

/** 运行记录 */
export interface DccCheckRunVo extends AuditFields {
  id: Id;
  itemId: Id;
  checkMs: Id;
  status: CheckStatus;
  actualJson?: string | null;
  sampleJson?: string | null;
  rowCount: number;
  durationMs: number;
  errorMsg?: string | null;
}

/** 试跑结果 */
export interface DccCheckTestVo {
  status: CheckStatus;
  actualJson: string;
  sampleJson?: string | null;
  rowCount: number;
  durationMs: number;
  errorMsg?: string | null;
  testMs: Id;
}

/** 总览计数 */
export interface DccOverviewVo {
  itemTotal: Id;
  itemEnabled: Id;
  datasourceTotal: Id;
  normalCount: Id;
  breachedCount: Id;
  errorCount: Id;
  silencedCount: Id;
}

// ============================================================================
// 写接口请求体
//
// `#[crud_dto]` 的 ModifyDto：字段不出现 = 不改；字符串字段显式 `null` = 清空。
// ============================================================================

/** 数据源新增 / 修改 */
export interface DccDatasourceInput {
  name: string;
  kind: DatasourceKind;
  /** 图形化连接：主机；SQLite 留空 */
  host?: string;
  /** 图形化连接：端口；SQLite 留空 */
  port?: number;
  /** 图形化连接：数据库名；SQLite 填文件路径 */
  databaseName?: string;
  /** 图形化连接：只读账号用户名；SQLite 留空 */
  username?: string;
  /** 只读账号密码；编辑时留空表示沿用旧密码 */
  password?: string;
  /** 高级方式：完整连接串，填了优先使用 */
  url?: string;
  maxConns: number;
  acquireTimeoutMs: Id;
  enabled: boolean;
  remark?: string | null;
}

export type DccDatasourceModifyInput = Partial<DccDatasourceInput> & { id: Id };

/** 试连未保存的表单草稿；编辑态 id + 空密码表示沿用旧密码 */
export interface DccDatasourceTestDraftInput {
  id?: Id;
  name: string;
  kind: DatasourceKind;
  host?: string;
  port?: number;
  databaseName?: string;
  username?: string;
  password?: string;
  url?: string;
  maxConns: number;
  acquireTimeoutMs: Id;
}

/** 检查项新增 / 修改 */
export interface DccCheckItemInput {
  code: string;
  /** 新增不用传：服务端按检查项主键生成，编辑时锁定 */
  eventCode?: string;
  name: string;
  /** 所属分组ID；空表示未分组 */
  groupId?: Id | null;
  datasourceId: Id;
  checkSql: string;
  expectKind: ExpectKind;
  expectJson?: string | null;
  /** 可视化查询构建器快照；纯手写或无法识别的 SQL 提交 null */
  queryBuilderJson?: string | null;
  sampleLimit: number;
  severity: CheckSeverity;
  intervalMs: Id;
  timeoutMs: Id;
  silenceUntilMs?: Id | null;
  enabled: boolean;
  remark?: string | null;
}

export type DccCheckItemModifyInput = Partial<DccCheckItemInput> & { id: Id };

/** 试跑未保存的草稿：SQL / 判据 / 超时都是正在编辑的值 */
export interface DccCheckTestDraftInput {
  datasourceId: Id;
  checkSql: string;
  expectKind: ExpectKind;
  expectJson?: string | null;
  sampleLimit: number;
  timeoutMs: number;
}


/** 按分组树分页查询检查项；数据源、分组与关键字可组合 */
export interface DccCheckItemPageByGroupQuery {
  treeCode?: string;
  /** 数据源 ID；不传表示全部数据源 */
  datasourceId?: Id;
  keyword?: string;
  pageNum?: number;
  pageSize?: number;
  _page?: number;
  _size?: number;
}

/** 检查分组 */
export interface DccCheckGroupVo extends AuditFields {
  id: Id;
  /** 路径枚举树编码，字典序即树前序 */
  treeCode: string;
  /** 稳定业务编码，新增后不可修改 */
  code: string;
  /** 父分组编码 */
  parentCode?: string | null;
  name: string;
  remark?: string | null;
}

/** 检查分组树节点（含计数） */
export interface DccCheckGroupTreeVo {
  id: Id;
  treeCode: string;
  /** 稳定业务编码，新增后不可修改 */
  code: string;
  parentCode?: string | null;
  name: string;
  remark?: string | null;
  /** 本组直属检查项数 */
  itemCount: number;
  /** 含子树检查项数 */
  totalItemCount: number;
  children: DccCheckGroupTreeVo[];
}

/** 分组写入 */
export interface DccCheckGroupInput {
  name: string;
  parentCode?: string | null;
  remark?: string | null;
}

export interface DccCheckGroupModifyInput extends Partial<DccCheckGroupInput> {
  id: Id;
}
