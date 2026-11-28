import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
}

function readCalls(path: string): RecordedCall[] {
  let text = "";
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return [];
  }
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => JSON.parse(line) as RecordedCall);
}

// 子进程异步读取 stdin 后才写 callsFile，轮询到预期条数再断言。
async function waitForExtensionResponses(path: string, count: number): Promise<RecordedCall[]> {
  const deadline = Date.now() + 5000;
  for (;;) {
    const calls = readCalls(path).filter((call) => call.method === "extension_ui_response");
    if (calls.length >= count) return calls;
    if (Date.now() > deadline) {
      throw new Error(`等待 extension_ui_response 超时，已记录 ${calls.length}/${count}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

it("extension_ui_response 按 pi 1.7 wire shape 回答 confirm/select/input/editor，取消用 cancelled", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-ext-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const callsFile = join(dir, "calls.jsonl");
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.7.0",
    state: { sessionFile: join(dir, "s.jsonl"), leafId: null },
    entries: [],
    callsFile,
    steps: [{
      match: "prompt",
      events: [
        { type: "extension_ui_request", id: "r-confirm", method: "confirm", title: "确认", message: "继续？" },
        { type: "extension_ui_request", id: "r-select", method: "select", title: "选择", options: ["a", "b"] },
        { type: "extension_ui_request", id: "r-input", method: "input", title: "输入", placeholder: "写点什么" },
        { type: "extension_ui_request", id: "r-editor", method: "editor", title: "编辑", prefill: "原文" },
        { type: "extension_ui_request", id: "r-cancel", method: "confirm", title: "取消", message: "取消？" },
      ],
    }],
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, {
    path: projectPath, name: "p", trustProject: true, addedAt: "2026-01-01T00:00:00.000Z",
  });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs"), dbPath: join(dir, "m.db") } as any,
    db,
    now: () => NOW,
    launcher: { path: process.execPath, args: [fakePi, scenarioPath] },
  });

  try {
    const session = await manager.create({ projectPath });
    await manager.prompt(session.id, "开始");
    expect(manager.getSnapshot(session.id)!.pendingExtensions.map((item) => item.kind)).toEqual([
      "confirm", "select", "input", "editor", "confirm",
    ]);

    await manager.respondToExtension(session.id, "r-confirm", { confirmed: true });
    await manager.respondToExtension(session.id, "r-select", { value: "a" });
    await manager.respondToExtension(session.id, "r-input", { value: "输入内容" });
    await manager.respondToExtension(session.id, "r-editor", { value: "编辑内容" });
    await manager.respondToExtension(session.id, "r-cancel", null);

    expect(manager.getSnapshot(session.id)!.pendingExtensions).toEqual([]);

    const calls = await waitForExtensionResponses(callsFile, 5);
    const wire = calls.map((call) => ({ type: call.method, ...call.params }));

    expect(wire).toEqual([
      { type: "extension_ui_response", confirmed: true, id: "r-confirm" },
      { type: "extension_ui_response", value: "a", id: "r-select" },
      { type: "extension_ui_response", value: "输入内容", id: "r-input" },
      { type: "extension_ui_response", value: "编辑内容", id: "r-editor" },
      { type: "extension_ui_response", cancelled: true, id: "r-cancel" },
    ]);
  } finally {
    await manager.shutdown();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
