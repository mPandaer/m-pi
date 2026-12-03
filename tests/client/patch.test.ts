import { expect, it } from "vitest";
import type { ChatEntry, SessionSnapshot } from "@shared/session.js";
import type { PatchFrame } from "@shared/ws.js";
import { applyPatch, viewFromSnapshot, type SessionView } from "../../client/src/core/store/session.js";

function entry(id: string, text = "x", type: ChatEntry["type"] = "assistant"): ChatEntry {
  return { id, type, text };
}

function snapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    sessionId: "s1",
    revision: 1,
    state: {
      status: "running",
      title: "标题",
      lastActivityAt: "2026-01-02T00:00:00.000Z",
      lastCompletedAt: null,
      lastReadAt: null,
      error: null,
      needsAction: false,
    },
    entries: [],
    pendingExtensions: [],
    commands: [],
    ...overrides,
  };
}

function patch(baseRevision: number, revision: number, ops: PatchFrame["ops"]): PatchFrame {
  return { type: "patch", protocolVersion: 3, sessionId: "s1", baseRevision, revision, ops };
}

it("按 baseRevision 应用 begin/append/finalize，不改动其它条目", () => {
  const view: SessionView = viewFromSnapshot(snapshot({ entries: [entry("u", "旧", "user")] }));
  const beforeUser = view.entries[0];
  expect(applyPatch(view, patch(1, 2, [
    { op: "entry.begin", entry: { id: "a", type: "assistant", text: "", pending: true } },
    { op: "entry.append", id: "a", field: "text", offset: 0, text: "你" },
  ]))).toBe("ok");
  expect(view.revision).toBe(2);
  expect(view.entries[1]).toMatchObject({ id: "a", text: "你", pending: true });
  expect(view.entries[0]).toBe(beforeUser);

  expect(applyPatch(view, patch(2, 3, [
    { op: "entry.finalize", entry: { id: "a", type: "assistant", text: "你好！" } },
  ]))).toBe("ok");
  expect(view.entries[1]).toMatchObject({ id: "a", text: "你好！" });
  expect(view.entries[1].pending).not.toBe(true);
  expect(view.entries).toHaveLength(2);
});

it("revision 不连续返回 resync", () => {
  const view = viewFromSnapshot(snapshot({ revision: 5 }));
  expect(applyPatch(view, patch(4, 6, []))).toBe("resync");
  expect(view.revision).toBe(5);
});

it("entry.append 的 offset 不符时返回 entry-sync，但继续应用其它 op", () => {
  const view = viewFromSnapshot(snapshot({ revision: 6 }));
  const result = applyPatch(view, patch(6, 7, [
    { op: "entry.begin", entry: { id: "a", type: "assistant", text: "", pending: true } },
    { op: "entry.append", id: "a", field: "text", offset: 3, text: "x" },
    { op: "state.patch", state: { title: "新标题" } },
  ]));
  expect(result).toBe("entry-sync");
  expect(view.revision).toBe(7);
  expect(view.state.title).toBe("新标题");
  expect(view.entries[0].text).toBe("");
});

it("entry.upsert 原位替换已有条目，新条目追加末尾", () => {
  const view = viewFromSnapshot(snapshot({ entries: [entry("a"), entry("b")] }));
  const beforeB = view.entries[1];
  expect(applyPatch(view, patch(1, 2, [
    { op: "entry.upsert", entry: { ...entry("a"), text: "新" } },
    { op: "entry.upsert", entry: entry("c") },
  ]))).toBe("ok");
  expect(view.entries.map((item) => item.id)).toEqual(["a", "b", "c"]);
  expect(view.entries[1]).toBe(beforeB);
  expect(view.entries[0].text).toBe("新");
});
