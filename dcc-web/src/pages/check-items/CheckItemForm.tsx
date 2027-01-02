/**
 * # 检查项表单（四步向导）
 *
 * 新增 / 编辑分四步：基本信息 → 取数 → 判定 → 执行与报警。顶部 Steps 做位置
 * 导航，底部「上一步 / 下一步 / 保存」推进。原来「检查规则」一个 tab 里塞了
 * 「数据范围」「判定条件」「试跑」三段、需要长滚动，现在把前两段拆成「取数」
 * 与「判定」两步，每步只讲一件事。
 *
 * 所有字段始终挂载（非当前步只是 `hidden`），否则未访问过的步骤不会注册校验。
 * 「下一步」只校验当前步；「保存」在任意一步都能点，且校验全部字段，失败时自动
 * 跳到出错字段所在步骤。
 *
 * 「保存」另有一道启用门禁：检查项处于启用状态时，只要不是从「基本信息」页保存，
 * 就必须有一次对**当前配置**有效的试跑（改过取数 / 判据 / 超时会立即失效）。否则
 * 存下来的东西等于「保存即上线」，SQL 或判据写错就是每周期的失败报警。基本信息页
 * 只落编码、名称、分组与备注，允许不试跑先存。
 * 判据参数全部是结构化控件，页面不出现 `expect_json` 输入框；图形化筛选与手写
 * SQL 共用同一个 checkSql。通知目标是全局配置，在独立页面维护。
 */

import { PlayCircle } from 'lucide-react';
import { Alert, Button, Col, Divider, Form, Input, InputNumber, Row, Select, Space, Steps, TreeSelect, Typography } from '@/components/ui/compat';
import { Modal } from '@/components/ui/compat';
import type { TreeSelectProps } from '@/components/ui/compat';
import { useEffect, useRef, useState } from 'react';
import type {
  CompareOp,
  DccCheckItemInput,
  DccCheckItemModifyInput,
  DccCheckGroupTreeVo,
  DccCheckItemVo,
  DccDatasourceVo,
  DccCheckTestVo,
  ExpectKind,
  TimeFormat,
} from '../../api/types';
import { checkItemApi } from '../../api/check-item';
import {
  COMPARE_OP_OPTIONS,
  EXPECT_KIND_DESC,
  EXPECT_KIND_OPTIONS,
  SEVERITY_OPTIONS,
  TIME_FORMAT_OPTIONS,
  VALUE_TYPE_OPTIONS,
} from '../../dic';
import { QueryEditor, type QueryEditorHandle } from './QueryEditor';
import { TestResultPanel } from './TestResultPanel';
import {
  deserializeSnapshot,
  parseLegacySql,
  serializeSnapshot,
  validate,
  type QueryModel,
} from './queryModel';
import {
  AGE_UNITS,
  buildExpectJson,
  defaultRule,
  describeRule,
  parseExpectJson,
  validateRule,
  type RuleFormValues,
} from './rule';
import {
  executionSnapshotOf,
  testKeyOf,
  type ExecutionSnapshot,
} from './saveGate';

export interface CheckItemFormValues {
  code: string;
  name: string;
  groupId?: string | null;
  datasourceId: string;
  checkSql: string;
  expectKind: number;
  /** 结构化判据参数，提交时由 `toCheckItemInput` 统一转成 expectJson */
  rule: RuleFormValues;
  sampleLimit: number;
  severity: number;
  intervalMs: number;
  timeoutMs: number;
  remark?: string;
  /** 仅用于编辑恢复；最终提交前依据已应用的图形 refs 重新收集 */
  queryBuilderJson?: string | null;
}

type StepKey = 'basic' | 'query' | 'judge' | 'schedule';

/** 向导步骤：标题只表达这一屏要做什么，不再在正文里重复编号 */
const STEPS: { key: StepKey; title: string }[] = [
  { key: 'basic', title: '基本信息' },
  { key: 'query', title: '取数' },
  { key: 'judge', title: '判定条件' },
  { key: 'schedule', title: '执行与报警' },
];

/** 校验失败时把用户带回出错字段所在的步骤 */
const STEP_OF_FIELD: Record<string, StepKey> = {
  code: 'basic',
  name: 'basic',
  groupId: 'basic',
  remark: 'basic',
  datasourceId: 'query',
  expectKind: 'query',
  checkSql: 'query',
  rule: 'judge',
  severity: 'schedule',
  intervalMs: 'schedule',
  timeoutMs: 'schedule',
  sampleLimit: 'schedule',
};

function toGroupTreeData(list: DccCheckGroupTreeVo[]): NonNullable<TreeSelectProps['treeData']> {
  return list.map((node) => ({
    value: node.id,
    title: node.name,
    children: toGroupTreeData(node.children),
  }));
}

export function toCheckItemInput(
  values: CheckItemFormValues,
  editing: DccCheckItemVo | null,
): { add?: DccCheckItemInput; modify?: DccCheckItemModifyInput } {
  const base = {
    code: values.code.trim(),
    name: values.name.trim(),
    // 0 是后端约定的「显式未分组」：修改时 JSON null 会被当成字段没提交，
    // 无法把已有分组清掉。新增传 0 与传 null 等价。
    groupId: values.groupId || '0',
    datasourceId: values.datasourceId.trim(),
    checkSql: values.checkSql.trim(),
    expectKind: values.expectKind as DccCheckItemInput['expectKind'],
    expectJson: buildExpectJson(values.expectKind as ExpectKind, values.rule),
    sampleLimit: values.sampleLimit,
    severity: values.severity as DccCheckItemInput['severity'],
    intervalMs: String(values.intervalMs),
    timeoutMs: String(values.timeoutMs),
    enabled: editing?.enabled ?? true,
    remark: values.remark?.trim() || null,
    // 新增和修改都显式传 null：纯手写或快照失效时清除旧 AST，避免与 SQL 错位。
    queryBuilderJson: values.queryBuilderJson ?? null,
  };
  if (!editing) return { add: base };
  return { modify: { ...base, id: editing.id } };
}

