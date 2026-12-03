// @vitest-environment jsdom
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { MagpieStatus } from "../../src/shared/magpie.js";
import { SettingsShell } from "../../client/src/components/settings/SettingsShell.js";

const STATUS: MagpieStatus = {
  configured: true,
  pageReachable: true,
  gatewayReachable: true,
  proxyListening: true,
  foreignProviders: 0,
  embedUrl: "http://m-pi.example:8788/?theme=dark",
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("设置页缩窄至 390px 时保留设置标题、返回会话入口和 iframe", async () => {
  vi.spyOn(globalThis, "fetch");
  vi.mocked(globalThis.fetch).mockImplementation(async (input) => {
    if (input === "/api/magpie") return Response.json(STATUS);
    throw new Error(`Unexpected request: ${input}`);
  });
  vi.stubGlobal("innerWidth", 1280);
  const onBack = vi.fn();
  render(<SettingsShell onBack={onBack} />);

  const frame = await screen.findByTitle("magpie 供应商与模型");
  vi.stubGlobal("innerWidth", 390);
  fireEvent(window, new Event("resize"));

  const shell = screen.getByTestId("settings-shell");
  const header = within(shell).getByRole("banner");
  const main = within(shell).getByRole("main");
  expect(shell).toHaveClass("h-[var(--mpi-app-height,100dvh)]", "overflow-hidden");
  expect(header).toHaveClass("shrink-0");
  expect(within(header).getByText("设置")).toBeInTheDocument();
  expect(within(main).getByRole("heading", { name: "模型与供应商" })).toBeInTheDocument();
  expect(main).toHaveClass("min-h-0", "overflow-hidden");
  expect(main).toContainElement(frame);
  expect(within(shell).queryByRole("navigation", { name: "设置" })).not.toBeInTheDocument();
  fireEvent.click(within(header).getByRole("button", { name: "← 返回会话" }));
  expect(onBack).toHaveBeenCalledOnce();
});
