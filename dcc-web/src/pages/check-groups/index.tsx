/**
 * # 检查分组
 *
 * 分组是独立树：新增/改名/移动/删除都在这里。删除会连同整棵子树一起删，
 * 只要子树里还挂着检查项，服务端会拒绝并提示先移走。
 *
 * 拖拽只改层级：必须落在目标分组节点上（不是节点之间的缝隙），因为顺序由
 * 服务端维护的 treeCode 决定，前端不提供手工排序。
 */

import { Plus, RefreshCw, Trash2, Pencil, Search } from 'lucide-react';
import { App, Button, Card, Empty, Form, Input, Space, Tag, Tree, TreeSelect, Typography, useAuditConfirm } from '@/components/ui/compat';
import { Modal } from '@/components/ui/compat';
import type { TreeSelectProps } from '@/components/ui/compat';
import type { LegacyTreeNode as DataNode } from '@/components/ui/compat';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { checkGroupApi } from '../../api/check-group';
import type { DccCheckGroupInput, DccCheckGroupTreeVo } from '../../api/types';

interface FlatGroup {
  id: string;
  treeCode: string;
  parentCode?: string | null;
  name: string;
  remark?: string | null;
  depth: number;
}

function flatten(list: DccCheckGroupTreeVo[], depth = 0): FlatGroup[] {
  return list.flatMap((node) => [
    { ...node, depth },
    ...flatten(node.children, depth + 1),
  ]);
}

/** 名称过滤：保留命中的节点及其祖先，子树仍可见 */
function filterTree(list: DccCheckGroupTreeVo[], keyword: string): DccCheckGroupTreeVo[] {
  const text = keyword.trim().toLowerCase();
  if (!text) return list;
  return list.flatMap((node) => {
    const hit = node.name.toLowerCase().includes(text);
    if (hit) return [node];
    const children = filterTree(node.children, keyword);
    return children.length ? [{ ...node, children }] : [];
  });
}

