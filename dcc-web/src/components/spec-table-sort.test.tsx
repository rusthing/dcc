import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SpecTable } from "./SpecTable";

afterEach(() => vi.unstubAllGlobals());

describe("SpecTable 排序表头", () => {
  it("列设置触发按钮暴露弹层状态与受控面板 id", () => {
    const html = renderToStaticMarkup(createElement(SpecTable<{ id: string }>, {
      pageKey: "column-a11y-test", rowKey: "id", dataSource: [],
      columns: [{ title: "名称", dataIndex: "name" }],
    }));
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="column-a11y-test-columns"');
  });

  it("已保存的用户列宽同时作用于 col 与 th，覆盖列声明宽度", () => {
    const store: Record<string, string> = {
      "dcc.table.widths.width-restore-test": JSON.stringify({ name: 265 }),
    };
    vi.stubGlobal("localStorage", { getItem: (key: string) => store[key] ?? null, setItem: (key: string, value: string) => { store[key] = value; } });
    const html = renderToStaticMarkup(createElement(SpecTable<{ id: string; name: string }>, {
      pageKey: "width-restore-test", rowKey: "id", dataSource: [],
      columns: [{ title: "名称", dataIndex: "name", width: 180 }],
    }));
    expect(html).toContain('<col style="width:265px"/>');
    expect(html).toContain('width:265px');
    expect(html).not.toContain('width:180px');
  });

  it("排序列可通过键盘聚焦并暴露方向，静态列不可聚焦", () => {
    const html = renderToStaticMarkup(createElement(SpecTable<{ id: string }>, {
      pageKey: "sort-semantics-test",
      rowKey: "id",
      dataSource: [],
      sort: { field: "create_ms", dir: "asc" },
      onSortChange: vi.fn(),
      columns: [
        { title: "创建时间", dataIndex: "createMs" },
        { title: "详情", dataIndex: "id", sortable: false },
      ],
    }));
    expect(html).toContain('aria-sort="ascending"');
    expect(html).toContain('tabindex="0"');
    expect(html.match(/tabindex="0"/g)).toHaveLength(1);
  });
});
