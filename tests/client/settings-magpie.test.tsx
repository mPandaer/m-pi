// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildMagpieStatus } from "../../src/server/magpie/status.js";
import { defaultConfig } from "../../src/server/config.js";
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
  localStorage.removeItem("m-pi.magpieMigrationDismissed");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("未配置 magpie 时显示配置示例，不显示 iframe", async () => {
  respondWith({ ...UNCONFIGURED, notice: "magpie 未配置；请完成配置后重启 m-pi。" });
  render(<SettingsShell onBack={vi.fn()} />);

  expect(await screen.findByRole("heading", { name: "magpie 尚未配置" })).toBeInTheDocument();
  const startup = screen.getByText(/^export MAGPIE_WEB_KEY=/);
  expect(startup.textContent).toBe("export MAGPIE_WEB_KEY='<替换为实际密钥>'\nmagpie serve --web=127.0.0.1:3430");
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
  expect(screen.getByText(/新模型会在新会话或重连后出现在模型选择器中/)).toBeInTheDocument();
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

it("关闭迁移提示后，重新进入设置不再显示", async () => {
  const status = { ...ONLINE, foreignProviders: 2 };
  const migration = /原有 2 个供应商仍在 models\.json 里/;
  respondWith(status);
  const firstVisit = render(<SettingsShell onBack={vi.fn()} />);
  expect(await screen.findByText(migration)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "关闭供应商迁移提示" }));
  expect(screen.queryByText(migration)).not.toBeInTheDocument();
  expect(localStorage.getItem("m-pi.magpieMigrationDismissed")).toBe("1");
  firstVisit.unmount();
  respondWith(status);
  render(<SettingsShell onBack={vi.fn()} />);
  await screen.findByTitle(FRAME_TITLE);
  expect(screen.queryByText(migration)).not.toBeInTheDocument();
});

it("HTTPS 部署没有 embedUrl 时只显示 notice，不提供 iframe 或新标签页入口", async () => {
  const notice = "HTTPS 部署暂不支持嵌入 magpie。";
  respondWith(buildMagpieStatus({
    config: {
      ...defaultConfig({ HOME: "/tmp" }),
      secureCookie: true,
      magpie: { pageUrl: "http://127.0.0.1:3430", pageKey: "fake-magpie-page-key" },
    },
    runtime: { proxyPort: 8788 },
    probe: ONLINE,
    requestHost: "m-pi.example:8787",
    foreignProviders: 0,
  }));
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
  expect(screen.getByTestId("settings-shell")).toHaveClass("pb-[max(0px,env(safe-area-inset-bottom,0px))]");
  expect(screen.getByRole("link", { name: OPEN_IN_NEW_TAB })).toHaveTextContent(/^↗$/);
  expect(screen.getByRole("button", { name: "刷新 magpie 状态" })).toHaveClass("min-w-11", "min-h-11");
  expect(screen.queryByText(/原有 \d+ 个供应商/)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "← 返回会话" }));
  expect(onBack).toHaveBeenCalledOnce();
});

it("magpie 在线时也可以手动重新加载 iframe", async () => {
  respondWith(ONLINE);
  render(<SettingsShell onBack={vi.fn()} />);

  const frame = await screen.findByTitle(FRAME_TITLE);
  expect(frame).toHaveAttribute("data-reload-token", "1");
  const reload = screen.getByRole("button", { name: "重新加载 magpie 页面" });
  expect(reload).toHaveClass("min-w-11", "min-h-11");
  fireEvent.click(reload);
  const reloaded = screen.getByTitle(FRAME_TITLE);
  expect(reloaded).toHaveAttribute("src", ONLINE.embedUrl);
  expect(reloaded).toHaveAttribute("data-reload-token", "2");
  expect(reloaded).not.toBe(frame);
  expect(globalThis.fetch).toHaveBeenCalledOnce();
});

