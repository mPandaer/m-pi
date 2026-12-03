import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
const NOW = Date.parse("2026-01-01T00:00:00.000Z");

function readPromptMessages(file: string): string[] {
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter((line) => line.trim() !== "").flatMap((line) => {
    try {
      const message = (JSON.parse(line) as { message?: unknown }).message;
      return typeof message === "string" ? [message] : [];
    } catch {
      // 读取可能正好赶上进程写到一半；忽略坏行，等下一次轮询。
      return [];
    }
  });
}

/**
 * 排队场景：第一轮停在 `agent_settled` 之前（agent_start 后由 release 文件放行收尾），
 * 第二条 prompt 正常 `agent_start → agent_settled`；stop 时 abort 立即确认收尾。
 */
async function context() {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-queue-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const sessionFile = join(dir, "s.jsonl");
  const promptsFile = join(dir, "prompts.log");
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.6.0",
    state: { sessionFile, leafId: null },
    entries: [],
    promptsFile,
    steps: [
      {
        match: "prompt",
        response: { disposition: "started" },
        abortSettles: true,
        events: [{ type: "agent_start" }],
        releaseEvents: "settle",
        delayedEvents: [{ type: "agent_settled", aborted: false }],
      },
      {
        match: "prompt",
        response: { disposition: "started" },
        events: [{ type: "agent_start" }, { type: "agent_settled", aborted: false }],
      },
    ],
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, {
    path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z",
  });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any,
    db,
    now: () => NOW,
    launcher: { path: process.execPath, args: [fakePi, scenarioPath] },
  });
  const session = await manager.create({ projectPath });
  return {
    dir,
    projectPath,
    db,
    manager,
    sessionId: session.id,
    scenario: {
      settle: () => { writeFileSync(`${sessionFile}.settle.release`, ""); },
      waitForPrompt: async (count: number) => {
        await vi.waitFor(() => {
          expect(readPromptMessages(promptsFile).length).toBeGreaterThanOrEqual(count);
        });
      },
      promptTexts: () => readPromptMessages(promptsFile),
    },
  };
}

it("运行中发送进入排队，收尾后自动发出", async () => {
  const { manager, sessionId, scenario } = await context();
  try {
    await manager.prompt(sessionId, "先跑测试", "c1");
    await manager.prompt(sessionId, "再补一个单测", "c2", { send: "auto" });
    const queued = manager.getSnapshot(sessionId)?.entries.at(-1);
    expect(queued).toMatchObject({ id: "user-c2", queued: true, text: "再补一个单测" });
    await scenario.settle();
    await scenario.waitForPrompt(2);
    const entry = manager.getSnapshot(sessionId)?.entries.find((item) => item.id === "user-c2");
    expect(entry?.queued).not.toBe(true);
    expect(scenario.promptTexts()).toContain("再补一个单测");
  } finally {
    await manager.shutdown();
  }
});

it("撤回把文字交回并从视图移除", async () => {
  const { manager, sessionId } = await context();
  try {
    await manager.prompt(sessionId, "先跑测试", "c1");
    await manager.prompt(sessionId, "写错了", "c2", { send: "queue" });
    await expect(manager.withdrawQueued(sessionId, "user-c2")).resolves.toEqual({
      text: "写错了",
      imageCount: 0,
    });
    expect(manager.getSnapshot(sessionId)?.entries.some((item) => item.id === "user-c2")).toBe(false);
  } finally {
    await manager.shutdown();
  }
});

it("立即发会先停当前轮，再发这一条", async () => {
  const { manager, sessionId, scenario } = await context();
  try {
    await manager.prompt(sessionId, "先跑测试", "c1");
    await manager.prompt(sessionId, "插队", "c2", { send: "queue" });
    await manager.promoteQueued(sessionId, "user-c2");
    await scenario.waitForPrompt(2);
    expect(scenario.promptTexts()[1]).toBe("插队");
  } finally {
    await manager.shutdown();
  }
});

it("停止后进程被重开，排队条目仍在并随后发出", async () => {
  const { manager, sessionId, scenario } = await context();
  try {
    await manager.prompt(sessionId, "先跑测试", "c1");
    await manager.prompt(sessionId, "收尾后做这个", "c2", { send: "queue" });
    await manager.abort(sessionId);
    // 重开后视图来自历史（历史里没有排队条目），排队条目必须被重新发布。
    await manager.open(sessionId);
    expect(manager.getSnapshot(sessionId)?.entries.find((item) => item.id === "user-c2")?.queued).toBe(true);
    await scenario.waitForPrompt(2);
    expect(scenario.promptTexts()).toContain("收尾后做这个");
    expect(manager.getSnapshot(sessionId)?.entries.find((item) => item.id === "user-c2")?.queued).not.toBe(true);
  } finally {
    await manager.shutdown();
  }
});
