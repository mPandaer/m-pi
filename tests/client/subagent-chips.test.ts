import { expect, it } from "vitest";
import { chipTexts, visibleChipCount } from "../../client/src/core/subagent-chips.js";

it("同名 agent 追加 label 或序号", () => {
  expect(chipTexts([
    { id: "a", agent: "explorer", label: "验收清单" },
    { id: "b", agent: "reviewer", label: "检查" },
    { id: "c", agent: "explorer" },
  ])).toEqual(["explorer · 验收清单", "reviewer", "explorer 2"]);
});

it("同名同 label 的 agent 按该组合的出现顺序追加序号", () => {
  expect(chipTexts([
    { id: "a", agent: "explorer", label: "验收清单" },
    { id: "b", agent: "explorer", label: "检查" },
    { id: "c", agent: "explorer", label: "验收清单" },
  ])).toEqual(["explorer · 验收清单", "explorer · 检查", "explorer · 验收清单 2"]);
});

it("生成的序号不占用后面条目的原始标签", () => {
  expect(chipTexts([
    { id: "a", agent: "explorer", label: "验收清单" },
    { id: "b", agent: "explorer", label: "验收清单" },
    { id: "c", agent: "explorer", label: "验收清单 2" },
  ])).toEqual(["explorer · 验收清单", "explorer · 验收清单 3", "explorer · 验收清单 2"]);
});

it("为同名同标签的后续条目跳过保留和已占用的序号", () => {
  expect(chipTexts([
    { id: "a", agent: "explorer", label: "验收清单" },
    { id: "b", agent: "explorer", label: "验收清单" },
    { id: "c", agent: "explorer", label: "验收清单 3" },
    { id: "d", agent: "explorer", label: "验收清单" },
  ])).toEqual([
    "explorer · 验收清单", "explorer · 验收清单 2", "explorer · 验收清单 3", "explorer · 验收清单 4",
  ]);
});

it("无标签条目的序号也不会占用另一个 agent 的原始名字", () => {
  expect(chipTexts([
    { id: "a", agent: "explorer", label: "验收清单" },
    { id: "b", agent: "explorer" },
    { id: "c", agent: "explorer 2" },
  ])).toEqual(["explorer · 验收清单", "explorer 3", "explorer 2"]);
});

it("宽度不够时只保留放得下的前缀", () => {
  expect(visibleChipCount([50, 50, 50, 50], 120)).toBe(2);
  expect(visibleChipCount([50, 80, 10], 110)).toBe(1);
  expect(visibleChipCount([50, 50], 100)).toBe(2);
  expect(visibleChipCount([50], 49)).toBe(0);
});

it("没有布局信息时全部显示", () => {
  expect(visibleChipCount([0, 0], 0)).toBe(2);
  expect(visibleChipCount([50, 50], 0)).toBe(2);
  expect(visibleChipCount([0, 0], 100)).toBe(2);
});
