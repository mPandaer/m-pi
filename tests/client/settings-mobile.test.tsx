// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ProvidersResponse } from "../../src/shared/providers.js";
import { SettingsShell } from "../../client/src/components/settings/SettingsShell.js";

const OVERVIEW: ProvidersResponse = {
  file: { path: "/a/models.json", state: "managed", revision: "sha256:x" },
  providers: [{
    kind: "custom",
    id: "relay",
    name: "Relay",
    api: "openai-completions",
    baseUrl: "https://relay.example.com/v1",
    models: [{ id: "m1" }],
  }],
  external: [],
  backups: [],
};

function resize(width: number): void {
  vi.stubGlobal("innerWidth", width);
  fireEvent(window, new Event("resize"));
}

async function openSettings(width: number) {
  resize(width);
  const onBack = vi.fn();
  render(<SettingsShell onBack={onBack} />);
  return { row: await screen.findByRole("button", { name: /Relay/ }), onBack };
}

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json(OVERVIEW));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("设置页缩窄至 390px 时只渲染供应商列表，没有竖签和表单", async () => {
  const { onBack } = await openSettings(1280);
  resize(390);

  const shell = screen.getByTestId("settings-shell");
  expect(shell).toHaveClass("h-[100dvh]");
  expect(within(shell).getByTestId("provider-list")).toBeInTheDocument();
  expect(within(shell).queryByTestId("provider-detail")).not.toBeInTheDocument();
  expect(within(shell).queryByRole("textbox")).not.toBeInTheDocument();
  expect(within(shell).queryByRole("navigation", { name: "设置" })).not.toBeInTheDocument();
  fireEvent.click(within(shell).getByRole("button", { name: "← 返回会话" }));
  expect(onBack).toHaveBeenCalledOnce();
});

it("窄屏点击供应商只渲染详情，提供返回按钮", async () => {
  const { row } = await openSettings(390);
  fireEvent.click(row);

  expect(screen.queryByTestId("provider-list")).not.toBeInTheDocument();
  const detail = screen.getByTestId("provider-detail");
  expect(within(detail).getByRole("heading", { name: "Relay" })).toBeInTheDocument();
  expect(within(detail).getByRole("button", { name: "← 返回" })).toBeInTheDocument();
});

it("窄屏从供应商详情返回时恢复列表并卸载详情", async () => {
  const { row } = await openSettings(390);
  fireEvent.click(row);
  fireEvent.click(screen.getByRole("button", { name: "← 返回" }));

  expect(screen.getByTestId("provider-list")).toBeInTheDocument();
  expect(screen.queryByTestId("provider-detail")).not.toBeInTheDocument();
});

it("1280px 桌面保留竖签并同时渲染供应商列表和详情栏", async () => {
  const { row } = await openSettings(1280);
  expect(screen.getByRole("navigation", { name: "设置" })).toBeInTheDocument();
  expect(screen.getByTestId("provider-detail")).toHaveTextContent("选择一个供应商查看详情");
  fireEvent.click(row);

  expect(screen.getByTestId("provider-list")).toContainElement(row);
  const detail = screen.getByTestId("provider-detail");
  expect(within(detail).getByRole("heading", { name: "Relay" })).toBeInTheDocument();
  expect(within(detail).queryByRole("button", { name: "← 返回" })).not.toBeInTheDocument();
});

it("窄屏详情点击编辑后才显示含保存和取消的固定底部操作条", async () => {
  const { row } = await openSettings(390);
  fireEvent.click(row);
  expect(screen.queryByTestId("provider-actions")).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  const actions = within(screen.getByTestId("provider-detail")).getByTestId("provider-actions");
  expect(actions.className).toMatch(/\b(?:sticky|fixed)\b/);
  expect(within(actions).getByRole("button", { name: "保存" })).toBeEnabled();
  fireEvent.click(within(actions).getByRole("button", { name: "取消" }));
  expect(screen.queryByTestId("provider-actions")).not.toBeInTheDocument();
});
