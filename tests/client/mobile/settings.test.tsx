// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MagpieStatus } from "../../../src/shared/magpie.js";
import type { NewSessionDefaults } from "../../../src/shared/session.js";
import { signOut } from "../../../client/src/core/store/auth.js";
import { useAppStore } from "../../../client/src/core/store/app.js";
import { useSessionStore } from "../../../client/src/core/store/session.js";
import { MagpieScreen } from "../../../client/src/mobile/MagpieScreen.js";
import { MobileShell } from "../../../client/src/mobile/MobileShell.js";
import { SettingsScreen, type SettingsScreenProps } from "../../../client/src/mobile/SettingsScreen.js";
import { useTopLayer } from "../../../client/src/mobile/useTopLayer.js";

// 退出登录会清掉登录态，测试只关心是否被调用。
vi.mock("../../../client/src/core/store/auth.js", () => ({ signOut: vi.fn(async () => undefined) }));

const ONLINE: MagpieStatus = {
  configured: true,
  pageReachable: true,
  gatewayReachable: true,
  proxyListening: true,
  foreignProviders: 0,
  embedUrl: "http://m-pi.example:8788/?theme=dark",
};
const UNCONFIGURED: MagpieStatus = {
  configured: false,
  pageReachable: false,
  gatewayReachable: false,
  proxyListening: false,
  foreignProviders: 0,
};
const DEFAULT_MODEL: NewSessionDefaults = { provider: "anthropic", modelId: "claude-sonnet-4.5" };
const FRAME_TITLE = "magpie 供应商与模型";

interface Routes {
  magpie?: MagpieStatus;
  defaults?: NewSessionDefaults | null;
}

/** 设置页与嵌入页共享的接口桩：`/api/magpie` 与 `/api/settings/new-session-default`。 */
function installFetch(routes: Routes = {}): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url === "/api/magpie") return Response.json(routes.magpie ?? ONLINE);
    if (url === "/api/settings/new-session-default") return Response.json(routes.defaults ?? null);
    throw new Error(`Unexpected request: ${url}`);
  });
}

/** MobileShell 会建立会话连接；测试里只需要一个不会真连网的 WebSocket。 */
class SilentWebSocket {
  static readonly OPEN = 1;
  readonly readyState = 1;
  binaryType = "";
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  send(): void {}
  close(): void {}
}

/** 设置页的浮层由手机壳统一管理；单独渲染时用真实的浮层 hook 起一个最小的壳。 */
function SettingsHarness(props: Omit<SettingsScreenProps, "topLayer">) {
  const topLayer = useTopLayer(false);
  return <SettingsScreen {...props} topLayer={topLayer} />;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal("WebSocket", SilentWebSocket);
  useAppStore.setState({
    projects: [],
    sessions: [],
    optimisticIds: [],
    selectedSessionId: null,
    selectedProjectPath: null,
    needsAction: {},
  });
  useSessionStore.setState({
    views: new Map(),
    visibleId: null,
    hot: [],
    connection: "connecting",
    protocol: "connecting",
    error: null,
    commandResult: null,
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("设置页分三组：模型、账号、关于", async () => {
  installFetch({ defaults: DEFAULT_MODEL });
  render(<SettingsHarness onBack={vi.fn()} onOpenMagpie={vi.fn()} />);

  expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "← 会话" })).toBeInTheDocument();

  const model = screen.getByRole("region", { name: "模型" });
  expect(within(model).getByRole("button", { name: /^模型与供应商/ })).toBeInTheDocument();
  // 右侧值来自 /api/magpie：在线/离线只取页面可达性。
  expect(await within(model).findByText("magpie 在线")).toBeInTheDocument();
  expect(within(model).getByText("新会话默认模型")).toBeInTheDocument();
  expect(await within(model).findByText("anthropic/claude-sonnet-4.5")).toBeInTheDocument();

  const account = screen.getByRole("region", { name: "账号" });
  expect(within(account).getByRole("button", { name: "退出登录" })).toHaveClass("text-[var(--mpi-danger)]");

  const about = screen.getByRole("region", { name: "关于" });
  expect(within(about).getByText("版本")).toBeInTheDocument();
  // 没有构建时版本来源时显示项目名，不编造版本号。
  expect(within(about).getByText("m-pi")).toBeInTheDocument();
});