it("magpie 恢复时重载同一 URL 的 iframe，普通状态刷新保留 iframe", async () => {
  const notice = "magpie 未运行；请运行 magpie serve --web 启动。";
  const offline = { ...ONLINE, pageReachable: false, gatewayReachable: false, notice };
  respondWith(offline);
  respondWith(ONLINE);
  respondWith(ONLINE);
  respondWith(offline);
  respondWith(offline);
  render(<SettingsShell onBack={vi.fn()} />);

  const refresh = screen.getByRole("button", { name: "刷新 magpie 状态" });
  expect(refresh).toBeDisabled();
  expect(await screen.findByText(notice)).toHaveAttribute("role", "status");
  expect(screen.getByRole("img", { name: "magpie 离线" })).toBeInTheDocument();
  const offlineFrame = screen.getByTitle(FRAME_TITLE);
  expect(offlineFrame).toHaveAttribute("src", ONLINE.embedUrl);
  expect(offlineFrame).toHaveAttribute("data-reload-token", "0");

  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(refresh).toBeDisabled();
  expect(await screen.findByRole("img", { name: "magpie 在线" })).toBeInTheDocument();
  const recoveredFrame = screen.getByTitle(FRAME_TITLE);
  expect(recoveredFrame).toHaveAttribute("src", ONLINE.embedUrl);
  expect(recoveredFrame).toHaveAttribute("data-reload-token", "1");
  expect(recoveredFrame).not.toBe(offlineFrame);
  expect(screen.queryByText(notice)).not.toBeInTheDocument();

  fireEvent.click(refresh);
  expect(refresh).toBeDisabled();
  await waitFor(() => expect(refresh).toBeEnabled());
  expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  expect(screen.getByTitle(FRAME_TITLE)).toBe(recoveredFrame);
  expect(recoveredFrame).toHaveAttribute("data-reload-token", "1");

  fireEvent.click(refresh);
  expect(await screen.findByText(notice)).toBeInTheDocument();
  fireEvent.click(refresh);
  expect(refresh).toBeDisabled();
  expect(screen.getByRole("button", { name: "重试" })).toBeDisabled();
  await waitFor(() => expect(refresh).toBeEnabled());
  expect(globalThis.fetch).toHaveBeenCalledTimes(5);
  expect(screen.getByText(notice)).toBeInTheDocument();
  expect(screen.getByTitle(FRAME_TITLE)).toBe(recoveredFrame);
  expect(recoveredFrame).toHaveAttribute("data-reload-token", "1");
});

it("magpie 恢复时，即使仍有版本提示，也会重载同一 URL 的 iframe", async () => {
  const offline = "magpie 未运行";
  const advisory = "magpie 嵌入未在该版本上验证。";
  respondWith({ ...ONLINE, pageReachable: false, notice: offline });
  respondWith({ ...ONLINE, version: "0.1.5000", notice: advisory });
  respondWith(ONLINE);
  render(<SettingsShell onBack={vi.fn()} />);

  const offlineFrame = await screen.findByTitle(FRAME_TITLE);
  expect(offlineFrame).toHaveAttribute("src", ONLINE.embedUrl);
  expect(offlineFrame).toHaveAttribute("data-reload-token", "0");
  fireEvent.click(screen.getByRole("button", { name: "重试" }));

  expect(await screen.findByText(advisory)).toHaveAttribute("role", "status");
  const recoveredFrame = screen.getByTitle(FRAME_TITLE);
  expect(recoveredFrame).toHaveAttribute("src", ONLINE.embedUrl);
  expect(recoveredFrame).toHaveAttribute("data-reload-token", "1");
  expect(recoveredFrame).not.toBe(offlineFrame);

  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(screen.queryByText(advisory)).not.toBeInTheDocument());
  expect(screen.getByTitle(FRAME_TITLE)).toBe(recoveredFrame);
  expect(recoveredFrame).toHaveAttribute("data-reload-token", "1");
});

it("刷新失败时保留已有 iframe，下一次刷新成功后清除错误", async () => {
  respondWith(ONLINE);
  vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError("Network error"));
  respondWith(ONLINE);
  render(<SettingsShell onBack={vi.fn()} />);

  const frame = await screen.findByTitle(FRAME_TITLE);
  const initialToken = frame.getAttribute("data-reload-token");
  expect(initialToken).toBe("1");
  const refresh = screen.getByRole("button", { name: "刷新 magpie 状态" });
  fireEvent.click(refresh);
  await waitFor(() => expect(refresh).toBeEnabled());
  expect(screen.getByTitle(FRAME_TITLE)).toBe(frame);
  expect(frame).toHaveAttribute("data-reload-token", initialToken);
  expect(screen.getByRole("alert")).toHaveTextContent("无法刷新 magpie 状态");

  fireEvent.click(refresh);
  await waitFor(() => expect(refresh).toBeEnabled());
  expect(globalThis.fetch).toHaveBeenCalledTimes(3);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByTitle(FRAME_TITLE)).toBe(frame);
  expect(frame).toHaveAttribute("data-reload-token", initialToken);
});

it("首次请求失败时显示 magpie 未运行，并允许重试", async () => {
  vi.mocked(globalThis.fetch).mockRejectedValueOnce(new TypeError("Network error"));
  respondWith(ONLINE);
  render(<SettingsShell onBack={vi.fn()} />);

  expect(await screen.findByText(/magpie 未运行/)).toHaveAttribute("role", "status");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByTitle(FRAME_TITLE)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  expect(await screen.findByTitle(FRAME_TITLE)).toHaveAttribute("data-reload-token", "1");
});
