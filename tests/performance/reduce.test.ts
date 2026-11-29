import { expect, it, vi } from "vitest";
import { createViewState, reducePiLine } from "../../src/server/sessions/events.js";

it("5MB 视图上 10k delta 的归约不做整历史 stringify，且平均 < 0.2ms", () => {
  const state = createViewState();
  const filler = "x".repeat(2500);
  for (let index = 0; index < 2000; index += 1) {
    state.entries.push({ id: `e${index}`, type: "assistant", text: filler });
  }
  reducePiLine(state, {
    kind: "event", name: "message_start", data: { message: { role: "assistant", content: [] } },
  });
  const id = state.currentAssistantId!;

  const stringify = vi.spyOn(JSON, "stringify");
  const started = performance.now();
  for (let index = 0; index < 10_000; index += 1) {
    reducePiLine(state, {
      kind: "event",
      name: "message_update",
      data: { assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "字" } },
    });
  }
  const average = (performance.now() - started) / 10_000;
  const fullHistoryStringified = stringify.mock.calls.some(([value]) => value === state.entries);
  stringify.mockRestore();

  expect(fullHistoryStringified).toBe(false);
  expect(average).toBeLessThan(0.2);
  expect(state.entries.find((entry) => entry.id === id)?.text.length).toBe(10_000);
});