it("新会话默认模型是只读状态行，不提供点击入口", async () => {
  installFetch({ defaults: DEFAULT_MODEL });
  render(<SettingsHarness onBack={vi.fn()} onOpenMagpie={vi.fn()} />);

  const model = screen.getByRole("region", { name: "模型" });
  expect(await within(model).findByText("anthropic/claude-sonnet-4.5")).toBeInTheDocument();
  expect(within(model).queryByRole("button", { name: /新会话默认模型/ })).not.toBeInTheDocument();
  expect(within(model).queryByRole("button", { name: /anthropic\/claude-sonnet-4\.5/ })).not.toBeInTheDocument();
  expect(within(model).getByText("在会话的模型选择器里用「设为默认」修改")).toBeInTheDocument();
});

it("没有新会话默认时显示跟随 pi 默认", async () => {
  installFetch({ defaults: null });
  render(<SettingsHarness onBack={vi.fn()} onOpenMagpie={vi.fn()} />);

  const model = screen.getByRole("region", { name: "模型" });
  expect(await within(model).findByText("跟随 pi 默认")).toBeInTheDocument();
});

it("退出登录需要二次确认，确认后调用 signOut", async () => {
  installFetch();
  render(<SettingsHarness onBack={vi.fn()} onOpenMagpie={vi.fn()} />);

  fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
  const sheet = screen.getByRole("dialog", { name: "退出登录" });
  expect(within(sheet).getByText(/退出后需要重新输入口令才能继续使用 m-pi/)).toBeInTheDocument();
  expect(signOut).not.toHaveBeenCalled();

  fireEvent.click(within(sheet).getByRole("button", { name: "取消" }));
  expect(screen.queryByRole("dialog", { name: "退出登录" })).not.toBeInTheDocument();
  expect(signOut).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
  const confirm = screen.getByRole("dialog", { name: "退出登录" });
  fireEvent.click(within(confirm).getByRole("button", { name: /^退出/ }));
  expect(signOut).toHaveBeenCalledOnce();
});

it("退出确认默认焦点在取消上，不会直接落在危险项", async () => {
  installFetch();
  render(<SettingsHarness onBack={vi.fn()} onOpenMagpie={vi.fn()} />);

  fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
  const sheet = screen.getByRole("dialog", { name: "退出登录" });
  expect(document.activeElement).toBe(within(sheet).getByRole("button", { name: "取消" }));
  expect(document.activeElement).not.toBe(within(sheet).getByRole("button", { name: /^退出/ }));
});

it("进入模型与供应商后顶部只有返回和 ⓘ，说明收进弹层", async () => {
  installFetch({ magpie: { ...ONLINE, foreignProviders: 2, version: "0.1.5447" } });
  const onBack = vi.fn();
  render(<MagpieScreen onBack={onBack} />);

  const frame = await screen.findByTitle(FRAME_TITLE);
  expect(frame).toHaveAttribute("src", ONLINE.embedUrl);
  // iframe 撑满内容区剩余高度。
  expect(frame).toHaveClass("min-h-0", "w-full", "flex-1", "border-0");
  expect(screen.getByRole("heading", { name: "模型与供应商" })).toBeInTheDocument();

  const header = screen.getByRole("banner");
  expect(within(header).getAllByRole("button")).toHaveLength(2);
  expect(within(header).queryByRole("button", { name: "刷新 magpie 状态" })).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: /在新标签页打开/ })).not.toBeInTheDocument();

  // 说明段落不再铺在页面里。
  expect(screen.queryByText(/Callback URL/)).not.toBeInTheDocument();
  expect(screen.queryByText(/新模型会在新会话或重连后/)).not.toBeInTheDocument();
  expect(screen.queryByText(/原有 2 个供应商/)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "关于这个页面" }));
  const info = screen.getByRole("dialog", { name: "关于这个页面" });
  expect(within(info).getByText(/Callback URL/)).toBeInTheDocument();
  expect(within(info).getByText(/新模型会在新会话或重连后出现在模型选择器中/)).toBeInTheDocument();
  expect(within(info).getByText(/原有 2 个供应商仍在 models\.json 里/)).toBeInTheDocument();
  expect(within(info).queryByText(/export MAGPIE_WEB_KEY=/)).not.toBeInTheDocument();

  fireEvent.click(within(info).getByRole("button", { name: "知道了" }));
  expect(screen.queryByRole("dialog", { name: "关于这个页面" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "← 设置" }));
  expect(onBack).toHaveBeenCalledOnce();
});

