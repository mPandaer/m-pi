import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { createSessionManager, type SessionManager } from "../src/server/sessions/manager.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));

async function context(scenario: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-images-prompt-"));
  const projectPath = join(dir, "project");
  mkdirSync(projectPath);
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify({
    version: "1.6.0",
    state: { sessionFile: join(dir, "s.jsonl"), leafId: null },
    entries: [],
    // 图片 prompt 默认被 pi 接受：不产生 handled 系统行，也不提前建轮次。
    steps: [{ match: "prompt", response: { disposition: "accepted" } }],
    historyDir: join(dir, "fake-sessions"),
    ...scenario,
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, {
    path: projectPath, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z",
  });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any,
    db,
    now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    launcher: { path: process.execPath, args: [fakePi, scenarioPath] },
  });
  const session = await manager.create({ projectPath });
  return { dir, projectPath, db, manager, sessionId: session.id };
}

it("带图片的 prompt 进入视图，元数据只有 mime 与字节数", async () => {
  const { manager, sessionId } = await context();
  try {
    await manager.prompt(sessionId, "看下这个报错", "c1", {
      images: [{ mimeType: "image/png", data: "AAAA" }],
    });
    const entry = manager.getSnapshot(sessionId)?.entries.find((item) => item.type === "user");
    expect(entry).toMatchObject({
      text: "看下这个报错",
      images: [{ mimeType: "image/png", bytes: 3 }],
    });
    expect(entry?.queued).toBeUndefined();
  } finally {
    await manager.shutdown();
  }
});

it("只有图片的消息也能发出，标题是图片消息", async () => {
  const { manager, sessionId } = await context();
  try {
    await manager.prompt(sessionId, "", "c2", { images: [{ mimeType: "image/webp", data: "AAAA" }] });
    const snapshot = manager.getSnapshot(sessionId);
    expect(snapshot?.entries.at(-1)?.images).toEqual([{ mimeType: "image/webp", bytes: 3 }]);
    expect(snapshot?.state.title).toBe("图片消息");
  } finally {
    await manager.shutdown();
  }
});

it("pi 确认图片消息后把 imageRef 写回乐观条目", async () => {
  const { manager, sessionId } = await context({
    steps: [{
      match: "prompt",
      response: { disposition: "started" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] } },
        { type: "message_end", entry: { id: "u1" }, message: { role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAAA" }] } },
        { type: "agent_settled", aborted: false },
      ],
    }],
  });
  try {
    await manager.prompt(sessionId, "", "c3", { images: [{ mimeType: "image/png", data: "AAAA" }] });
    const entry = manager.getSnapshot(sessionId)?.entries.find((item) => item.id === "user-c3");
    expect(entry?.imageRef).toBe("u1");
    expect(entry?.turnId).toBeDefined();
  } finally {
    await manager.shutdown();
  }
});

it("假 pi 把图片写进历史，重开后仍解析出图片元数据", async () => {
  const { manager, sessionId } = await context({
    persistHistory: true,
    steps: [{
      match: "prompt",
      response: { disposition: "accepted" },
      events: [
        { type: "agent_start" },
        { type: "agent_settled", aborted: false },
      ],
    }],
  });
  try {
    await manager.prompt(sessionId, "", "c4", { images: [{ mimeType: "image/webp", data: "AAAA" }] });
    await manager.closeSession(sessionId);
    const reopened = await manager.open(sessionId);
    const user = reopened.entries.find((item) => item.type === "user");
    expect(user?.text).toBe("");
    expect(user?.images).toEqual([{ mimeType: "image/webp", bytes: 3 }]);
    expect(user?.imageRef).toBeDefined();
  } finally {
    await manager.shutdown();
  }
});
