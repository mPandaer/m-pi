import { expect, it } from "vitest";
import type { ChatEntry } from "../../src/shared/session.js";
import { toolActivity } from "../../client/src/core/process-activity.js";

function tool(toolName: string | undefined, details?: unknown): ChatEntry {
  return {
    id: "tool-1",
    type: "tool",
    text: "",
    toolCallId: "call-1",
    toolPhase: "running",
    ...(toolName === undefined ? {} : { toolName }),
    ...(details === undefined ? {} : { details }),
  };
}

it("bash 显示正在运行的命令", () => {
  expect(toolActivity(tool("bash", { arguments: { command: "pnpm test" } }))).toBe("正在运行 pnpm test");
});

it("bash 命令也可以从结果里读", () => {
  expect(toolActivity(tool("bash", { command: "npm run build", exitCode: 0 }))).toBe("正在运行 npm run build");
});

it("bash 命令截断到 40 字符", () => {
  const activity = toolActivity(tool("bash", {
    arguments: { command: "pnpm test --filter m-pi-server -- --coverage --watch=false" },
  }));
  expect(activity.startsWith("正在运行 ")).toBe(true);
  expect(activity.slice("正在运行 ".length)).toHaveLength(40);
  expect(activity.endsWith("…")).toBe(true);
});

it("edit 显示正在修改的文件名", () => {
  expect(toolActivity(tool("edit", { arguments: { path: "client/src/mobile/Composer.tsx" } })))
    .toBe("正在修改 Composer.tsx");
});

it("write 的路径从结果参数里取", () => {
  expect(toolActivity(tool("write", { filePath: "/tmp/m-pi/notes.md" }))).toBe("正在修改 notes.md");
  expect(toolActivity(tool("write", { arguments: { file_path: "a/b/c.txt" } }))).toBe("正在修改 c.txt");
});

it("其余工具只显示工具名", () => {
  expect(toolActivity(tool("read", { arguments: { path: "src/login.ts" } }))).toBe("正在运行 read");
});

it("取不到参数时退回正在执行", () => {
  expect(toolActivity(tool("edit"))).toBe("正在执行 edit");
  expect(toolActivity(tool("bash", { arguments: {} }))).toBe("正在执行 bash");
});

it("没有工具名时用工具代称", () => {
  expect(toolActivity(tool(undefined))).toBe("正在运行 工具");
});
