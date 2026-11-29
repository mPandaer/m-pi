/**
 * 真实 pi 契约探测。
 *
 * 使用服务账户真实的 `~/.pi/agent` 配置（不覆盖 HOME），创建临时项目与临时数据库，
 * 通过 createSessionManager 走一遍应用实际使用的适配层，并把观察到的字段以 JSON
 * 输出到 stdout。退出码 0 表示字段齐全，1 表示有缺失/错误。
 *
 * 运行：npx tsx scripts/pi-contract.ts [--pi <path>]
 * 可用环境变量 M_PI_PI_PATH 指定 pi 路径；默认使用 ~/.pi/agent/bin/pi，找不到时用 PATH 里的 pi。
 *
 * 注意：pi 会在服务账户的 ~/.pi/agent 下创建会话文件；本脚本不删除它们，如需清理请手动处理。
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Config } from "../src/server/config.js";
import { openDatabase } from "../src/server/db.js";
import { insertProject } from "../src/server/repositories/projects.js";
import { assertPiVersion, UnsupportedPiError } from "../src/server/rpc/process.js";
import { createSessionManager } from "../src/server/sessions/manager.js";
import type { ModelState, SessionState } from "../src/shared/session.js";

const PROBE_TITLE = "m-pi contract probe";

interface CommandShape {
  name: string;
  source: string;
  argumentHint: string | null;
}

interface ProbeReport {
  piPath: string;
  piVersion: string | null;
  ok: boolean;
  modelState: ModelState | null;
  /** modelState.models[0] 实际存在的字段名，用于核对元数据透传。 */
  modelFields: string[];
  commands: CommandShape[] | null;
  snapshot: { state: SessionState; entries: number } | null;
  export: { path: string | null; exists: boolean; source: "pi" | "local" | null } | null;
  streaming: {
    prompted: boolean;
    deltaSeen: boolean;
    assistantText: string | null;
    completed: boolean;
    error: string | null;
  } | null;
  historyEvidence: boolean;
  missing: string[];
  notes: string[];
  error?: string;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 等待 pi 把首条消息写盘；sessionFile 在会话还没有消息时不会创建。 */
async function waitForFile(path: string | null, timeoutMs: number): Promise<boolean> {
  if (path === null) return false;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return existsSync(path);
}

function resolvePiPath(argv: string[]): string {
  const flagIndex = argv.indexOf("--pi");
  const fromFlag = flagIndex >= 0 ? argv[flagIndex + 1] : undefined;
  if (fromFlag !== undefined && fromFlag !== "") return fromFlag;
  if (process.env.M_PI_PI_PATH !== undefined && process.env.M_PI_PI_PATH !== "") {
    return process.env.M_PI_PI_PATH;
  }
  const managed = join(homedir(), ".pi", "agent", "bin", "pi");
  return existsSync(managed) ? managed : "pi";
}

/**
 * `--prompt [text]` 触发一次真实模型调用，用于验证事件流式渲染。
 * 未提供时仍会发送一条极短的探测消息，仅用于让 pi 创建会话文件以便验证
 * `export_html`（pi 拒绝导出没有任何消息的会话）；该消息随后立即中止，
 * 不校验模型输出。
 */
function promptArgument(argv: string[]): string | null {
  const index = argv.indexOf("--prompt");
  if (index < 0) return null;
  const value = argv[index + 1];
  if (value === undefined || value === "" || value.startsWith("--")) {
    return "Reply with the single word: pong";
  }
  return value;
}

function probeConfig(piPath: string, dbPath: string, logDir: string): Config {
  return {
    host: "127.0.0.1",
    port: 8787,
    // 探测不经过 HTTP 认证，口令字段只需满足 Config 形状。
    password: { algo: "scrypt", salt: "probe", hash: "probe" },
    cookieSecret: "probe",
    piPath,
    dbPath,
    logDir,
    secureCookie: false,
    piAgentDir: join(homedir(), ".pi", "agent"),
  };
}

