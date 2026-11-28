import { describe, expect, it } from "vitest";
import { mergeEntries, selectBranch, statusFromEvents } from "../src/shared/session.js";

const entry = (id: string, parentId: string | null): any => ({ id, parentId, type: "message" });

describe("selectBranch", () => {
  it("只沿 leafId 回溯当前分支，忽略已放弃分支", () => {
    const tree = [entry("a", null), entry("b", "a"), entry("c", "b"), entry("d", "b")];
    expect(selectBranch(tree, "d").map((e) => e.id)).toEqual(["a", "b", "d"]);
  });

  it("leafId 为 null 时返回空数组", () => {
    expect(selectBranch([entry("a", null)], null)).toEqual([]);
  });

  it("遇到环或缺失父节点时停止回溯", () => {
    const cycle = [entry("x", "y"), entry("y", "x")];
    expect(selectBranch(cycle, "x").map((e) => e.id).sort()).toEqual(["x", "y"]);
    expect(selectBranch([entry("a", null)], "missing")).toEqual([]);
  });
});

describe("mergeEntries", () => {
  it("按 id 去重，保留先到的内容", () => {
    const a: any = { id: "m1", type: "assistant", text: "A" };
    expect(mergeEntries([a], [{ ...a, text: "B" }])).toEqual([a]);
  });

  it("追加尚未出现的新条目", () => {
    const a: any = { id: "m1", type: "user", text: "A" };
    const b: any = { id: "m2", type: "assistant", text: "B" };
    expect(mergeEntries([a], [b])).toEqual([a, b]);
  });
});

describe("statusFromEvents", () => {
  it("handled 后仍可进入运行态；settled 后未读取决于传入值", () => {
    expect(statusFromEvents(true, false, false)).toBe("running");
    expect(statusFromEvents(true, true, true)).toBe("completed-unread");
    expect(statusFromEvents(true, true, false)).toBe("completed-read");
    expect(statusFromEvents(false, false, true)).toBe("completed-unread");
  });
});
