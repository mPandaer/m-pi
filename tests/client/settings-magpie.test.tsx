// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MagpieStatus } from "../../src/shared/magpie.js";
import { SettingsShell } from "../../client/src/components/settings/SettingsShell.js";

const UNCONFIGURED: MagpieStatus = {
  configured: false,
  pageReachable: false,
  gatewayReachable: false,
  proxyListening: false,
  foreignProviders: 0,
};
const ONLINE: MagpieStatus = {
  configured: true,
  pageReachable: true,
  gatewayReachable: true,
  version: "0.1.5447",
  proxyListening: true,
  foreignProviders: 0,
  embedUrl: "http://m-pi.example:8788/?theme=dark",
};
const FRAME_TITLE = "magpie 供应商与模型";
const OPEN_IN_NEW_TAB = "在新标签页打开";

function respondWith(status: MagpieStatus): void {
  vi.mocked(globalThis.fetch).mockImplementationOnce(async (input) => {
    if (input !== "/api/magpie") throw new Error(`Unexpected request: ${input}`);
    return Response.json(status);
  });
}

beforeEach(() => {
  vi.stubGlobal("innerWidth", 1280);
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("未配置 magpie 时显示配置示例，不显示 iframe", async () => {
  respondWith({ ...UNCONFIGURED, notice: "magpie 未配置；请完成配置后重启 m-pi。" });
  render(<SettingsShell onBack={vi.fn()} />);

  expect(await screen.findByRole("heading", { name: "magpie 尚未配置" })).toBeInTheDocument();
  expect(screen.getByText("magpie serve --web=127.0.0.1:3430")).toBeInTheDocument();
  expect(screen.getByText("MAGPIE_WEB_KEY=<16+ 位>")).toBeInTheDocument();
  expect(screen.getByText(/npm run set-magpie -- --page-url .* --page-key -/)).toBeInTheDocument();
  expect(screen.getByText("配置完成后需要重启 m-pi。")).toBeInTheDocument();
  expect(screen.queryByTitle(FRAME_TITLE)).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: OPEN_IN_NEW_TAB })).not.toBeInTheDocument();
});

it("显示 magpie iframe、常驻回调提示、版本、状态和原有供应商说明", async () => {
  respondWith({ ...ONLINE, foreignProviders: 2 });
  render(<SettingsShell onBack={vi.fn()} />);

  const hint = screen.getByText(/复制那条完整地址，粘回 magpie 的「Callback URL」框。/);
  const frame = await screen.findByTitle(FRAME_TITLE);
  expect(frame).toHaveAttribute("src", ONLINE.embedUrl);
  expect(frame).not.toHaveAttribute("sandbox");
  expect(hint.compareDocumentPosition(frame) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByRole("heading", { name: "模型与供应商" })).toBeInTheDocument();
  expect(screen.getByText("magpie 0.1.5447")).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "magpie 在线" })).toBeInTheDocument();
  expect(screen.getByText(/原有 2 个供应商仍在 models\.json 里/)).toBeInTheDocument();
  const open = screen.getByRole("link", { name: OPEN_IN_NEW_TAB });
  expect(open).toHaveAttribute("href", ONLINE.embedUrl);
  expect(open).toHaveAttribute("target", "_blank");
  expect(open).toHaveTextContent("在新标签页打开 ↗");
  expect(globalThis.fetch).toHaveBeenCalledWith("/api/magpie", {
    method: "GET",
    credentials: "same-origin",
  });
});

it("HTTPS 部署没有 embedUrl 时只显示 notice，不提供 iframe 或新标签页入口", async () => {
  const notice = "HTTPS 部署暂不支持嵌入 magpie。";
  respondWith({ ...ONLINE, embedUrl: undefined, notice });
  render(<SettingsShell onBack={vi.fn()} />);

  expect(await screen.findByText(notice)).toHaveAttribute("role", "status");
  expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
  expect(screen.queryByTitle(FRAME_TITLE)).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: OPEN_IN_NEW_TAB })).not.toBeInTheDocument();
});

it("窄屏保留返回会话入口，新标签页动作只显示有无障碍名称的图标", async () => {
  vi.stubGlobal("innerWidth", 390);
  respondWith(ONLINE);
  const onBack = vi.fn();
  render(<SettingsShell onBack={onBack} />);

  const frame = await screen.findByTitle(FRAME_TITLE);
  expect(frame).toHaveClass("min-h-0", "w-full", "flex-1", "border-0");
  expect(screen.getByRole("link", { name: OPEN_IN_NEW_TAB })).toHaveTextContent(/^↗$/);
  expect(screen.queryByText(/原有 \d+ 个供应商/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "← 返回会话" }));
  expect(onBack).toHaveBeenCalledOnce();
});

it("magpie 不可达时保留 iframe，重试会重新加载状态", async () => {
  const notice = "magpie 未运行；请运行 magpie serve --web 启动。";
  respondWith({ ...ONLINE, pageReachable: false, gatewayReachable: false, notice });
  respondWith(ONLINE);
  render(<SettingsShell onBack={vi.fn()} />);

  expect(await screen.findByText(notice)).toHaveAttribute("role", "status");
  expect(screen.getByRole("img", { name: "magpie 离线" })).toBeInTheDocument();
  expect(screen.getByTitle(FRAME_TITLE)).toHaveAttribute("src", ONLINE.embedUrl);
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByRole("img", { name: "magpie 在线" })).toBeInTheDocument();
  expect(globalThis.fetch).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(notice)).not.toBeInTheDocument();
});

it("状态请求失败时显示 magpie 未运行，并允许重试", async () => {
  vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError("Network error"));
  respondWith(ONLINE);
  render(<SettingsShell onBack={vi.fn()} />);

  expect(await screen.findByText(/magpie 未运行/)).toHaveAttribute("role", "status");
  expect(screen.queryByTitle(FRAME_TITLE)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByTitle(FRAME_TITLE)).toBeInTheDocument();
});