function writeReport(report: ProbeReport): void {
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

async function main(): Promise<number> {
  const piPath = resolvePiPath(process.argv.slice(2));

  let piVersion: string | null = null;
  try {
    piVersion = await assertPiVersion({ path: piPath, args: [] });
  } catch (error) {
    if (error instanceof UnsupportedPiError) {
      process.stdout.write(`SKIP: pi ${error.found} < 1.6\n`);
      return 0;
    }
    writeReport({
      piPath, piVersion: null, ok: false, modelState: null, modelFields: [], commands: null, snapshot: null,
      export: null, streaming: null, historyEvidence: false, missing: ["pi"], notes: [], error: errorMessage(error),
    });
    return 1;
  }

  const report: ProbeReport = {
    piPath,
    piVersion,
    ok: false,
    modelState: null,
    modelFields: [],
    commands: null,
    snapshot: null,
    export: null,
    streaming: null,
    historyEvidence: false,
    missing: [],
    notes: [],
  };

  const root = mkdtempSync(join(tmpdir(), "m-pi-contract-"));
  const projectPath = join(root, "project");
  const dbPath = join(root, "state", "m-pi.db");
  const logDir = join(root, "logs");
  mkdirSync(projectPath, { recursive: true });
  mkdirSync(join(root, "state"), { recursive: true });
  mkdirSync(logDir, { recursive: true });

  let db: ReturnType<typeof openDatabase> | undefined;
  let manager: ReturnType<typeof createSessionManager> | undefined;
  let exportedPath: string | null = null;
  try {
    db = openDatabase(dbPath);
    insertProject(db, {
      path: projectPath, name: "contract", trustProject: false, addedAt: new Date().toISOString(),
    });
    const localManager = createSessionManager({
      config: probeConfig(piPath, dbPath, logDir),
      db,
      now: Date.now,
      launcher: { path: piPath, args: [] },
    });
    manager = localManager;

    const session = await localManager.create({ projectPath, title: PROBE_TITLE });

    try {
      report.modelState = await localManager.getModelState(session.id);
      const first = report.modelState.models[0];
      report.modelFields = first === undefined ? [] : Object.keys(first);
    } catch (error) {
      report.notes.push(`getModelState 失败：${errorMessage(error)}`);
    }

    try {
      const commands = await localManager.refreshCommands(session.id);
      report.commands = commands.map((command) => ({
        name: command.name,
        source: command.source,
        argumentHint: command.argumentHint ?? null,
      }));
    } catch (error) {
      report.notes.push(`refreshCommands 失败：${errorMessage(error)}`);
    }

    const snapshot = localManager.getSnapshot(session.id);
    if (snapshot !== null) {
      report.snapshot = { state: snapshot.state, entries: snapshot.entries.length };
      report.historyEvidence = snapshot.entries.length > 0;
      if (!report.historyEvidence) {
        report.notes.push("新会话没有聊天条目（entries=0）；历史可用性需在打开已有会话时另行核对");
      }
    }

    const promptMessage = promptArgument(process.argv.slice(2));
    if (promptMessage !== null) {
      const streaming = {
        prompted: true,
        deltaSeen: false,
        assistantText: null as string | null,
        completed: false,
        error: null as string | null,
      };
      report.streaming = streaming;
      try {
        await localManager.prompt(session.id, promptMessage);
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline) {
          streaming.deltaSeen = localManager.hasSeenAssistantDelta(session.id);
          const snap = localManager.getSnapshot(session.id);
          if (snap !== null) {
            const failure = snap.entries.find((entry) => {
              const details = entry.details;
              return entry.type === "system" && entry.temporary === true
                && typeof details === "object" && details !== null
                && (details as Record<string, unknown>).kind === "provider-error";
            });
            if (failure !== undefined) {
              streaming.error = failure.text;
              break;
            }
            const assistant = [...snap.entries].reverse().find(
              (entry) => entry.type === "assistant" && entry.text !== "",
            );
            if (assistant !== undefined) {
              streaming.assistantText = assistant.text;
              streaming.completed = snap.state.status !== "running";
              if (streaming.completed) break;
            }
            if (snap.state.error !== null) {
              streaming.error = snap.state.error;
              break;
            }
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
        streaming.deltaSeen = localManager.hasSeenAssistantDelta(session.id);
        if (streaming.assistantText === null && streaming.error === null) {
          streaming.error = "等待 assistant 文本超时（90s）";
        }
      } catch (error) {
        streaming.error = errorMessage(error);
      }
    } else {
      // 导出验证需要会话至少有一条消息（pi 拒绝导出空会话）。发送一条极短探测消息，
      // 等待 pi 把首条消息写盘后立即中止；不校验模型输出。
      try {
        await localManager.prompt(session.id, "m-pi contract probe");
        await waitForFile(session.sessionFile, 10_000);
      } catch (error) {
        report.notes.push(`导出准备消息失败：${errorMessage(error)}`);
      }
    }

    // 结束仍在运行的探测 prompt，确保导出读取到已落盘的会话文件。
    try {
      await localManager.abort(session.id);
    } catch {
      // 已经结束或进程已退出时忽略。
    }

    try {
      const result = await localManager.exportHtmlWithSource(session.id);
      exportedPath = result.path;
      report.export = {
        path: result.path,
        exists: existsSync(result.path),
        source: result.source,
      };
    } catch (error) {
      report.notes.push(`exportHtml 失败：${errorMessage(error)}`);
    }
  } catch (error) {
    report.error = errorMessage(error);
  } finally {
    if (manager !== undefined) {
      await manager.shutdown().catch((error: unknown) => {
        report.notes.push(`shutdown 失败：${errorMessage(error)}`);
      });
    }
    db?.close();
    if (exportedPath !== null) {
      try {
        rmSync(exportedPath, { force: true });
      } catch {
        // 清理失败不影响探测结果。
      }
    }
    rmSync(root, { recursive: true, force: true });
  }

  const missing = report.missing;
  if (report.modelState === null) {
    missing.push("modelState");
  } else {
    if (report.modelState.models.length === 0) missing.push("modelState.models");
    if (report.modelState.current === null) missing.push("modelState.current");
    if (report.modelState.thinkingLevels.length === 0) missing.push("modelState.thinkingLevels");
    if (report.modelState.currentThinkingLevel === null) missing.push("modelState.currentThinkingLevel");
  }
  if (report.commands === null) missing.push("commands");
  if (report.snapshot === null) missing.push("snapshot.state");
  if (report.export === null || !report.export.exists) missing.push("export.path");
  if (report.export?.source === "local") missing.push("export.source");
  if (report.streaming !== null) {
    if (report.streaming.assistantText === null) missing.push("streaming.assistantText");
    if (!report.streaming.deltaSeen) missing.push("streaming.deltaSeen");
    if (!report.streaming.completed) missing.push("streaming.completed");
  }
  if (report.error !== undefined) missing.push("session");

  report.ok = missing.length === 0;
  writeReport(report);
  return report.ok ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    writeReport({
      piPath: resolvePiPath(process.argv.slice(2)), piVersion: null, ok: false, modelState: null,
      modelFields: [],
      commands: null, snapshot: null, export: null, streaming: null,
      historyEvidence: false, missing: ["probe"], notes: [], error: errorMessage(error),
    });
    process.exitCode = 1;
  },
);