it("ⓘ 弹层底部提供刷新状态、重新加载页面与在新标签页打开，点击各自生效", async () => {
  installFetch();
  render(<MagpieScreen onBack={vi.fn()} />);

  const original = await screen.findByTitle(FRAME_TITLE);
  // 首读也会从「未知」迁到在线，所以这里不假定初始 token，只比较前后。
  const tokenBefore = Number(original.getAttribute("data-reload-token"));

  fireEvent.click(screen.getByRole("button", { name: "关于这个页面" }));
  const info = screen.getByRole("dialog", { name: "关于这个页面" });
  const refresh = within(info).getByRole("button", { name: "刷新状态" });
  const reload = within(info).getByRole("button", { name: "重新加载页面" });
  const open = within(info).getByRole("link", { name: /在新标签页打开/ });
  for (const action of [refresh, reload, open]) expect(action).toHaveClass("min-h-11");

  // 新标签页打开直指嵌入地址。
  expect(open).toHaveAttribute("href", ONLINE.embedUrl);
  expect(open).toHaveAttribute("target", "_blank");
  expect(open).toHaveAttribute("rel", "noopener noreferrer");

  // 刷新状态与桌面一致：读取中禁用，读完恢复。
  fireEvent.click(refresh);
  expect(refresh).toBeDisabled();
  await waitFor(() => expect(refresh).toBeEnabled());

  // 重新加载页面换 key 重建 iframe，src 不变。
  fireEvent.click(reload);
  await waitFor(() => expect(screen.getByTitle(FRAME_TITLE)).toHaveAttribute("data-reload-token", String(tokenBefore + 1)));
  const reloaded = screen.getByTitle(FRAME_TITLE);
  expect(reloaded).not.toBe(original);
  expect(reloaded).toHaveAttribute("src", ONLINE.embedUrl);
});

it("未配置时主屏只有一行状态与空态卡片，配置步骤只在 ⓘ 里", async () => {
  installFetch({ magpie: { ...UNCONFIGURED, notice: "magpie 未配置；请运行 m-pi set-magpie 完成配置，然后重启 m-pi。" } });
  render(<MagpieScreen onBack={vi.fn()} />);

  // 主屏只有一行状态与空态卡片，不铺启动步骤。
  expect(await screen.findByText("magpie 未配置")).toHaveAttribute("role", "status");
  expect(screen.getByRole("heading", { name: "magpie 尚未配置" })).toBeInTheDocument();
  expect(screen.queryByTitle(FRAME_TITLE)).not.toBeInTheDocument();
  expect(screen.queryByText(/export MAGPIE_WEB_KEY=/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "查看配置方法" }));
  const info = screen.getByRole("dialog", { name: "关于这个页面" });
  expect(within(info).getByText(/export MAGPIE_WEB_KEY=/)).toBeInTheDocument();
  expect(within(info).getByText(/npm run set-magpie -- --page-url .* --page-key -/)).toBeInTheDocument();
  expect(within(info).getByText("配置完成后需要重启 m-pi。")).toBeInTheDocument();
  expect(within(info).queryByText(/Callback URL/)).not.toBeInTheDocument();
  expect(within(info).queryByText(/新模型会在新会话或重连后/)).not.toBeInTheDocument();
  // 没有嵌入地址时只能刷新状态。
  expect(within(info).getByRole("button", { name: "刷新状态" })).toBeInTheDocument();
  expect(within(info).queryByRole("button", { name: "重新加载页面" })).not.toBeInTheDocument();
  expect(within(info).queryByRole("link", { name: /在新标签页打开/ })).not.toBeInTheDocument();
});

it("magpie 离线时主屏只有一行状态，说明与刷新动作收在 ⓘ，恢复后重载同一 URL 的 iframe", async () => {
  const offline: MagpieStatus = {
    ...ONLINE,
    pageReachable: false,
    gatewayReachable: false,
    notice: "magpie 未运行；请运行 magpie serve --web 启动。",
  };
  let current = offline;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input) === "/api/magpie") return Response.json(current);
    throw new Error(`Unexpected request: ${String(input)}`);
  });
  render(<MagpieScreen onBack={vi.fn()} />);

  // 离线时主屏只显示一行「magpie 离线」，不再列步骤，也没有主屏重试按钮。
  expect(await screen.findByText("magpie 离线")).toHaveAttribute("role", "status");
  expect(screen.queryByText("magpie 未运行；请运行 magpie serve --web 启动。")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
  const offlineFrame = screen.getByTitle(FRAME_TITLE);
  expect(offlineFrame).toHaveAttribute("data-reload-token", "0");

  fireEvent.click(screen.getByRole("button", { name: "关于这个页面" }));
  const info = screen.getByRole("dialog", { name: "关于这个页面" });
  expect(within(info).getByText("magpie 未运行；请运行 magpie serve --web 启动。")).toBeInTheDocument();

  current = ONLINE;
  fireEvent.click(within(info).getByRole("button", { name: "刷新状态" }));
  // iframe 一直在：恢复时换 key 重载同一 URL，所以要等新的 reload token。
  await waitFor(() => expect(screen.getByTitle(FRAME_TITLE)).toHaveAttribute("data-reload-token", "1"));
  const recoveredFrame = screen.getByTitle(FRAME_TITLE);
  expect(recoveredFrame).toHaveAttribute("src", ONLINE.embedUrl);
  expect(recoveredFrame).not.toBe(offlineFrame);
  expect(within(info).queryByText("magpie 未运行；请运行 magpie serve --web 启动。")).not.toBeInTheDocument();
  expect(screen.getByText("magpie 在线")).toHaveAttribute("role", "status");
});

