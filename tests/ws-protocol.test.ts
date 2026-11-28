import { expect, it } from "vitest";
import { APP_COMMANDS, isTuiOnly, mergeCommands, TUI_ONLY_COMMANDS } from "../src/server/ws/app-commands.js";

it("应用命令表包含 spec 列出的全部应用命令", () => {
  expect(APP_COMMANDS.map((c) => c.name)).toEqual([
    "/new", "/resume", "/name", "/model", "/thinking", "/compact",
    "/session", "/export", "/copy", "/reload", "/help",
  ]);
  expect(APP_COMMANDS.every((c) => c.source === "app")).toBe(true);
});

it("pi 命令与应用命令同名时：有别名显示别名，否则隐藏", () => {
  const merged = mergeCommands([
    { name: "/name", source: "extension" },
    { name: "/model", source: "extension", aliases: ["/m"] },
    { name: "/deploy", source: "prompt" },
  ]);
  expect(merged.map((c) => c.name)).toEqual([...APP_COMMANDS.map((c) => c.name), "/m", "/deploy"]);
});

it("TUI 独有命令被识别且不在命令表里", () => {
  expect(TUI_ONLY_COMMANDS).toContain("/settings");
  expect(isTuiOnly("/settings")).toBe(true);
  expect(isTuiOnly("/deploy")).toBe(false);
  expect(mergeCommands([]).some((c) => TUI_ONLY_COMMANDS.includes(c.name))).toBe(false);
});
