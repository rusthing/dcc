import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SpecTable } from "./SpecTable";

describe("SpecTable 排序表头", () => {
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
