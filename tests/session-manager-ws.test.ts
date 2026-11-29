import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { createSessionManager } from "../src/server/sessions/manager.js";

function context() {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-mgrws-"));
  const project = join(dir, "project");
  mkdirSync(project);
  const scenario = join(dir, "scenario.json");
  writeFileSync(scenario, JSON.stringify({
    version: "1.6.0", state: { sessionFile: join(dir, "s.jsonl"), leafId: null }, entries: [],
    steps: [
      { match: "get_commands", response: { commands: [{ name: "m-pi:reload", source: "extension" }] } },
      { match: "prompt", response: { disposition: "accepted" }, events: [{ type: "agent_start" }] },
      { match: "abort", events: [{ type: "agent_settled", aborted: true }] },
    ],
  }));
  const db = openDatabase(join(dir, "m.db"));
  insertProject(db, { path: project, name: "p", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" });
  const manager = createSessionManager({
    config: { piPath: "pi", logDir: join(dir, "logs") } as any,
    db, now: () => Date.parse("2026-01-01T00:00:00.000Z"),
    launcher: { path: process.execPath, args: [join(import.meta.dirname, "fixtures/fake-pi.mjs"), scenario] },
  });
  return { dir, project, db, manager };
}

it("subscribe 收到 ops 事件，且 revision 单调递增", async () => {
  const ctx = context();
  const events: any[] = [];
  const off = ctx.manager.subscribe((e) => events.push(e));
  const session = await ctx.manager.create({ projectPath: ctx.project });
  await ctx.manager.prompt(session.id, "hi");
  expect(events.filter((e) => e.type === "ops").length).toBeGreaterThan(0);
  const revisions = events.filter((e) => e.type === "ops" && e.sessionId === session.id).map((e) => e.revision);
  expect(revisions).toEqual([...revisions].sort((a, b) => a - b));
  off();
  await ctx.manager.shutdown();
});

it("compact/session/reload 命令被转发，reload 运行中被拒绝", async () => {
  const ctx = context();
  const session = await ctx.manager.create({ projectPath: ctx.project });
  await ctx.manager.prompt(session.id, "hi");
  expect(ctx.manager.canReload(session.id)).toBe(true);
  await expect(ctx.manager.reload(session.id)).rejects.toThrow(/运行中/);
  await expect(ctx.manager.compact(session.id)).resolves.toBeUndefined();
  await expect(ctx.manager.getSessionStats(session.id)).resolves.toEqual({});
  await ctx.manager.abort(session.id);
  await expect(ctx.manager.reload(session.id)).resolves.toBeInstanceOf(Array);
  await ctx.manager.shutdown();
});
