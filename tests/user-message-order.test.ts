import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

const fakePi = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));

function context(scenario: unknown) {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-user-order-"));
  const project = join(dir, "project");
  mkdirSync(project);
  const scenarioPath = join(dir, "scenario.json");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, {
    path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z",
  });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any,
    db,
    now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    launcher: { path: process.execPath, args: [fakePi, scenarioPath] },
  });
  return { project, manager };
}

it("用户消息在 assistant 事件之前进入 ops 流", async () => {
  const { project, manager } = context({
    version: "1.6.0",
    state: { sessionFile: "/tmp/m-pi-user-order.jsonl", leafId: null },
    entries: [],
    steps: [{
      match: "prompt",
      response: { disposition: "handled" },
      events: [
        { type: "agent_start" },
        { type: "message_start", message: { role: "assistant", content: [] } },
        { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "答" } },
        { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "答" }] } },
      ],
    }],
  });
  try {
    const session = await manager.create({ projectPath: project });
    const seen: any[] = [];
    manager.subscribe((event) => {
      if (event.type === "ops" && event.sessionId === session.id) seen.push(...event.ops);
    });
    await manager.prompt(session.id, "问", "c1");

    const userAt = seen.findIndex((op) => op.op === "entry.upsert" && op.entry.id === "user-c1");
    const beginAt = seen.findIndex((op) => op.op === "entry.begin");
    expect(userAt).toBeGreaterThanOrEqual(0);
    expect(beginAt).toBeGreaterThanOrEqual(0);
    expect(userAt).toBeLessThan(beginAt);
    expect(seen.filter((op) => op.op === "entry.upsert" && op.entry.type === "user")).toHaveLength(1);
  } finally {
    await manager.shutdown();
  }
});
