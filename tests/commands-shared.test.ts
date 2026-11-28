import { expect, it } from "vitest";
import { APP_COMMANDS, isTuiOnly, TUI_ONLY_COMMANDS } from "../src/shared/commands.js";
import { APP_COMMANDS as SERVER_APP_COMMANDS } from "../src/server/ws/app-commands.js";

it("前端与服务器共用同一份应用命令和 TUI 命令表", () => {
  expect(SERVER_APP_COMMANDS).toEqual(APP_COMMANDS);
  expect(TUI_ONLY_COMMANDS).toContain("/settings");
  expect(isTuiOnly("/settings")).toBe(true);
});
