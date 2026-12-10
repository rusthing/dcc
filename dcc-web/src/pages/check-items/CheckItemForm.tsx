/**
 * # 检查项表单
 *
 * 「检查规则」按用户的思考顺序分三段：先选数据源、过滤数据，再设置异常判定
 * 条件，最后试跑确认。判据参数全部是结构化控件，页面不出现 `expect_json` 输入框；
 * 图形化筛选与手写 SQL 共用同一个 checkSql，生成后仍可随时切换到手写模式修改。
 *
 * 表单分三个 tab：基本信息 / 检查规则 / 执行调度。tab 只负责导航，所有字段
 * 始终挂载，避免未访问过的 tab 不参与校验。通知目标是全局配置，在独立页面维护。
 */

import {
  CodeOutlined,
  FilterOutlined,
  PlayCircleOutlined,
  SafetyCertificateOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Col,
  Descriptions,
  Form,
  Input,
  InputNumber,
  Radio,
  Row,
  Select,
  Space,
  Tabs,
  TreeSelect,
  Typography,
} from 'antd';
import { Modal } from '../../lib/federated-overlay';
import type { TreeSelectProps } from 'antd';
import { useEffect, useState, type ReactNode } from 'react';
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
import { JsonView } from '../../components/JsonView';
import { StatusTag } from '../../components/StatusTag';
import { SqlCheckBuilder } from './SqlCheckBuilder';
import {
  AGE_UNITS,
  buildExpectJson,
  defaultRule,
  describeRule,
  parseExpectJson,
  validateRule,
  type RuleFormValues,
} from './rule';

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
}

type TabKey = 'basic' | 'rule' | 'schedule';

/** 规则页的任务分区：编号 + 标题只表达操作顺序，不增加额外表单层级 */
function RuleSection({
  step,
  title,
  description,
  icon,
  children,
}: {
  step: number;
  title: string;
  description: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="dcc-rule-section">
      <div className="dcc-rule-section-head">
        <span className="dcc-rule-section-icon">{icon}</span>
        <div>
          <Typography.Title level={5}>{`${step}. ${title}`}</Typography.Title>
          <Typography.Text type="secondary">{description}</Typography.Text>
        </div>
      </div>
      <div className="dcc-rule-section-body">{children}</div>
    </section>
  );
}

/** 校验失败时把用户带回出错字段所在的 tab */
const TAB_OF_FIELD: Record<string, TabKey> = {
  code: 'basic',
  name: 'basic',
  groupId: 'basic',
  remark: 'basic',
  datasourceId: 'rule',
  expectKind: 'rule',
  rule: 'rule',
  checkSql: 'rule',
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
  };
  if (!editing) return { add: base };
  return { modify: { ...base, id: editing.id } };
}

