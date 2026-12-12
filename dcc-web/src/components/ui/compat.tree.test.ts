import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { Tree, type LegacyTreeNode } from "./compat";

const nodes: LegacyTreeNode[] = [
  { key: "root", title: "根分组", children: [{ key: "child", title: "子分组" }] },
];

function render(defaultExpandAll: boolean): string {
  return renderToStaticMarkup(createElement(Tree, { treeData: nodes, defaultExpandAll }));
}

describe("兼容 Tree 的展开状态", () => {
  it("默认折叠时不渲染子节点，并提供全部展开/收起操作", () => {
    const html = render(false);
    expect(html).not.toContain("子分组");
    expect(html).toContain("展开所有分组");
    expect(html).toContain("收起所有分组");
  });

  it("defaultExpandAll 时初始渲染全部层级", () => {
    expect(render(true)).toContain("子分组");
  });
});