export default function CheckGroupPage() {
  const { message } = App.useApp();
  const auditConfirm = useAuditConfirm();
  const [tree, setTree] = useState<DccCheckGroupTreeVo[]>([]);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [formOpen, setFormOpen] = useState(false);
  const [editing, setEditing] = useState<FlatGroup | null>(null);
  const [parentCode, setParentCode] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [form] = Form.useForm<DccCheckGroupInput>();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setTree(await checkGroupApi.tree());
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setLoading(false);
    }
  }, [message]);

  useEffect(() => {
    void load();
  }, [load]);

  const flat = useMemo(() => flatten(tree), [tree]);
  const byCode = useMemo(() => new Map(flat.map((group) => [group.treeCode, group])), [flat]);

  const openCreate = (parent: FlatGroup | null) => {
    setEditing(null);
    setParentCode(parent?.treeCode ?? null);
    form.setFieldsValue({ name: '', parentCode: parent?.treeCode ?? null, remark: '' });
    setFormOpen(true);
  };

  const openEdit = (group: FlatGroup) => {
    setEditing(group);
    setParentCode(group.parentCode ?? null);
    form.setFieldsValue({ name: group.name, parentCode: group.parentCode ?? null, remark: group.remark ?? '' });
    setFormOpen(true);
  };

  const submit = async () => {
    const values = await form.validateFields();
    setSubmitting(true);
    try {
      if (editing) {
        const nextParent = values.parentCode ?? null;
        await checkGroupApi.modify({
          id: editing.id,
          name: values.name.trim(),
          // 父分组没变就不传：服务端会把“传 parentCode”当成一次移动，排到同级末尾
          ...(nextParent !== (editing.parentCode ?? null) ? { parentCode: nextParent } : {}),
          remark: values.remark?.trim() || null,
        });
        message.success('分组已更新');
      } else {
        await checkGroupApi.add({
          name: values.name.trim(),
          parentCode: values.parentCode ?? null,
          remark: values.remark?.trim() || null,
        });
        message.success('分组已新增，自动排在同级末尾');
      }
      setFormOpen(false);
      await load();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    } finally {
      setSubmitting(false);
    }
  };

  const remove = async (group: FlatGroup) => {
    try {
      await checkGroupApi.remove(group.id);
      message.success(`分组「${group.name}」已删除`);
      if (selected === group.treeCode) setSelected(null);
      await load();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  const move = async (dragCode: string, targetCode: string) => {
    const drag = byCode.get(dragCode);
    const target = byCode.get(targetCode);
    if (!drag || !target) return;
    if (target.treeCode === drag.parentCode) return;
    try {
      await checkGroupApi.modify({ id: drag.id, parentCode: target.treeCode });
      message.success(`「${drag.name}」已移到「${target.name}」下`);
      await load();
    } catch (error) {
      message.error(error instanceof Error ? error.message : String(error));
    }
  };

  const nodes = useMemo(() => {
    const build = (list: DccCheckGroupTreeVo[]): DataNode[] =>
      list.map((node) => ({
        key: node.treeCode,
        selectable: false,
        title: (
          <div className="dcc-group-node">
            <span className="dcc-group-node-title">
              <Typography.Text strong={node.treeCode === selected}>{node.name}</Typography.Text>
              {node.remark && (
                <Typography.Text type="secondary" ellipsis style={{ maxWidth: 260 }}>
                  {node.remark}
                </Typography.Text>
              )}
            </span>
            <span className="dcc-group-node-meta">
              <Tag bordered={false}>{node.itemCount} 项</Tag>
              <Typography.Text type="secondary" className="dcc-mono">
                {node.treeCode}
              </Typography.Text>
              <Button size="small" type="text" icon={<Plus />} onClick={() => openCreate(byCode.get(node.treeCode) ?? null)}>
                子组
              </Button>
              <Button size="small" type="text" icon={<Pencil />} onClick={() => openEdit(byCode.get(node.treeCode) as FlatGroup)}>
                编辑
              </Button>
              <Button size="small" type="text" danger icon={<Trash2 />} aria-label={`删除分组 ${node.name}`}
                onClick={() => void auditConfirm({
                  title: `删除「${node.name}」？`,
                  content: '会连同整棵子树一起删除；子树里有检查项时服务端会拒绝。请输入审核口令。',
                  okText: '删除',
                  onOk: () => remove(byCode.get(node.treeCode) as FlatGroup),
                }).catch((error) => message.error(error instanceof Error ? error.message : String(error)))} />
            </span>
          </div>
        ),
        children: build(node.children),
      }));
    return build(filterTree(tree, keyword));
  }, [tree, keyword, selected, byCode]);

  // 编辑时不能把节点挂到自己或自己的子孙下
  const parentOptions = useMemo(() => {
    const build = (list: DccCheckGroupTreeVo[]): NonNullable<TreeSelectProps['treeData']> =>
      list.map((node) => ({
        value: node.treeCode,
        title: node.name,
        disabled: !!editing && node.treeCode.startsWith(editing.treeCode),
        children: build(node.children),
      }));
    return build(tree);
  }, [tree, editing]);

  return (
    <Card className="dcc-card">
      <div className="dcc-toolbar" style={{ marginBottom: 16 }}>
        <Space wrap>
          <Input
            allowClear
            prefix={<Search />}
            placeholder="按分组名称过滤"
            style={{ width: 220 }}
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
          />
          <Button icon={<RefreshCw />} loading={loading} onClick={() => void load()}>
            刷新
          </Button>
        </Space>
        <Button type="primary" icon={<Plus />} onClick={() => openCreate(null)}>
          新增根分组
        </Button>
      </div>

      {nodes.length === 0 ? (
        <Empty description={keyword ? '没有匹配的分组' : '还没有分组；先建一个根分组，再在其下建子组'} />
      ) : (
        <Tree
          blockNode
          showLine
          defaultExpandAll
          treeData={nodes}
          selectedKeys={selected ? [selected] : []}
          onSelect={(keys) => setSelected(String(keys[0] ?? ''))}
          draggable
          allowDrop={({ dropPosition }) => dropPosition === 0}
          onDrop={(info) => {
            if (info.dropPosition !== 0) {
              message.info('拖动只调整层级：请落在目标分组节点上');
              return;
            }
            void move(String(info.dragNode.key), String(info.node.key));
          }}
        />
      )}

      <Modal
        open={formOpen}
        title={editing ? `编辑分组 · ${editing.name}` : parentCode ? '新增子分组' : '新增根分组'}
        okText="保存"
        confirmLoading={submitting}
        onCancel={() => setFormOpen(false)}
        onOk={() => void submit()}
        destroyOnHidden
      >
        <Form form={form} layout="vertical" requiredMark="optional">
          <Form.Item
            name="name"
            label="分组名称"
            rules={[{ required: true, message: '分组名称必填' }, { max: 50, message: '最多 50 字' }]}
          >
            <Input maxLength={50} placeholder="如 订单域 / 履约 / 超时检查" />
          </Form.Item>
          <Form.Item name="parentCode" label="父分组" extra="不选表示根分组；移动后服务端会自动重算整棵子树的路径编码。">
            <TreeSelect
              allowClear
              treeDefaultExpandAll
              treeData={parentOptions}
              placeholder="根分组"
              onChange={(value) => setParentCode(value ?? null)}
            />
          </Form.Item>
          <Form.Item name="remark" label="备注" rules={[{ max: 200, message: '最多 200 字' }]}>
            <Input.TextArea rows={2} maxLength={200} showCount placeholder="这个分组放哪类检查" />
          </Form.Item>
        </Form>
      </Modal>
    </Card>
  );
}

