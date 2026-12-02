// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  sources: {},
  builtinCatalog: { available: false, reason: "test" },
};

const OTHER_PROVIDER = { ...OVERVIEW.providers[0]!, id: "other", name: "Other" };

function deferWrite(url: string, overview: ProvidersResponse = OVERVIEW) {
  const { promise, resolve } = Promise.withResolvers<Response>();
  const fetch = vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    if (input === url && init?.method !== "GET") return promise;
    return Response.json(overview);
  });
  return { fetch, resolve };
}

function saveResult(): Response {
  return Response.json({ file: OVERVIEW.file, warnings: [], affectedSessions: [] });
}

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
  expect(shell).toHaveClass("h-[var(--mpi-app-height,100dvh)]");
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

it("窄屏内置供应商整页显示专用详情，不进入通用编辑器", async () => {
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json({
    ...OVERVIEW,
    providers: [{
      ...OVERVIEW.providers[0], id: "openai", name: "OpenAI", kind: "builtin", apiKey: "test-key", models: [],
    }],
    builtinCatalog: { available: true, providers: [{
      id: "openai", name: "OpenAI", auth: ["apiKey"], configured: true, available: true, modelCount: 1,
    }] },
  } satisfies ProvidersResponse)).mockResolvedValueOnce(Response.json({
    id: "openai", models: [{ id: "example-model", api: "openai-completions", contextWindow: 123456 }],
  }));
  resize(390);
  render(<SettingsShell onBack={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "内置供应商（1/1）" }));
  fireEvent.click(screen.getByRole("button", { name: /OpenAI/ }));

  expect(screen.queryByTestId("provider-list")).not.toBeInTheDocument();
  const detail = within(screen.getByTestId("provider-detail"));
  expect(detail.getByLabelText("API Key")).toHaveValue("");
  expect(detail.getByRole("button", { name: "保存" })).toBeDisabled();
  expect(detail.getByRole("button", { name: "移除配置" })).toBeEnabled();
  expect(detail.getByTestId("provider-actions")).toHaveClass("sticky");
  expect(detail.queryByRole("button", { name: "添加模型" })).not.toBeInTheDocument();
  expect(await detail.findByText("123456")).toBeInTheDocument();
  fireEvent.click(detail.getByRole("button", { name: "← 返回" }));
  expect(screen.getByTestId("provider-list")).toBeInTheDocument();
  expect(screen.queryByTestId("provider-detail")).not.toBeInTheDocument();
});

it("窄屏删除确认限制宽度并允许长供应商 ID 折行", async () => {
  const id = "w".repeat(64);
  vi.mocked(globalThis.fetch).mockResolvedValueOnce(Response.json({
    ...OVERVIEW,
    providers: [{ ...OVERVIEW.providers[0], id }],
  }));
  const { row } = await openSettings(390);
  fireEvent.click(row);
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  fireEvent.click(screen.getByRole("button", { name: "删除供应商" }));

  const confirm = screen.getByRole("alertdialog");
  expect(confirm).toHaveClass("min-w-0", "max-w-full");
  expect(within(confirm).getByText(new RegExp(id))).toHaveClass("wrap-anywhere");
  expect(within(confirm).getByRole("button", { name: "确认删除" })).toBeEnabled();
});

it.each(["保存", "确认删除"])("窄屏%s等待写入时禁用返回，写入失败后可返回", async (action) => {
  const { fetch, resolve } = deferWrite("/api/providers/relay");
  const { row } = await openSettings(390);
  fireEvent.click(row);
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  const back = screen.getByRole("button", { name: "← 返回" });
  if (action === "确认删除") {
    fireEvent.click(screen.getByRole("button", { name: "删除供应商" }));
    expect(back).toBeEnabled();
  }
  fireEvent.click(screen.getByRole("button", { name: action }));

  await waitFor(() => expect(fetch).toHaveBeenCalledWith("/api/providers/relay", expect.objectContaining({
    method: action === "保存" ? "PUT" : "DELETE",
  })));
  expect(back).toBeDisabled();
  fireEvent.click(back);
  expect(screen.queryByTestId("provider-list")).not.toBeInTheDocument();
  resolve(Response.json({ error: { code: "test", message: "写入失败" } }, { status: 500 }));
  expect(await screen.findByText("写入失败")).toBeInTheDocument();
  expect(back).toBeEnabled();
});

it.each(["保存", "确认删除"])("%s完成前切到桌面并选择另一供应商，完成后不覆盖新的选择", async (action) => {
  const { resolve } = deferWrite("/api/providers/relay", {
    ...OVERVIEW, providers: [...OVERVIEW.providers, OTHER_PROVIDER],
  });
  const { row } = await openSettings(390);
  fireEvent.click(row);
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  if (action === "确认删除") fireEvent.click(screen.getByRole("button", { name: "删除供应商" }));
  fireEvent.click(screen.getByRole("button", { name: action }));
  resize(1280);
  fireEvent.click(screen.getByRole("button", { name: /Other/ }));
  resolve(saveResult());

  expect(await screen.findByText(/新会话生效/)).toBeInTheDocument();
  expect(within(screen.getByTestId("provider-detail")).getByRole("heading", { name: "Other" })).toBeInTheDocument();
});

it("桌面新建的 drift 覆盖完成时回到请求期间选中的最新供应商", async () => {
  const overview = { ...OVERVIEW, providers: [...OVERVIEW.providers, OTHER_PROVIDER] };
  const drift = { ...overview, file: { ...overview.file, state: "drift" } };
  const { promise, resolve } = Promise.withResolvers<Response>();
  let drifted = false;
  vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
    if (input === "/api/providers" && init?.method === "POST") {
      drifted = true;
      return Response.json({ error: { code: "drift", message: "文件已修改" } }, { status: 409 });
    }
    if (input === "/api/providers/overwrite") return promise;
    if (input === "/api/providers/fetch-models") {
      return Response.json({ models: [{ id: "new-chat", source: "provider" }], warnings: [] });
    }
    return Response.json(drifted ? drift : overview);
  });
  const { row } = await openSettings(1280);
  fireEvent.click(row);
  fireEvent.click(screen.getByRole("button", { name: "新建供应商" }));
  fireEvent.change(screen.getByLabelText("Base URL"), { target: { value: "https://new-relay.example.com/v1" } });
  fireEvent.click(screen.getByRole("button", { name: "检测并获取模型" }));
  fireEvent.change(await screen.findByLabelText("名称"), { target: { value: "New Relay" } });
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  fireEvent.click(await screen.findByRole("button", { name: "覆盖" }));
  fireEvent.click(screen.getByRole("button", { name: /Other/ }));
  drifted = false;
  resolve(saveResult());

  expect(await screen.findByText(/已覆盖。新会话生效/)).toBeInTheDocument();
  expect(within(screen.getByTestId("provider-detail")).getByRole("heading", { name: "Other" })).toBeInTheDocument();
});