export function CheckItemFormModal({
  open,
  editing,
  copyFrom,
  datasources,
  groupTree,
  tickMs,
  submitting,
  notifySummary,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  editing: DccCheckItemVo | null;
  /** 从已有规则复制出一条新规则；与 editing 互斥，提交时走 add。 */
  copyFrom?: DccCheckItemVo | null;
  datasources: DccDatasourceVo[];
  /** 树形分组，供 TreeSelect 选择 */
  groupTree: DccCheckGroupTreeVo[];
  /** jobx 全局扫描 tick（毫秒），检查周期必须是它的整数倍 */
  tickMs: number;
  submitting: boolean;
  /** 已保存检查项的通知覆盖摘要；新增/复制新建时为 null（保存后才有事件码与消息） */
  notifySummary?: {
    tone: 'default' | 'danger' | 'warn' | 'muted';
    text: string;
    href: string;
  } | null;
  onCancel: () => void;
  onSubmit: (values: CheckItemFormValues) => void;
}) {
  const [form] = Form.useForm<CheckItemFormValues>();
  const [activeStep, setActiveStep] = useState<StepKey>('basic');
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<DccCheckTestVo | null>(null);
  /** 最近一次成功试跑时的配置指纹，与 testKeyOf 比对判断是否失效 */
  const [testedKey, setTestedKey] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [editorEpoch, setEditorEpoch] = useState(0);
  const [editorReady, setEditorReady] = useState(false);
  const [editorMounted, setEditorMounted] = useState(false);
  const [editorInit, setEditorInit] = useState<{
    mainQuery: QueryModel | null;
    expectedQuery: QueryModel | null;
  }>({ mainQuery: null, expectedQuery: null });
  const mainEditorRef = useRef<QueryEditorHandle>(null);
  const expectedEditorRef = useRef<QueryEditorHandle>(null);
  /** 最后一次已应用（或打开时可等价恢复）的 AST；手写改动立即置空。 */
  const mainQueryRef = useRef<QueryModel | null>(null);
  const expectedQueryRef = useRef<QueryModel | null>(null);
  const expectedSqlRef = useRef('');
  /** 打开时已保存的执行配置；用于判断基本信息页是否真的只改了名称/分组/备注。 */
  const savedExecutionRef = useRef<ExecutionSnapshot | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const tickSec = Math.max(1, Math.round(tickMs / 1000));
  /** 保存后的启用状态：新增默认启用，编辑沿用原值 */
  const enabled = copyFrom ? true : (editing?.enabled ?? true);
  /** 复制新建时按新增处理：没有已保存执行快照，编码和事件身份必须重新生成。 */
  const source = copyFrom ?? editing;

  const currentIndex = STEPS.findIndex((step) => step.key === activeStep);
  const isLast = currentIndex === STEPS.length - 1;

  const datasourceId = Form.useWatch('datasourceId', form) as string | undefined;
  const expectKind = Form.useWatch('expectKind', form) as ExpectKind | undefined;
  const ruleValues = Form.useWatch('rule', form) as RuleFormValues | undefined;
  const checkSqlWatch = Form.useWatch('checkSql', form) as string | undefined;
  const expectSqlWatch = Form.useWatch(['rule', 'expectSql'], form) as string | undefined;
  const sampleLimitWatch = Form.useWatch('sampleLimit', form) as number | undefined;
  const timeoutMsWatch = Form.useWatch('timeoutMs', form) as number | undefined;
  const intervalMsWatch = Form.useWatch('intervalMs', form) as number | undefined;
  const severityWatch = Form.useWatch('severity', form) as number | undefined;
  const scalarOp = Form.useWatch(['rule', 'scalarOp'], form) as CompareOp | undefined;
  const timeFormat = Form.useWatch(['rule', 'timeFormat'], form) as TimeFormat | undefined;

  // 供界面提示用：当前表单值对应的指纹，与最近一次成功试跑的指纹是否一致
  const testPassed =
    testedKey !== null &&
    testedKey ===
      testKeyOf({
        datasourceId,
        checkSql: checkSqlWatch,
        expectKind,
        rule: ruleValues,
        sampleLimit: sampleLimitWatch,
        timeoutMs: timeoutMsWatch,
        intervalMs: intervalMsWatch,
        severity: severityWatch,
      });
  const testStale = !!testResult && testedKey !== null && !testPassed;

  const invalidateTest = () => {
    setTestResult(null);
    setTestedKey(null);
  };

  const changeKind = (kind: ExpectKind) => {
    form.setFieldValue('rule', defaultRule(kind));
    // 旧 AST 的 result.kind 与新判据不兼容；SQL 本身保持不变，只有再次应用
    // 图形配置才会覆盖。切回旧类型也不猜测恢复旧投影。
    mainQueryRef.current = null;
    expectedQueryRef.current = null;
    expectedSqlRef.current = '';
    setEditorInit((current) => ({ ...current, expectedQuery: null }));
    setRuleError(null);
    invalidateTest();
  };

  const handleDatasourceChange = () => {
    // QueryEditor 会清空图形草稿；外层“最后已应用 AST”也必须立即失效，
    // 即使用户随后回到基本信息步直接保存，也不能留下旧数据源的快照。
    mainQueryRef.current = null;
    expectedQueryRef.current = null;
    form.setFieldValue('queryBuilderJson', null);
    invalidateTest();
  };

  const handleMainApply = (payload: {
    sql: string;
    query: QueryModel;
    timeFormat?: TimeFormat;
  }) => {
    const previousSql = form.getFieldValue<string>('checkSql') ?? '';
    const previousTimeFormat = form.getFieldValue(['rule', 'timeFormat']) as
      | TimeFormat
      | undefined;
    form.setFieldValue('checkSql', payload.sql);
    if (payload.timeFormat) {
      form.setFieldValue(['rule', 'timeFormat'], payload.timeFormat);
    }
    mainQueryRef.current = payload.query;
    if (
      previousSql !== payload.sql ||
      (!!payload.timeFormat && previousTimeFormat !== payload.timeFormat)
    ) {
      invalidateTest();
    }
  };

  const handleExpectedApply = (payload: { sql: string; query: QueryModel }) => {
    const previousSql = form.getFieldValue<string>(['rule', 'expectSql']) ?? expectedSqlRef.current;
    form.setFieldValue(['rule', 'expectSql'], payload.sql);
    expectedSqlRef.current = payload.sql;
    expectedQueryRef.current = payload.query;
    if (previousSql !== payload.sql) invalidateTest();
  };

  /** 离开取数步、保存和试跑前调用：图形未应用时先应用，绝不用旧 SQL 冒充草稿。 */
  const ensureMainApplied = (): boolean => {
    const mode = mainEditorRef.current?.getMode() ?? 'sql';
    const currentSql = form.getFieldValue<string>('checkSql') ?? '';
    if (mode === 'visual') {
      const payload = mainEditorRef.current?.apply() ?? null;
      if (!payload) {
        const reason = mainEditorRef.current?.getError();
        setActiveStep('query');
        setRuleError(reason ? `取数查询还不能应用：${reason}` : '请先补全取数查询或填写检查 SQL');
        return false;
      }
      handleMainApply(payload);
      return true;
    }
    if (!currentSql.trim()) {
      setActiveStep('query');
      setRuleError('先填写或应用检查 SQL');
      return false;
    }
    return true;
  };

  /** rowset 期望侧位于判定步；保存/试跑前与主查询使用同一套应用门禁。 */
  const ensureExpectedApplied = (kind: ExpectKind): boolean => {
    if (kind !== 4) return true;
    const mode = expectedEditorRef.current?.getMode() ?? 'sql';
    const currentSql =
      form.getFieldValue<string>(['rule', 'expectSql']) ?? expectedSqlRef.current ?? '';
    if (mode === 'visual') {
      const payload = expectedEditorRef.current?.apply() ?? null;
      if (!payload) {
        const reason = expectedEditorRef.current?.getError();
        setActiveStep('judge');
        setRuleError(
          reason ? `期望 key 集合查询还不能应用：${reason}` : '请补全期望 key 集合 SQL',
        );
        return false;
      }
      handleExpectedApply(payload);
      return true;
    }
    if (!String(currentSql).trim()) {
      setActiveStep('judge');
      setRuleError('结果集一致必须填写或应用期望 key 集合 SQL');
      return false;
    }
    return true;
  };

  const ensureForSave = (kind: ExpectKind): boolean => {
    const current = executionSnapshotOf(form.getFieldsValue());
    const onlyBasicChanged =
      activeStep === 'basic' &&
      !!editing && !copyFrom &&
      !!savedExecutionRef.current &&
      savedExecutionRef.current.testKey === current.testKey &&
      savedExecutionRef.current.intervalMs === current.intervalMs &&
      savedExecutionRef.current.severity === current.severity;
    // 只有已保存记录的纯基本信息修改可以跳过查询应用。新增、执行配置变化、
    // 周期/级别变化，或存在未应用图形草稿时都必须走完整门禁。
    const shouldCheckMain = !onlyBasicChanged;
    if (shouldCheckMain && !ensureMainApplied()) return false;
    const shouldCheckExpected = kind === 4 && !onlyBasicChanged;
    if (shouldCheckExpected && !ensureExpectedApplied(kind)) return false;
    return true;
  };

  const submitWithAppliedQueries = () => {
    const kind = (form.getFieldValue('expectKind') ?? 0) as ExpectKind;
    if (!ensureForSave(kind)) return;
    // 先应用再 submit，避免隐藏 checkSql/expectSql 的 required 校验在 onFinish
    // 之前拦截，导致图形编辑器没有机会把合法草稿写入表单。
    form.submit();
  };

  const collectQueryBuilderJson = (
    kind: ExpectKind,
  ): { json: string | null; error: string | null } => {
    const mainQuery = mainQueryRef.current;
    if (!mainQuery) {
      form.setFieldValue('queryBuilderJson', null);
      return { json: null, error: null };
    }
    try {
      const expectedSql =
        kind === 4
          ? expectedQueryRef.current
            ? null
            : (form.getFieldValue<string>(['rule', 'expectSql']) ?? expectedSqlRef.current ?? '')
          : undefined;
      const json = serializeSnapshot(mainQuery, {
        expected: kind === 4 ? (expectedQueryRef.current ?? null) : undefined,
        expectedSql: kind === 4 ? expectedSql : undefined,
      });
      if (json.length > 20000) {
        return {
          json: null,
          error: `图形快照有 ${json.length} 个字符，超过 20000 上限；请精简条件、JOIN 或返回列后再保存。`,
        };
      }
      form.setFieldValue('queryBuilderJson', json);
      return { json, error: null };
    } catch (error) {
      return {
        json: null,
        error: `图形快照无法保存：${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  const kindField = (
    <div className="dcc-kind-field">
      <Form.Item
        name="expectKind"
        label="SQL 返回形式"
        rules={[{ required: true }]}
        extra="先确定数据范围，再选择如何使用这份结果；具体正常 / 异常阈值在「判定条件」里设置。"
      >
        <Select
          options={EXPECT_KIND_OPTIONS}
          onChange={(value: number) => changeKind(value as ExpectKind)}
        />
      </Form.Item>
      {expectKind !== undefined && (
        <Alert
          type="info"
          showIcon
          className="dcc-form-note"
          message="这个返回形式对 SQL 的要求"
          description={EXPECT_KIND_DESC[expectKind]}
        />
      )}
    </div>
  );

  // 已停用的数据源只在“这个检查项当前就引用它”时保留，方便编辑时显示原值；
  // 其余一律不出现在候选里（停用数据只在维护界面可见）。
  const datasourceOptions = datasources
    .filter((datasource) => datasource.enabled || datasource.id === editing?.datasourceId)
    .map((datasource) => ({ value: datasource.id, label: datasource.name }));

  // 不用 afterOpenChange：弹窗动画被节流时它会迟迟不触发，表单就带着空值显示。
  useEffect(() => {
    if (!open) return;
    setActiveStep('basic');
    setRuleError(null);
    setParseError(null);
    setTestResult(null);
    setTestedKey(null);
    setEditorReady(false);
    setEditorMounted(false);

    const sourceItem = copyFrom ?? editing;
    const kind = sourceItem?.expectKind ?? 0;
    const parsedRule = sourceItem
      ? parseExpectJson(kind, sourceItem.expectJson)
      : { rule: defaultRule(kind), error: undefined };
    const savedExpectedSql = parsedRule.rule.expectSql ?? '';
    let restoredMain: QueryModel | null = null;
    let restoredExpected: QueryModel | null = null;

    if (sourceItem?.queryBuilderJson) {
      const snapshot = deserializeSnapshot(sourceItem.queryBuilderJson);
      if (snapshot.ok) {
        if (
          snapshot.query.expectKind === kind &&
          validate(snapshot.query).valid
        ) {
          restoredMain = snapshot.query;
        }
        if (
          kind === 4 &&
          snapshot.snapshot.expected &&
          snapshot.snapshot.expected.expectKind === 4 &&
          validate(snapshot.snapshot.expected).valid
        ) {
          restoredExpected = snapshot.snapshot.expected;
        }
      }
    }

    // 没有可用快照时只做保守回填；不支持就保持 null，由 QueryEditor 进入
    // 手写模式并解释原因，绝不清空或猜测改写原 SQL。
    if (!restoredMain && sourceItem?.checkSql.trim()) {
      const datasourceKind = datasources.find((item) => item.id === sourceItem.datasourceId)?.kind;
      if (datasourceKind !== undefined) {
        const parsedSql = parseLegacySql(sourceItem.checkSql, datasourceKind, kind);
        if (parsedSql.status === 'supported') restoredMain = parsedSql.query;
      }
    }
    if (!restoredExpected && sourceItem && kind === 4 && savedExpectedSql.trim()) {
      const datasourceKind = datasources.find((item) => item.id === sourceItem.datasourceId)?.kind;
      if (datasourceKind !== undefined) {
        const parsedSql = parseLegacySql(savedExpectedSql, datasourceKind, 4);
        if (parsedSql.status === 'supported') restoredExpected = parsedSql.query;
      }
    }

    mainQueryRef.current = restoredMain;
    expectedQueryRef.current = restoredExpected;
    expectedSqlRef.current = savedExpectedSql;
    setEditorInit({ mainQuery: restoredMain, expectedQuery: restoredExpected });
    setEditorEpoch((value) => value + 1);

    if (sourceItem) {
      setParseError(parsedRule.error ?? null);
      form.setFieldsValue({
        code: copyFrom ? '' : sourceItem.code,
        name: copyFrom ? `${sourceItem.name} - 副本`.slice(0, 50) : sourceItem.name,
        groupId: sourceItem.groupId ?? null,
        datasourceId: sourceItem.datasourceId,
        checkSql: sourceItem.checkSql,
        expectKind: kind,
        rule: parsedRule.rule,
        sampleLimit: sourceItem.sampleLimit,
        severity: sourceItem.severity,
        intervalMs: Number(sourceItem.intervalMs),
        timeoutMs: Number(sourceItem.timeoutMs),
        remark: copyFrom ? '' : (sourceItem.remark ?? ''),
        queryBuilderJson: sourceItem.queryBuilderJson ?? null,
      });
    } else {
      form.setFieldsValue({
        code: '',
        name: '',
        groupId: null,
        datasourceId: datasources[0]?.id ?? '',
        checkSql: '',
        expectKind: 0,
        rule: defaultRule(0),
        sampleLimit: 20,
        severity: 2,
        intervalMs: tickMs * 10,
        timeoutMs: 10000,
        remark: '',
        queryBuilderJson: null,
      });
    }
    // form.setFieldsValue 后再挂载编辑器，避免子组件先看到默认 datasource/kind，
    // 把首次回填误判为“数据源已切换”或“快照类型不匹配”。
    setEditorReady(true);
    savedExecutionRef.current = editing && !copyFrom
      ? executionSnapshotOf({
          datasourceId: editing.datasourceId,
          checkSql: editing.checkSql,
          expectKind: editing.expectKind,
          rule: parsedRule.rule,
          sampleLimit: editing.sampleLimit,
          timeoutMs: Number(editing.timeoutMs),
          intervalMs: Number(editing.intervalMs),
          severity: editing.severity,
        })
      : null;
    // 只在打开/切换编辑/复制对象时初始化，数据源异步加载不应该覆盖用户输入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing, copyFrom, tickMs, form]);

  // useWatch 可能比 setFieldsValue 晚一个渲染批次。等首帧值与当前编辑记录一致
  // 后再挂载编辑器；挂载后不再因用户切换 kind/datasource 而卸载。
  useEffect(() => {
    if (!editorReady || editorMounted) return;
    const expectedDatasource = source?.datasourceId ?? datasources[0]?.id ?? '';
    const expectedKind = source?.expectKind ?? 0;
    if ((datasourceId ?? '') === expectedDatasource && expectKind === expectedKind) {
      setEditorMounted(true);
    }
  }, [editorReady, editorMounted, source, datasources, datasourceId, expectKind]);

  // 当前 kit Modal 的正文没有业务类；只给本表单所在对话框补布局作用域，
  // 关闭时移除，不改公共 Modal，也不影响其它弹窗。
  useEffect(() => {
    if (!open) return;
    const form = bodyRef.current?.closest('form');
    const dialog = form?.closest('[role="dialog"]');
    const dialogBody = form?.parentElement;
    const overlay = dialog?.parentElement;
    if (!(dialog instanceof HTMLElement) || !(dialogBody instanceof HTMLElement)) return;
    dialog.classList.add('dcc-check-item-dialog');
    dialogBody.classList.add('dcc-check-item-dialog-body');
    if (overlay instanceof HTMLElement) overlay.classList.add('dcc-check-item-overlay');
    return () => {
      dialog.classList.remove('dcc-check-item-dialog');
      dialogBody.classList.remove('dcc-check-item-dialog-body');
      if (overlay instanceof HTMLElement) overlay.classList.remove('dcc-check-item-overlay');
    };
  }, [open]);

  // 切换步骤后只重置统一内容滚动区；头部、步骤条和底部按钮栏保持不动。
  useEffect(() => {
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
  }, [activeStep]);

  /** 只校验当前步骤：合格才能往前走，不合格停在原地 */
  const validateStep = async (step: StepKey): Promise<boolean> => {
    try {
      if (step === 'basic') {
        await form.validateFields(['code', 'name', 'groupId', 'remark']);
        return true;
      }
      if (step === 'query') {
        const values = form.getFieldsValue();
        if (!values.datasourceId) {
          setRuleError('先选择数据源');
          return false;
        }
        if (!ensureMainApplied()) return false;
        await form.validateFields(['datasourceId', 'checkSql', 'expectKind']);
        setRuleError(null);
        return true;
      }
      if (step === 'judge') {
        const values = form.getFieldsValue();
        const kind = (values.expectKind ?? 0) as ExpectKind;
        if (!ensureExpectedApplied(kind)) return false;
        // 判据为「不应存在」时没有挂载任何 rule.* 字段，getFieldsValue 不会返回 rule
        const error = validateRule(kind, values.rule ?? {});
        if (error) {
          setRuleError(error);
          return false;
        }
        setRuleError(null);
        return true;
      }
      await form.validateFields(['intervalMs', 'timeoutMs', 'severity', 'sampleLimit']);
      return true;
    } catch (error) {
      // 当前步里第一个不合格的字段滚进视野，否则错误提示可能在折叠区域外
      const first = (error as { errorFields?: { name: (string | number)[] }[] }).errorFields?.[0]?.name;
      if (first) {
        window.setTimeout(() => {
          form.scrollToField(first, { behavior: 'smooth', block: 'center' });
        }, 60);
      }
      return false;
    }
  };

  const goNext = async () => {
    if (!(await validateStep(activeStep))) return;
    const next = STEPS[currentIndex + 1];
    if (next) setActiveStep(next.key);
  };

  /** 点顶部步骤：往前随便跳，往后跳要逐级校验，不能绕过中间未填的步骤 */
  const goToStep = (index: number) => {
    const target = STEPS[index];
    if (!target) return;
    if (index <= currentIndex) {
      setActiveStep(target.key);
      return;
    }
    void (async () => {
      for (let i = currentIndex; i < index; i += 1) {
        if (!(await validateStep(STEPS[i].key))) {
          setActiveStep(STEPS[i].key);
          return;
        }
      }
      setActiveStep(target.key);
    })();
  };

  const finish = (values: CheckItemFormValues) => {
    const kind = (values.expectKind ?? 0) as ExpectKind;
    if (!ensureForSave(kind)) return;
    const latestValues = form.getFieldsValue();
    const latestRule = latestValues.rule ?? values.rule ?? {};
    // 同上：kind=0 时 rule 不在表单值里，补成空对象再校验与提交
    const rule = latestRule;
    const error = validateRule(kind, rule);
    if (error) {
      setRuleError(error);
      setActiveStep('judge');
      return;
    }
    const snapshot = collectQueryBuilderJson(kind);
    if (snapshot.error) {
      setRuleError(snapshot.error);
      setActiveStep('query');
      return;
    }
    values = { ...values, ...latestValues, rule, queryBuilderJson: snapshot.json };
    // 启用门禁：基本信息页只落标识与备注，允许不试跑先存；其它步骤保存时，
    // 启用中的检查项必须有一次对当前配置有效的试跑，否则存完就按周期开跑。
    const currentExecution = executionSnapshotOf(values);
    const onlyBasicChanged =
      activeStep === 'basic' &&
      !!editing && !copyFrom &&
      !!savedExecutionRef.current &&
      savedExecutionRef.current.testKey === currentExecution.testKey &&
      savedExecutionRef.current.intervalMs === currentExecution.intervalMs &&
      savedExecutionRef.current.severity === currentExecution.severity;
    if (!onlyBasicChanged && enabled) {
      const backToTest = (message: string) => {
        setRuleError(message);
        setActiveStep('judge');
      };
      if (testedKey === null) {
        backToTest(
          testResult?.errorMsg
            ? '试跑没有通过：先按上面的错误提示改好 SQL 或判据，重新试跑成功后才能保存。'
            : '启用状态下保存前必须先试跑：点下面的「试跑当前配置」，确认 SQL 能执行、结果符合预期后再保存。',
        );
        return;
      }
      if (testedKey !== testKeyOf(values)) {
        backToTest('取数、判据或单次超时改过了，上一次试跑已不代表当前配置，请重新试跑后再保存。');
        return;
      }
    }
    setRuleError(null);
    onSubmit({ ...values, rule });
  };

  const runDraftTest = async () => {
    const initialValues = form.getFieldsValue();
    const initialKind = (initialValues.expectKind ?? 0) as ExpectKind;
    if (!initialValues.datasourceId) {
      setActiveStep('query');
      setRuleError('先在第 2 步选择数据源');
      return;
    }
    // 先应用两侧图形草稿，再读取实际请求值；失败时绝不继续发试跑请求。
    if (!ensureMainApplied() || !ensureExpectedApplied(initialKind)) return;
    const values = form.getFieldsValue();
    const kind = (values.expectKind ?? initialKind) as ExpectKind;
    const error = validateRule(kind, values.rule ?? {});
    if (error) {
      setRuleError(error);
      return;
    }
    setRuleError(null);
    setTesting(true);
    setTestResult(null);
    const key = testKeyOf(values);
    try {
      const result = await checkItemApi.testDraft({
        datasourceId: values.datasourceId,
        checkSql: values.checkSql.trim(),
        expectKind: kind,
        expectJson: buildExpectJson(kind, values.rule ?? {}),
        sampleLimit: values.sampleLimit ?? 20,
        timeoutMs: Number(values.timeoutMs ?? 10000),
      });
      setTestResult(result);
      // 执行失败（SQL 报错、连不上库）不算「试跑过」，否则等于用失败结果放行保存
      setTestedKey(result.errorMsg ? null : key);
    } catch (err) {
      setTestedKey(null);
      setRuleError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <Modal
      open={open}
      width="w-full max-w-[920px]"
      title={copyFrom ? `复制新建 · 源规则：${copyFrom.name}` : editing ? `编辑检查项 · ${editing.name}` : '新增检查项'}
      destroyOnHidden
      onCancel={onCancel}
      footer={
        <div className="dcc-wizard-footer">
          <Button onClick={onCancel}>取消</Button>
          <Space size={16}>
            <Typography.Text type="secondary">
              第 {currentIndex + 1} / {STEPS.length} 步 · {STEPS[currentIndex].title}
            </Typography.Text>
            <Button
              disabled={currentIndex === 0}
              onClick={() => setActiveStep(STEPS[currentIndex - 1].key)}
            >
              上一步
            </Button>
            {!isLast && (
              <Button type="primary" onClick={() => void goNext()}>
                下一步
              </Button>
            )}
            {/* 任意一步都能保存：不必先走完四步，也不用回最后一步 */}
            <Button
              type="primary"
              ghost={!isLast}
              loading={submitting}
              onClick={submitWithAppliedQueries}
            >
              保存
            </Button>
          </Space>
        </div>
      }
    >
      <Form
        form={form}
        className="dcc-check-item-form flex min-h-0 flex-1 flex-col"
        layout="vertical"
        onFinish={finish}
        onFinishFailed={({ errorFields }) => {
          const first = errorFields[0]?.name;
          const key = String(Array.isArray(first) ? first[0] : (first ?? ''));
          const step = STEP_OF_FIELD[key];
          if (!step) return;
          setActiveStep(step);
          // 等步骤切过去再滚动，否则隐藏字段滚不动
          window.setTimeout(() => {
            if (first) form.scrollToField(first, { behavior: 'smooth', block: 'center' });
          }, 80);
        }}
        requiredMark="optional"
      >
        <Steps
          type="navigation"
          current={currentIndex}
          onChange={goToStep}
          items={STEPS.map((step) => ({ title: step.title }))}
          className="dcc-wizard-steps"
        />

        <div ref={bodyRef} className="dcc-wizard-body min-h-0 flex-1 overflow-y-auto">
          {ruleError && activeStep !== 'basic' && (
            <Alert
              type="warning"
              showIcon
              className="dcc-form-note"
              message="还不能保存"
              description={ruleError}
            />
          )}

          <div hidden={activeStep !== 'basic'}>
            <Typography.Paragraph type="secondary" style={{ marginTop: 0 }}>
              编码是报警指纹，同一编码在报警中心只保留一条进行中的报警；分组只用于列表归类。
            </Typography.Paragraph>
            {(!editing || copyFrom) && !testPassed && (
              <Alert
                type="info"
                showIcon
                className="dcc-form-note"
                message="名称、分组和备注可以先保存"
                description="新增检查项或修改取数、判据、周期、级别、超时后，仍须应用查询并试跑当前配置，才能保存启用中的规则。"
              />
            )}
            <Row gutter={12}>
              <Col span={12}>
                <Form.Item
                  name="code"
                  label="编码（报警指纹）"
                  rules={[{ required: true, message: '报警指纹用它，必须全局唯一' }]}
                  extra={copyFrom ? '复制新建需要填写新的唯一编码；保存后会生成独立报警事件码。' : '改动它等于换一条报警，所以编辑时锁定。'}
                >
                  <Input maxLength={50} disabled={!!editing && !copyFrom} placeholder="如 order-no-status" />
                </Form.Item>
              </Col>
              <Col span={12}>
                <Form.Item
                  name="name"
                  label="名称（报警事件名称）"
                  rules={[{ required: true, message: '报警中心里的事件名称就用它，必须全局唯一' }]}
                  extra="报警中心与消息中心看到的事件名称就是它：不超过 50 字，且不能与其它检查项重名。"
                >
                  <Input maxLength={50} placeholder="如 订单状态为空" />
                </Form.Item>
              </Col>
            </Row>
            {editing && !copyFrom && (
              <div style={{ marginBottom: 16 }}>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  报警事件码
                </Typography.Text>
                <div>
                  <Typography.Text className="dcc-mono" copyable={{ text: editing.eventCode }}>
                    {editing.eventCode}
                  </Typography.Text>
                </div>
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  报警策略按这个码逐项配置「持续多久才报警」；报警只在数据恢复正常或巡检终止时结束，不按窗口到期销警。保存后自动生成，不能修改。
                </Typography.Text>
              </div>
            )}
            <Row gutter={12}>
              <Col span={12}>
                <Form.Item
                  name="groupId"
                  label="分组"
                  extra="从树形分组里选；留空归入未分组。要新建分组去「分组」页。"
                >
                  <TreeSelect
                    allowClear
                    showSearch
                    treeDefaultExpandAll
                    treeNodeFilterProp="title"
                    treeData={toGroupTreeData(groupTree)}
                    placeholder="未分组"
                  />
                </Form.Item>
              </Col>
            </Row>
            <Form.Item name="remark" label="备注">
              <Input.TextArea rows={3} maxLength={200} showCount />
            </Form.Item>
          </div>

          <div hidden={activeStep !== 'query'}>
            <Typography.Title level={5} style={{ marginTop: 0 }}>
              检查哪些数据
            </Typography.Title>
            <Typography.Paragraph type="secondary">
              选择只读数据源，再用可视化过滤或手写 SQL 得到本次要检查的结果。
            </Typography.Paragraph>
            {parseError && (
              <Alert
                type="warning"
                showIcon
                className="dcc-form-note"
                message="原判据参数无法识别"
                description={`${parseError}。下面显示的是默认值，保存后会按新配置覆盖。`}
              />
            )}

            <Form.Item
              name="datasourceId"
              label="数据源"
              rules={[{ required: true, message: '先选择数据源' }]}
            >
              <Select
                showSearch
                options={datasourceOptions}
                placeholder="选择只读数据源"
                onChange={handleDatasourceChange}
              />
            </Form.Item>

            <div className="dcc-qe-kind-field">{kindField}</div>

            {/* 隐藏注册仍负责 required 校验和表单值；真正的 SQL 编辑在 QueryEditor。 */}
            <Form.Item name="checkSql" hidden rules={[{ required: true, message: '必须填写或应用检查 SQL' }]}>
              <Input />
            </Form.Item>
            <Form.Item name="queryBuilderJson" hidden>
              <Input />
            </Form.Item>

            {editorMounted && (
            <QueryEditor
              key={`main-${copyFrom ? `copy-${copyFrom.id}` : (editing?.id ?? 'new')}-${editorEpoch}`}
              ref={mainEditorRef}
              datasources={datasources}
              datasourceId={datasourceId ?? ''}
              expectKind={(expectKind ?? 0) as ExpectKind}
              sql={checkSqlWatch ?? ''}
              initialQuery={editorInit.mainQuery}
              resetKey={`${copyFrom ? `copy-${copyFrom.id}` : (editing?.id ?? 'new')}:main:${editorEpoch}`}
              timeFormat={timeFormat}
              onApply={handleMainApply}
              onManualSqlChange={(nextSql) => {
                form.setFieldValue('checkSql', nextSql);
                // 手写内容直接成为执行 SQL；旧图形快照不能继续与它关联。
                mainQueryRef.current = null;
                form.setFieldValue('queryBuilderJson', null);
                invalidateTest();
              }}
            />
            )}
          </div>

          <div hidden={activeStep !== 'judge'}>
            <Typography.Title level={5} style={{ marginTop: 0 }}>
              异常判定条件
            </Typography.Title>
            <Typography.Paragraph type="secondary">
              定义查询结果满足什么条件时正常，避免只看字段名猜测边界方向。
            </Typography.Paragraph>

            {expectKind === 0 && (
              <Alert
                type="success"
                showIcon
                className="dcc-form-note"
                message="这种检查不需要额外阈值"
                description="请确保上一步的 SQL 只返回异常数据；返回的每一行都会作为命中记录参与判定。"
              />
            )}

            {expectKind === 1 && (
              <Row gutter={12}>
                <Col span={12}>
                  <Form.Item
                    name={['rule', 'countMin']}
                    label="正常计数下限（含）"
                    extra="不填表示不限制最小值；低于下限判异常"
                  >
                    <InputNumber min={0} precision={0} style={{ width: '100%' }} placeholder="如 0" />
                  </Form.Item>
                </Col>
                <Col span={12}>
                  <Form.Item
                    name={['rule', 'countMax']}
                    label="正常计数上限（含）"
                    extra="不填表示不限制最大值；高于上限判异常"
                  >
                    <InputNumber min={0} precision={0} style={{ width: '100%' }} placeholder="如 100" />
                  </Form.Item>
                </Col>
              </Row>
            )}

            {expectKind === 2 && (
              <Row gutter={12}>
                <Col span={8}>
                  <Form.Item name={['rule', 'scalarOp']} label="正常条件">
                    <Select
                      options={COMPARE_OP_OPTIONS}
                      onChange={(value: CompareOp) => {
                        if (value !== 'eq' && value !== 'ne') {
                          form.setFieldValue(['rule', 'scalarValueType'], 'number');
                        }
                        setRuleError(null);
                      }}
                    />
                  </Form.Item>
                </Col>
                <Col span={8}>
                  <Form.Item
                    name={['rule', 'scalarValueType']}
                    label="比较类型"
                    extra="大于 / 小于 / 区间只能按数字比较"
                  >
                    <Select
                      options={VALUE_TYPE_OPTIONS}
                      disabled={scalarOp !== undefined && scalarOp !== 'eq' && scalarOp !== 'ne'}
                    />
                  </Form.Item>
                </Col>
                <Col span={8}>
                  {scalarOp === 'between' ? (
                    <Form.Item label="正常区间（含端点）" required>
                      <Space.Compact style={{ width: '100%' }}>
                        <Form.Item name={['rule', 'scalarMin']} noStyle>
                          <Input placeholder="最小值，可留空" />
                        </Form.Item>
                        <Form.Item name={['rule', 'scalarMax']} noStyle>
                          <Input placeholder="最大值，可留空" />
                        </Form.Item>
                      </Space.Compact>
                    </Form.Item>
                  ) : (
                    <Form.Item name={['rule', 'scalarValue']} label="比较值">
                      <Input placeholder={scalarOp === 'eq' ? '如 0 / true / OK' : '如 DONE'} />
                    </Form.Item>
                  )}
                </Col>
              </Row>
            )}

            {expectKind === 3 && (
              <Row gutter={12}>
                <Col span={8}>
                  <Form.Item
                    name={['rule', 'maxAge']}
                    label="允许的最大数据年龄"
                    rules={[{ required: true, message: '必须大于 0' }]}
                  >
                    <InputNumber min={1} precision={0} style={{ width: '100%' }} />
                  </Form.Item>
                </Col>
                <Col span={8}>
                  <Form.Item name={['rule', 'maxAgeUnit']} label="年龄单位">
                    <Select options={AGE_UNITS} />
                  </Form.Item>
                </Col>
                <Col span={8}>
                  <Form.Item
                    name={['rule', 'timeFormat']}
                    label="SQL 返回的时间单位"
                    extra="手写 SQL 必须与此一致；使用图形 SQL 时会自动同步"
                  >
                    <Select options={TIME_FORMAT_OPTIONS} />
                  </Form.Item>
                </Col>
              </Row>
            )}

            {expectKind === 4 && (
              <div className="dcc-qe-expected">
                <div className="dcc-qe-expected-heading">
                  <Typography.Text strong>期望的 key 集合</Typography.Text>
                  <Typography.Text type="secondary">
                    与上一步实际集合对比：只接受一列文本 key，缺失和多余都算异常。
                  </Typography.Text>
                </div>
                <Form.Item
                  name={['rule', 'expectSql']}
                  hidden
                  rules={[{ required: true, message: '必须填写或应用对比 SQL' }]}
                >
                  <Input />
                </Form.Item>
                {editorMounted && <QueryEditor
                  key={`expected-${copyFrom ? `copy-${copyFrom.id}` : (editing?.id ?? 'new')}-${editorEpoch}`}
                  ref={expectedEditorRef}
                  datasources={datasources}
                  datasourceId={datasourceId ?? ''}
                  expectKind={4}
                  sql={expectSqlWatch ?? expectedSqlRef.current}
                  initialQuery={editorInit.expectedQuery}
                  resetKey={`${copyFrom ? `copy-${copyFrom.id}` : (editing?.id ?? 'new')}:expected:${editorEpoch}`}
                  compact
                  onApply={handleExpectedApply}
                  onManualSqlChange={(nextSql) => {
                    form.setFieldValue(['rule', 'expectSql'], nextSql);
                    expectedSqlRef.current = nextSql;
                    expectedQueryRef.current = null;
                    invalidateTest();
                  }}
                />}
              </div>
            )}

            <Alert
              className="dcc-rule-summary"
              type={ruleError ? 'warning' : 'info'}
              showIcon
              message="判定口径"
              description={describeRule((expectKind ?? 0) as ExpectKind, ruleValues)}
            />

            <Divider titlePlacement="left" plain>
              试跑确认
            </Divider>
            <Space wrap>
              <Button icon={<PlayCircle />} loading={testing} onClick={() => void runDraftTest()}>
                试跑当前配置
              </Button>
              <Typography.Text type="secondary">
                {enabled
                  ? '不落库、不改状态、不报警。启用状态下从其它步骤保存前，必须先有一次针对当前配置的试跑。'
                  : '不落库、不改状态、不报警。这条检查项当前是停用状态，不试跑也能保存。'}
              </Typography.Text>
            </Space>

            {testStale && (
              <Alert
                type="warning"
                showIcon
                className="dcc-form-note"
                style={{ marginTop: 12 }}
                message="上面的试跑结果已失效"
                description="取数、判据或单次超时改过了，旧结果不代表当前配置；重新试跑一次才能保存。"
              />
            )}

            {testResult && (
              <div className="dcc-qe-test-result">
                <TestResultPanel
                  result={testResult}
                  expectKind={(expectKind ?? 0) as ExpectKind}
                  rule={ruleValues}
                />
              </div>
            )}
          </div>

          <div hidden={activeStep !== 'schedule'}>
            <Alert
              type="info"
              showIcon
              className="dcc-form-note"
              message={`jobx 全局计划每 ${tickSec} 秒扫一次「到点」的检查项，检查周期只能是 ${tickSec} 秒的整数倍。`}
              description={`按 ${tickSec} 秒、${tickSec * 2} 秒、${tickSec * 3} 秒这样填；填其他值实际会被推到下一个 tick，所以在界面上直接拦掉。`}
            />
            <Typography.Title level={5}>执行周期与超时</Typography.Title>
            <Row gutter={12}>
              <Col span={12}>
                <Form.Item
                  name="intervalMs"
                  label={`检查周期（毫秒，${tickSec} 秒的倍数）`}
                  rules={[
                    { required: true },
                    {
                      validator: (_, value) =>
                        typeof value === 'number' && value > 0 && value % tickMs === 0
                          ? Promise.resolve()
                          : Promise.reject(new Error(`必须是 ${tickSec} 秒的整数倍`)),
                    },
                  ]}
                >
                  <InputNumber
                    min={tickMs}
                    max={86400000}
                    step={tickMs}
                    style={{ width: '100%' }}
                    addonAfter="毫秒"
                  />
                </Form.Item>
              </Col>
              <Col span={12}>
                <Form.Item
                  name="timeoutMs"
                  label="单次超时（毫秒）"
                  rules={[{ required: true }]}
                  extra="试跑也用这个超时；改动它会让之前的试跑结果失效"
                >
                  <InputNumber min={100} max={60000} step={100} style={{ width: '100%' }} />
                </Form.Item>
              </Col>
            </Row>

            <Typography.Title level={5}>报警级别与样本</Typography.Title>
            <Row gutter={12}>
              <Col span={12}>
                <Form.Item
                  name="severity"
                  label="严重程度"
                  rules={[{ required: true }]}
                  extra="决定报警级别：一般/较重/严重/紧急；接收目标在「通知设置」页统一维护"
                >
                  <Select options={SEVERITY_OPTIONS} />
                </Form.Item>
              </Col>
              <Col span={12}>
                <Form.Item
                  name="sampleLimit"
                  label="报警样本最多保留行数"
                  rules={[{ required: true, message: '请填写 1～200 行' }]}
                  extra="只限制样本中展示的明细或差异条数；不改变检查 SQL、结果行数与异常判定。默认 20，最大 200。"
                >
                  <InputNumber
                    min={1}
                    max={200}
                    precision={0}
                    style={{ width: '100%' }}
                    suffix="行"
                  />
                </Form.Item>
              </Col>
            </Row>

            <div className="mt-3 rounded-lg border border-line bg-sunken/50 px-3 py-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-ink-soft">通知接收人</div>
                  {notifySummary ? (
                    <>
                      <div
                        className={
                          notifySummary.tone === 'danger'
                            ? 'mt-0.5 text-[12px] text-danger'
                            : notifySummary.tone === 'warn'
                              ? 'mt-0.5 text-[12px] text-warn'
                              : notifySummary.tone === 'muted'
                                ? 'mt-0.5 text-[12px] text-muted'
                                : 'mt-0.5 text-[12px] text-ink-soft'
                        }
                      >
                        {notifySummary.text}
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted">接收目标在「通知设置」页维护；打开会新开窗口，不影响当前表单。</div>
                    </>
                  ) : (
                    <div className="mt-0.5 text-[11.5px] leading-5 text-muted">
                      保存后到「通知设置」配置接收人；报警时按这条检查项对应的消息目标投递。
                    </div>
                  )}
                </div>
                {notifySummary ? (
                  <Button
                    size="small"
                    onClick={() => window.open(notifySummary.href, '_blank', 'noopener,noreferrer')}
                  >
                    打开通知设置
                  </Button>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      </Form>
    </Modal>
  );
}
