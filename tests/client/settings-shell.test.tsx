// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { MagpieStatus } from "../../src/shared/magpie.js";
import { AppShell } from "../../client/src/components/AppShell.js";
import { ProviderSettings } from "../../client/src/components/settings/ProviderSettings.js";
import { useAppStore } from "../../client/src/store/app.js";
import { useSessionStore } from "../../client/src/store/session.js";

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];

  readonly url: string;
  binaryType = "";
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(): void {}

  close(): void {
    this.readyState = 3;
  }
}

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function overview(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    file: { path: "/a/models.json", state: "managed", revision: "sha256:x" },
    providers: [
      {
        id: "relay",
        name: "Relay",
        api: "openai-completions",
        baseUrl: "http://x/v1",
        models: [{ id: "m1" }],
      },
    ],
    external: [{ id: "anthropic", modelCount: 2 }],
    backups: [],
    sources: {},
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
  FakeWebSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeWebSocket);
  useAppStore.setState({
    projects: [],
    sessions: [],
    selectedSessionId: null,
    selectedProjectPath: null,
    needsAction: {},
  });
  useSessionStore.getState().disconnect();
  useSessionStore.setState({
    views: new Map(),
    visibleId: null,
    hot: [],
    connection: "connecting",
    protocol: "connecting",
    error: null,
    pendingPromptUnknown: false,
    commandResult: null,
  });
});

afterEach(() => {
  useSessionStore.getState().disconnect();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("设置页面显示「由 m-pi 管理」与「由扩展/内置提供」分组", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse(overview()));
  render(<ProviderSettings narrow={false} />);

  expect(await screen.findByText("Relay")).toBeInTheDocument();
  expect(screen.getByText("由 m-pi 管理")).toBeInTheDocument();
  const externalToggle = screen.getByRole("button", { name: /由扩展\/内置提供/ });
  expect(externalToggle).toHaveAttribute("aria-expanded", "false");
  fireEvent.click(externalToggle);
  expect(screen.getAllByText("anthropic").length).toBeGreaterThan(0);
});

it("点击供应商后显示只读详情，不出现表单输入", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(jsonResponse(overview()));
  render(<ProviderSettings narrow={false} />);

  fireEvent.click(await screen.findByRole("button", { name: /Relay/ }));

  expect(await screen.findByText("http://x/v1")).toBeInTheDocument();
  expect(screen.getByText("relay/m1")).toBeInTheDocument();
  expect(screen.getByText("openai-completions")).toBeInTheDocument();
  expect(screen.queryByRole("textbox")).toBeNull();
});

it("unmanaged 时显示只读条与「备份并接管」按钮", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    jsonResponse(
      overview({
        file: { path: "/a/models.json", state: "unmanaged", revision: "sha256:x" },
        providers: [],
        external: [],
      }),
    ),
  );
  render(<ProviderSettings narrow={false} />);

  expect(await screen.findByText(/不由 m-pi 管理/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "备份并接管" })).toBeInTheDocument();
});

it("absent 时显示「创建配置」按钮", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    jsonResponse(
      overview({
        file: { path: "/a/models.json", state: "absent", revision: null },
        providers: [],
        external: [],
      }),
    ),
  );
  render(<ProviderSettings narrow={false} />);

  expect(await screen.findByText(/尚未创建/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "创建配置" })).toBeInTheDocument();
});

it("drift 时显示「重新加载/覆盖/还原」操作", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    jsonResponse(
      overview({
        file: { path: "/a/models.json", state: "drift", revision: "sha256:x" },
      }),
    ),
  );
  render(<ProviderSettings narrow={false} />);

  expect(await screen.findByText(/已在 m-pi 之外被修改/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "重新加载" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "覆盖" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "还原" })).toBeInTheDocument();
});

it("invalid 时显示解析错误", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    jsonResponse(
      overview({
        file: {
          path: "/a/models.json",
          state: "invalid",
          revision: null,
          error: "JSON 解析失败",
        },
        providers: [],
        external: [],
      }),
    ),
  );
  render(<ProviderSettings narrow={false} />);

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("models.json 解析失败");
  expect(alert).toHaveTextContent("JSON 解析失败");
});

it("侧栏齿轮进入模型与供应商设置，打开 magpie，再返回会话", async () => {
  const status: MagpieStatus = {
    configured: true,
    pageReachable: true,
    gatewayReachable: true,
    proxyListening: true,
    foreignProviders: 0,
    embedUrl: "http://m-pi.example:8788/?theme=dark",
  };
  vi.stubGlobal("innerWidth", 1280);
  vi.spyOn(useAppStore.getState(), "loadLists").mockResolvedValue(undefined);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    if (input === "/api/magpie") return Response.json(status);
    throw new Error(`Unexpected request: ${input}`);
  });

  render(<AppShell />);

  fireEvent.click(screen.getByRole("button", { name: "设置" }));

  expect(await screen.findByTitle("magpie 供应商与模型")).toHaveAttribute("src", status.embedUrl);
  expect(screen.getByRole("heading", { name: "模型与供应商" })).toBeInTheDocument();
  const nav = screen.getByRole("navigation", { name: "设置" });
  expect(within(nav).getByRole("button", { name: "模型与供应商" })).toHaveAttribute("aria-current", "page");
  expect(screen.queryByTestId("sidebar")).toBeNull();

  fireEvent.click(within(nav).getByRole("button", { name: "← 返回会话" }));

  await waitFor(() => expect(screen.queryByTitle("magpie 供应商与模型")).toBeNull());
  expect(screen.getByTestId("sidebar")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "设置" })).toBeInTheDocument();
});