export function CheckItemFormModal({
  open,
  editing,
  datasources,
  groupTree,
  tickMs,
  submitting,
  onCancel,
  onSubmit,
}: {
  open: boolean;
  editing: DccCheckItemVo | null;
  datasources: DccDatasourceVo[];
  /** 树形分组，供 TreeSelect 选择 */
  groupTree: DccCheckGroupTreeVo[];
  /** jobx 全局扫描 tick（毫秒），检查周期必须是它的整数倍 */
  tickMs: number;
  submitting: boolean;
  onCancel: () => void;
  onSubmit: (values: CheckItemFormValues) => void;
}) {
  const [form] = Form.useForm<CheckItemFormValues>();
  const [activeTab, setActiveTab] = useState<TabKey>('basic');
  const [queryMode, setQueryMode] = useState<'builder' | 'sql'>('builder');
  const [builderVisited, setBuilderVisited] = useState(true);
  const [ruleError, setRuleError] = useState<string | null>(null);
  const [parseError, setParseError] = useState<string | null>(null);
  const [testResult, setTestResult] = useState<DccCheckTestVo | null>(null);
  const [testing, setTesting] = useState(false);
  const tickSec = Math.max(1, Math.round(tickMs / 1000));

  const datasourceId = Form.useWatch('datasourceId', form);
  const expectKind = Form.useWatch('expectKind', form) as ExpectKind | undefined;
  const ruleValues = Form.useWatch('rule', form) as RuleFormValues | undefined;
  const scalarOp = Form.useWatch(['rule', 'scalarOp'], form) as CompareOp | undefined;
  const timeFormat = Form.useWatch(['rule', 'timeFormat'], form) as TimeFormat | undefined;

  const kindField = (
    <div className="dcc-kind-field">
      <Form.Item
        name="expectKind"
        label="SQL 返回形式"
        rules={[{ required: true }]}
        extra="先确定数据范围，再选择如何使用这份结果；具体正常 / 异常阈值在下一步设置。"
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

  const datasourceOptions = datasources.map((datasource) => ({
    value: datasource.id,
    label: datasource.enabled ? datasource.name : `${datasource.name}（已停用）`,
    // 编辑中的检查项即使引用了已停用数据源也要能正常显示；新选只能选启用项
    disabled: !datasource.enabled && datasource.id !== editing?.datasourceId,
  }));

  // 不用 afterOpenChange：弹窗动画被节流时它会迟迟不触发，表单就带着空值显示。
  useEffect(() => {
    if (!open) return;
    setActiveTab('basic');
    setQueryMode(editing ? 'sql' : 'builder');
    setBuilderVisited(!editing);
    setRuleError(null);
    setParseError(null);
    setTestResult(null);
    if (editing) {
      const parsed = parseExpectJson(editing.expectKind, editing.expectJson);
      setParseError(parsed.error ?? null);
      form.setFieldsValue({
        code: editing.code,
        name: editing.name,
        groupId: editing.groupId ?? null,
        datasourceId: editing.datasourceId,
        checkSql: editing.checkSql,
        expectKind: editing.expectKind,
        rule: parsed.rule,
        sampleLimit: editing.sampleLimit,
        severity: editing.severity,
        intervalMs: Number(editing.intervalMs),
        timeoutMs: Number(editing.timeoutMs),
        remark: editing.remark ?? '',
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
      });
    }
    // 只在打开/切换编辑对象时初始化，数据源异步加载不应该覆盖用户正在填的内容
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, editing, tickMs, form]);

  const changeKind = (kind: ExpectKind) => {
    form.setFieldValue('rule', defaultRule(kind));
    setRuleError(null);
    setTestResult(null);
  };

  const finish = (values: CheckItemFormValues) => {
    const error = validateRule(values.expectKind as ExpectKind, values.rule);
    if (error) {
      setRuleError(error);
      setActiveTab('rule');
      return;
    }
    setRuleError(null);
    onSubmit(values);
  };

  const runDraftTest = async () => {
    const values = form.getFieldsValue();
    const kind = (values.expectKind ?? 0) as ExpectKind;
    if (!values.datasourceId) {
      setActiveTab('rule');
      setRuleError('先在第 1 步选择数据源');
      return;
    }
    if (!values.checkSql?.trim()) {
      setQueryMode('sql');
      setActiveTab('rule');
      setRuleError('先在第 1 步填写或生成检查 SQL');
      return;
    }
    const error = validateRule(kind, values.rule);
    if (error) {
      setRuleError(error);
      return;
    }
    setRuleError(null);
    setTesting(true);
    setTestResult(null);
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
    } catch (err) {
      setRuleError(err instanceof Error ? err.message : String(err));
    } finally {
      setTesting(false);
    }
  };

  return (
    <Modal
      open={open}
      width={920}
      title={editing ? `编辑检查项 · ${editing.name}` : '新增检查项'}
      okText="保存"
      confirmLoading={submitting}
      destroyOnHidden
      onCancel={onCancel}
      onOk={() => form.submit()}
    >
      <Form
        form={form}
        layout="vertical"
        onFinish={finish}
        onFinishFailed={({ errorFields }) => {
          const first = errorFields[0]?.name;
          const key = String(Array.isArray(first) ? first[0] : (first ?? ''));
          const tab = TAB_OF_FIELD[key];
          if (!tab) return;
          if (key === 'checkSql') setQueryMode('sql');
          setActiveTab(tab);
          // 等 tab 切过去再滚动，否则隐藏字段滚不动
          window.setTimeout(() => {
            if (first) form.scrollToField(first, { behavior: 'smooth', block: 'center' });
          }, 80);
        }}
        requiredMark="optional"
      >
        <Tabs
          activeKey={activeTab}
          onChange={(key) => setActiveTab(key as TabKey)}
          items={[
            { key: 'basic', label: '基本信息' },
            { key: 'rule', label: '检查规则' },
            { key: 'schedule', label: '执行与报警' },
          ]}
          // 只为 tab 导航；字段全部常驻挂载，否则未访问过的 tab 不会注册校验
          styles={{ body: { display: 'none' } }}
        />

        <div hidden={activeTab !== 'basic'}>
          <Row gutter={12}>
            <Col span={12}>
              <Form.Item
                name="code"
                label="编码（报警指纹）"
                rules={[{ required: true, message: '报警指纹用它，必须全局唯一' }]}
                extra="同一个编码在报警中心只保留一条进行中的报警；改动它等于换一条报警，所以编辑时锁定。"
              >
                <Input maxLength={50} disabled={!!editing} placeholder="如 order-no-status" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="name" label="名称" rules={[{ required: true }]}>
                <Input maxLength={100} placeholder="如 订单状态为空" />
              </Form.Item>
            </Col>
          </Row>
          {editing && (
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
                报警策略按这个码逐项配置「持续多久才报警」与「恢复粘性窗口」；保存后自动生成，不能修改。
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

        <div hidden={activeTab !== 'rule'}>
          {parseError && (
            <Alert
              type="warning"
              showIcon
              className="dcc-form-note"
              message="原判据参数无法识别"
              description={`${parseError}。下面显示的是默认值，保存后会按新配置覆盖。`}
            />
          )}

          <RuleSection
            step={1}
            title="确定检查哪些数据"
            description="选择只读数据源，再用过滤条件或 SQL 得到本次要检查的结果。"
            icon={<FilterOutlined />}
          >
            <Form.Item
              name="datasourceId"
              label="数据源"
              rules={[{ required: true, message: '先选择数据源' }]}
            >
              <Select showSearch options={datasourceOptions} placeholder="选择只读数据源" />
            </Form.Item>

            <div className="dcc-query-mode">
              <Radio.Group
                value={queryMode}
                optionType="button"
                buttonStyle="solid"
                onChange={(event) => {
                  const next = event.target.value as 'builder' | 'sql';
                  setQueryMode(next);
                  if (next === 'builder') setBuilderVisited(true);
                }}
                options={[
                  { value: 'builder', label: '可视化筛选' },
                  { value: 'sql', label: '手写 SQL' },
                ]}
              />
              <Typography.Text type="secondary">
                {queryMode === 'builder'
                  ? '按表、字段和 AND 条件生成查询；点击「使用此 SQL」后生效。'
                  : '直接维护最终执行的只读 SQL。'}
              </Typography.Text>
            </div>

            {builderVisited ? (
              <div hidden={queryMode !== 'builder'}>
                <SqlCheckBuilder
                  datasources={datasources}
                  datasourceId={datasourceId ?? ''}
                  expectKind={(expectKind ?? 0) as ExpectKind}
                  timeFormat={timeFormat}
                  kindEditor={queryMode === 'builder' ? kindField : null}
                  onApply={({ sql, timeFormat: nextFormat }) => {
                    form.setFieldValue('checkSql', sql);
                    if (nextFormat) form.setFieldValue(['rule', 'timeFormat'], nextFormat);
                    setTestResult(null);
                    setQueryMode('sql');
                  }}
                />
              </div>
            ) : null}

            {/* 两种模式共用同一个字段；隐藏而不卸载，避免可视化模式绕过 SQL 必填校验 */}
            <div hidden={queryMode !== 'sql'}>
              <Form.Item
                name="checkSql"
                label="检查 SQL"
                className="dcc-sql-editor"
                rules={[{ required: true, message: '必须是单条 SELECT / WITH' }]}
                extra={
                  expectKind === 0
                    ? '只查询异常明细，返回 0 行正常；不要为了限制展示条数而在这里加 limit。'
                    : '按上面的返回形式编写；第一列要能按文本读取，PG 用 ::text，MySQL 用 CAST(x AS CHAR)。'
                }
              >
                <Input.TextArea
                  rows={9}
                  className="dcc-sql"
                  placeholder={
                    expectKind === 1
                      ? 'select count(*)::text from orders where ...'
                      : expectKind === 3
                        ? 'select ... from orders where ...'
                        : 'select id, code from orders where status is null'
                  }
                  onChange={() => setTestResult(null)}
                />
              </Form.Item>
              <div className="dcc-sql-footnote">
                <CodeOutlined />
                <Typography.Text type="secondary">
                  保存和试跑都使用这里的 SQL。修改图形条件不会自动改写它；需要重新生成并应用。
                </Typography.Text>
              </div>
              {queryMode === 'sql' ? kindField : null}
            </div>
          </RuleSection>

          <RuleSection
            step={2}
            title="设置异常判定条件"
            description="定义查询结果满足什么条件时正常，避免只看字段名猜测边界方向。"
            icon={<SafetyCertificateOutlined />}
          >
            {expectKind === 0 && (
              <Alert
                type="success"
                showIcon
                className="dcc-form-note"
                message="这种检查不需要额外阈值"
                description="请确保第一步的 SQL 只返回异常数据；返回的每一行都会作为命中记录参与判定。"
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
              <Form.Item
                name={['rule', 'expectSql']}
                label="期望的 key 集合 SQL"
                rules={[{ required: true, message: '必须填写对比 SQL' }]}
                extra="返回一列文本 key；第一步 SQL 返回实际集合，这里返回应有集合，缺失和多余都算异常"
              >
                <Input.TextArea rows={4} className="dcc-sql" placeholder="select code from other_table where ..." />
              </Form.Item>
            )}

            <Alert
              className="dcc-rule-summary"
              type={ruleError ? 'warning' : 'info'}
              showIcon
              message="判定口径"
              description={describeRule((expectKind ?? 0) as ExpectKind, ruleValues)}
            />
          </RuleSection>

          <RuleSection
            step={3}
            title="试跑并确认"
            description="用当前 SQL 和判定条件实际执行一次，确认结果符合预期后再保存。"
            icon={<PlayCircleOutlined />}
          >
            {ruleError && (
              <Alert
                type="error"
                showIcon
                className="dcc-form-note"
                message="还不能试跑或保存"
                description={ruleError}
              />
            )}

            <Space wrap>
              <Button icon={<PlayCircleOutlined />} loading={testing} onClick={() => void runDraftTest()}>
                试跑当前配置
              </Button>
              <Typography.Text type="secondary">
                不落库、不改状态、不报警；试跑超时使用「执行与报警」中的单次超时设置。
              </Typography.Text>
            </Space>

            {testResult && (
              <Descriptions
                column={2}
                size="small"
                bordered
                style={{ marginTop: 12 }}
                items={[
                  {
                    key: 'status',
                    label: '判定结果',
                    span: 2,
                    children: <StatusTag status={testResult.status} />,
                  },
                  { key: 'rows', label: 'SQL 结果行数', children: testResult.rowCount },
                  { key: 'cost', label: '耗时', children: `${testResult.durationMs}ms` },
                  {
                    key: 'actual',
                    label: '实测值',
                    span: 2,
                    children: <JsonView text={testResult.actualJson} />,
                  },
                  ...(testResult.sampleJson
                    ? [
                        {
                          key: 'sample',
                          label: '样本',
                          span: 2,
                          children: <JsonView text={testResult.sampleJson} />,
                        },
                      ]
                    : []),
                  ...(testResult.errorMsg
                    ? [
                        {
                          key: 'error',
                          label: '错误',
                          span: 2,
                          children: <Typography.Text type="danger">{testResult.errorMsg}</Typography.Text>,
                        },
                      ]
                    : []),
                ]}
              />
            )}
          </RuleSection>
        </div>

        <div hidden={activeTab !== 'schedule'}>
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
              <Form.Item name="timeoutMs" label="单次超时（毫秒）" rules={[{ required: true }]}>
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
        </div>
      </Form>
    </Modal>
  );
}