it("首次读取 magpie 状态失败时主屏一行离线，说明与刷新动作在 ⓘ 里", async () => {
  let failed = false;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    if (String(input) !== "/api/magpie") throw new Error(`Unexpected request: ${String(input)}`);
    if (!failed) {
      failed = true;
      throw new TypeError("Network error");
    }
    return Response.json(ONLINE);
  });
  render(<MagpieScreen onBack={vi.fn()} />);

  expect(await screen.findByText("magpie 离线")).toHaveAttribute("role", "status");
  expect(screen.queryByText(/magpie 未运行/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
  expect(screen.queryByTitle(FRAME_TITLE)).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "关于这个页面" }));
  const info = screen.getByRole("dialog", { name: "关于这个页面" });
  expect(within(info).getByText("magpie 未运行；无法读取状态，请重试。")).toBeInTheDocument();
  fireEvent.click(within(info).getByRole("button", { name: "刷新状态" }));
  await waitFor(() => expect(screen.getByTitle(FRAME_TITLE)).toHaveAttribute("data-reload-token", "1"));
});

it("抽屉里的设置入口进入设置页，再进 magpie 并逐级返回会话", async () => {
  installFetch({ defaults: DEFAULT_MODEL });
  render(<MobileShell />);

  fireEvent.click(screen.getByRole("button", { name: "打开项目列表" }));
  fireEvent.click(within(screen.getByTestId("mobile-drawer")).getByRole("button", { name: "设置" }));

  // 整屏替换：抽屉随会话屏一起卸载，不叠在设置页上。
  expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();
  expect(screen.queryByTestId("mobile-drawer")).not.toBeInTheDocument();
  expect(screen.getByTestId("mobile-shell")).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: /^模型与供应商/ }));
  expect(await screen.findByTitle(FRAME_TITLE)).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "← 设置" }));
  expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();

  fireEvent.click(screen.getByRole("button", { name: "← 会话" }));
  expect(screen.getByRole("button", { name: "打开项目列表" })).toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "设置" })).not.toBeInTheDocument();
});

it("退出确认打开时返回会话，再进设置不会自己弹回来", async () => {
  installFetch({ defaults: DEFAULT_MODEL });
  render(<MobileShell />);

  fireEvent.click(screen.getByRole("button", { name: "打开项目列表" }));
  fireEvent.click(within(screen.getByTestId("mobile-drawer")).getByRole("button", { name: "设置" }));
  fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
  expect(screen.getByRole("dialog", { name: "退出登录" })).toBeInTheDocument();

  // 浮层只属于设置页：返回会话时被收起，不是藏起来等下一屏再冒出来。
  fireEvent.click(screen.getByRole("button", { name: "← 会话" }));
  expect(screen.queryByRole("dialog")).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "打开项目列表" }));
  fireEvent.click(within(screen.getByTestId("mobile-drawer")).getByRole("button", { name: "设置" }));
  expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();
  expect(screen.queryByRole("dialog", { name: "退出登录" })).toBeNull();
});

it("退出确认打开时进出 magpie 往返，浮层不残留", async () => {
  installFetch({ defaults: DEFAULT_MODEL });
  render(<MobileShell />);

  fireEvent.click(screen.getByRole("button", { name: "打开项目列表" }));
  fireEvent.click(within(screen.getByTestId("mobile-drawer")).getByRole("button", { name: "设置" }));
  fireEvent.click(screen.getByRole("button", { name: "退出登录" }));
  expect(screen.getByRole("dialog", { name: "退出登录" })).toBeInTheDocument();

  // 真实设备上遮罩挡住了这一下点击；这里直接触发导航，锁住「换屏即清空浮层」这条不变量。
  fireEvent.click(screen.getByRole("button", { name: /^模型与供应商/ }));
  expect(await screen.findByTitle(FRAME_TITLE)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "← 设置" }));

  expect(screen.getByRole("heading", { name: "设置" })).toBeInTheDocument();
  expect(screen.queryByRole("dialog", { name: "退出登录" })).toBeNull();
});
