import { describe, expect, it } from "vitest";
import { mergeEntries, selectBranch, statusFromEvents } from "../src/shared/session.js";
import { createViewState, reducePiLine } from "../src/server/sessions/events.js";
import {
  BASH_CALL_ID,
  CHAT_PROCESS,
  CHAT_PROCESS_EXPECTED,
  chatProcessEvents,
  READ_CALL_ID,
} from "./fixtures/chat-process.js";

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

describe("reducePiLine 同源对话夹具", () => {
  function reduceUntilFirstMessageEnd() {
    const state = createViewState();
    for (const line of chatProcessEvents()) {
      if (line.kind === "event" && line.name === "message_end") break;
      reducePiLine(state, line);
    }
    return state;
  }

  function reduceAll() {
    const state = createViewState();
    for (const line of chatProcessEvents()) reducePiLine(state, line);
    return state;
  }

  it("多块 text_end 后正文与思考仍按 contentIndex 拼接", () => {
    const state = reduceUntilFirstMessageEnd();
    const live = state.entries.find((entry) => entry.type === "assistant")!;
    expect(live.text).toBe(CHAT_PROCESS_EXPECTED.text);
    expect(live.thinking).toBe(CHAT_PROCESS_EXPECTED.thinking);
  });

  it("完整运行保留正文、助手终止原因与工具生命周期", () => {
    const state = reduceAll();
    const assistants = state.entries.filter((entry) => entry.type === "assistant");
    expect(assistants.map((entry) => entry.text)).toEqual([
      CHAT_PROCESS_EXPECTED.text,
      CHAT_PROCESS.finalText,
    ]);
    expect(assistants[0]).toMatchObject({
      thinking: CHAT_PROCESS_EXPECTED.thinking,
      assistantEnd: "tool",
    });
    expect(assistants[1]).toMatchObject({ assistantEnd: "final" });

    const tools = state.entries.filter((entry) => entry.type === "tool");
    expect(tools.map((entry) => entry.toolCallId)).toEqual([BASH_CALL_ID, READ_CALL_ID]);
    const bash = tools.find((entry) => entry.toolCallId === BASH_CALL_ID)!;
    expect(bash).toMatchObject({ toolName: "bash", toolPhase: "finished" });
    expect(bash.details).toMatchObject({ arguments: CHAT_PROCESS_EXPECTED.bashArguments, isError: true });
    const read = tools.find((entry) => entry.toolCallId === READ_CALL_ID)!;
    expect(read).toMatchObject({ toolName: "read", toolPhase: "unknown" });
    expect(read.details).toMatchObject({ arguments: CHAT_PROCESS_EXPECTED.readArguments });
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
