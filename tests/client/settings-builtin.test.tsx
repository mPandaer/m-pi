// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProviderSettings } from "../../client/src/components/settings/ProviderSettings.js";
import * as providerApi from "../../client/src/lib/api.js";
import type { BuiltinCatalogSummary, ProviderConfig, ProvidersResponse } from "../../src/shared/providers.js";

const ZEN = {
  id: "opencode", name: "OpenCode Zen", auth: ["apiKey"], env: "OPENCODE_API_KEY",
  configured: false, available: false, modelCount: 1,
} satisfies BuiltinCatalogSummary;
const CLOUDFLARE = {
  id: "cloudflare-workers-ai", name: "Cloudflare Workers AI", auth: ["apiKey"],
  requires: ["CLOUDFLARE_ACCOUNT_ID"], configured: false, available: false, modelCount: 0,
} satisfies BuiltinCatalogSummary;
const COPILOT = {
  id: "github-copilot", name: "GitHub Copilot", auth: ["subscription"],
  configured: false, available: false, modelCount: 0,
} satisfies BuiltinCatalogSummary;
const ZEN_OVERRIDE = {
  id: ZEN.id, name: ZEN.name, kind: "builtin", api: "openai-completions",
  baseUrl: "https://opencode.example/v1", apiKey: "existing-key", models: [],
} satisfies ProviderConfig;
const FILE = { path: "/a/models.json", state: "managed", revision: "sha256:x" } as const;

function overview(providers: BuiltinCatalogSummary[], overrides: ProviderConfig[] = []): ProvidersResponse {
  return {
    file: FILE, providers: overrides, external: [], backups: [], sources: {},
    builtinCatalog: { available: true, providers },
  };
}

const SAVE_RESULT = { file: FILE, warnings: [], affectedSessions: [] };

function openSettings(data: ProvidersResponse) {
  const loadOverview = vi.fn(async () => data);
  render(<ProviderSettings loadOverview={loadOverview} />);
  return loadOverview;
}

async function expandGroup() {
  const group = await screen.findByRole("button", { name: /^内置供应商（/ });
  fireEvent.click(group);
  return group;
}

async function openBuiltin(name: string) {
  await expandGroup();
  fireEvent.click(screen.getByRole("button", { name: new RegExp(name) }));
  return within(screen.getByTestId("provider-detail"));
}

beforeEach(() => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    if (init?.method === "GET" && String(input).startsWith("/api/providers/builtin/")) {
      return Response.json({ id: String(input).split("/").at(-1), models: [] });
    }
    return Response.json(SAVE_RESULT);
  });
});

afterEach(() => vi.restoreAllMocks());

it("折叠分组标题显示「内置供应商（1/2）」（`configuredIds` 有 1 个）。", async () => {
  openSettings(overview([{ ...ZEN, configured: true }, CLOUDFLARE], [ZEN_OVERRIDE]));
  const group = await screen.findByRole("button", { name: "内置供应商（1/2）" });
  expect(group).toHaveAttribute("aria-expanded", "false");
  expect(screen.queryByText(ZEN.name)).not.toBeInTheDocument();
});

it('展开后搜索「OpenCode」→ 出现 `OpenCode Zen`；点击 → 详情只出现 Key 输入框（`aria-label="API Key"`），没有「添加模型」按钮。', async () => {
  openSettings(overview([ZEN, COPILOT]));
  await expandGroup();
  const list = within(screen.getByTestId("provider-list"));
  const search = list.getByRole("searchbox");
  fireEvent.change(search, { target: { value: "github-copilot" } });
  expect(list.getByText(COPILOT.name)).toBeInTheDocument();
  expect(list.queryByText(ZEN.name)).not.toBeInTheDocument();
  fireEvent.change(search, { target: { value: "OpenCode" } });
  expect(list.queryByText(COPILOT.name)).not.toBeInTheDocument();
  expect(globalThis.fetch).not.toHaveBeenCalled();
  fireEvent.click(list.getByRole("button", { name: /OpenCode Zen/ }));

  const detail = within(screen.getByTestId("provider-detail"));
  expect(detail.getByLabelText("API Key")).toHaveAttribute("aria-label", "API Key");
  expect(detail.queryByRole("button", { name: "添加模型" })).not.toBeInTheDocument();
  await waitFor(() => expect(globalThis.fetch).toHaveBeenCalledWith("/api/providers/builtin/opencode", expect.objectContaining({ method: "GET" })));
  await detail.findByText("目录中暂无模型。");
});

it('目录不可用（`{ available: false, reason: "no-install" }`）→ 显示原因文案，`configuredIds` 里的行仍可见且禁止编辑（按钮 `disabled`）。', async () => {
  openSettings({ ...overview([], [ZEN_OVERRIDE]), builtinCatalog: { available: false, reason: "no-install" } });
  expect(await screen.findByText(/no-install/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: /opencode/ })).toBeDisabled();
  expect(screen.queryByRole("button", { name: "保存" })).not.toBeInTheDocument();
});

it("`semi-auto`（Cloudflare）→ 显示 `CLOUDFLARE_ACCOUNT_ID` 提示。", async () => {
  openSettings(overview([CLOUDFLARE]));
  const detail = await openBuiltin(CLOUDFLARE.name);
  expect(detail.getByText("CLOUDFLARE_ACCOUNT_ID")).toBeInTheDocument();
  expect(detail.getByLabelText("API Key")).toBeInTheDocument();
  await detail.findByText("目录中暂无模型。");
});

it("`read-only`（GitHub Copilot）→ 出现 `pi auth login github-copilot` 文案，没有 Key 输入框。", async () => {
  openSettings(overview([COPILOT]));
  const detail = await openBuiltin(COPILOT.name);
  expect(detail.getByText("pi auth login github-copilot")).toBeInTheDocument();
  expect(detail.queryByLabelText("API Key")).not.toBeInTheDocument();
  expect(detail.queryByRole("button", { name: "保存" })).not.toBeInTheDocument();
  await detail.findByText("目录中暂无模型。");
});

it("保存内置 Key → `updateProvider` 被调用，body 的 `provider` 只有 `apiKey`（`Object.keys` 长度 1，除 `id`/`kind`）。", async () => {
  const updateProvider = vi.spyOn(providerApi, "updateProvider");
  const loadOverview = openSettings(overview([{ ...ZEN, configured: true }], [ZEN_OVERRIDE]));
  const detail = await openBuiltin(ZEN.name);
  fireEvent.change(detail.getByLabelText("API Key"), { target: { value: "new-key" } });
  fireEvent.click(detail.getByRole("button", { name: "保存" }));

  expect(updateProvider).toHaveBeenCalledWith(ZEN.id, { id: ZEN.id, kind: "builtin", apiKey: "new-key" }, FILE.revision);
  const put = vi.mocked(globalThis.fetch).mock.calls.find(([, init]) => init?.method === "PUT");
  expect(put?.[0]).toBe("/api/providers/opencode");
  const { provider: { id, kind, ...changes }, revision } = JSON.parse(String(put?.[1]?.body));
  expect({ id, kind, revision }).toEqual({ id: ZEN.id, kind: "builtin", revision: FILE.revision });
  expect(Object.keys(changes)).toEqual(["apiKey"]);
  expect(changes.apiKey).toBe("new-key");
  await waitFor(() => expect(loadOverview).toHaveBeenCalledTimes(2));
  await screen.findByText(/已保存/);
});

it("新增内置覆盖用 POST，重读概览更新计数和列表徽章；移除用 DELETE", async () => {
  const loadOverview = openSettings(overview([ZEN]));
  loadOverview
    .mockResolvedValueOnce(overview([ZEN]))
    .mockResolvedValueOnce(overview([{ ...ZEN, configured: true }], [ZEN_OVERRIDE]));
  const detail = await openBuiltin(ZEN.name);
  expect(detail.getByRole("button", { name: "移除配置" })).toBeDisabled();
  const input = detail.getByLabelText("API Key");
  fireEvent.change(input, { target: { value: "  " } });
  expect(detail.getByRole("button", { name: "保存" })).toBeDisabled();
  fireEvent.change(input, { target: { value: "$OPENCODE_API_KEY" } });
  fireEvent.click(detail.getByRole("button", { name: "保存" }));
  expect(globalThis.fetch).toHaveBeenCalledWith("/api/providers", expect.objectContaining({
    method: "POST", body: JSON.stringify({ provider: { id: ZEN.id, kind: "builtin", apiKey: "$OPENCODE_API_KEY" }, revision: FILE.revision }),
  }));
  const heading = await screen.findByRole("button", { name: "内置供应商（1/1）" });
  expect(heading).toHaveAttribute("aria-expanded", "true");
  expect(within(screen.getByTestId("provider-list")).getByText("已配置")).toBeInTheDocument();
  expect(input).toHaveValue("");

  fireEvent.click(detail.getByRole("button", { name: "移除配置" }));
  fireEvent.click(detail.getByRole("button", { name: "确认移除" }));
  expect(globalThis.fetch).toHaveBeenCalledWith("/api/providers/opencode", expect.objectContaining({
    method: "DELETE", body: JSON.stringify({ revision: FILE.revision }),
  }));
  await screen.findByRole("button", { name: "内置供应商（0/1）" });
  expect(detail.getByRole("button", { name: "移除配置" })).toBeDisabled();
});

it.each([
  [422, "builtin-unsupported-auth", "该内置供应商不支持配置 API Key，请在 pi 中使用 pi auth login opencode"],
  [409, "builtin-catalog-unavailable", "pi 内置目录不可用，暂时只读"],
] as const)("内置保存收到 %s 时原样显示返回的中文原因并禁止继续写入", async (status, code, message) => {
  vi.spyOn(providerApi, "updateProvider").mockRejectedValueOnce(new providerApi.ApiError(status, code, message));
  const configured = overview([{ ...ZEN, configured: true }], [ZEN_OVERRIDE]);
  const loadOverview = openSettings(configured)
    .mockResolvedValueOnce(configured)
    .mockRejectedValueOnce(new Error("无法连接服务"));
  const detail = await openBuiltin(ZEN.name);
  const input = detail.getByLabelText("API Key");
  fireEvent.change(input, { target: { value: "new-key" } });
  fireEvent.click(detail.getByRole("button", { name: "保存" }));

  expect(await detail.findByText(/刷新供应商配置失败：无法连接服务/)).toBeInTheDocument();
  expect(detail.getByText(message, { exact: true })).toHaveAttribute("role", "alert");
  expect(detail.getByLabelText("API Key")).toBe(input);
  expect(input).toHaveValue("new-key");
  expect(detail.getByRole("button", { name: "保存" })).toBeDisabled();
  expect(detail.getByRole("button", { name: "移除配置" })).toBeDisabled();
  expect(loadOverview).toHaveBeenCalledTimes(2);

  fireEvent.click(detail.getByRole("button", { name: "重试刷新" }));
  await waitFor(() => expect(detail.getByRole("button", { name: "移除配置" })).toBeEnabled());
  expect(detail.getByRole("button", { name: "保存" })).toBeEnabled();
  expect(detail.getByText(message, { exact: true })).toBeInTheDocument();
  expect(detail.queryByText(/刷新供应商配置失败/)).not.toBeInTheDocument();
  expect(loadOverview).toHaveBeenCalledTimes(3);
});

it("目录详情 404 时停用写入，重新读取目录后仍缺少该项则保持只读；未建模字段只有只读 JSON", async () => {
  const { promise, reject } = Promise.withResolvers<never>();
  const refresh = Promise.withResolvers<ProvidersResponse>();
  vi.spyOn(providerApi, "fetchBuiltinDetail").mockReturnValueOnce(promise);
  const override = { ...ZEN_OVERRIDE, advanced: { modelOverrides: { chat: {} } } };
  const configured = overview([{ ...ZEN, configured: true }], [override]);
  const loadOverview = openSettings(configured)
    .mockResolvedValueOnce(configured)
    .mockReturnValueOnce(refresh.promise);
  const detail = await openBuiltin(ZEN.name);
  expect(detail.getByRole("status")).toHaveTextContent("正在加载内置模型…");
  const fold = detail.getByText("此条目含 m-pi 不管理的字段").closest("details");
  expect(fold).not.toHaveAttribute("open");
  expect(fold?.querySelector("pre")).toHaveTextContent('"modelOverrides":');
  expect(fold?.querySelector("textarea")).toBeNull();
  fireEvent.change(detail.getByLabelText("API Key"), { target: { value: "new-key" } });
  reject(new providerApi.ApiError(404, "builtin-unknown-provider", "内置供应商不存在"));

  expect(await detail.findByRole("alert")).toHaveTextContent("内置供应商不存在");
  expect(loadOverview).toHaveBeenCalledTimes(2);
  expect(detail.getByRole("button", { name: "保存" })).toBeDisabled();
  expect(detail.getByRole("button", { name: "移除配置" })).toBeDisabled();
  refresh.resolve(overview([], [override]));
  expect(await detail.findByText(/pi 已不再内置该供应商/)).toBeInTheDocument();
  expect(detail.queryByRole("button", { name: "保存" })).not.toBeInTheDocument();
  expect(detail.queryByRole("button", { name: "移除配置" })).not.toBeInTheDocument();
});

it("目录详情 404 且刷新失败时保持只读，直到重试拿到符合条件的概览", async () => {
  vi.spyOn(providerApi, "fetchBuiltinDetail").mockRejectedValueOnce(new providerApi.ApiError(404, "builtin-unknown-provider", "内置供应商不存在"));
  const configured = overview([{ ...ZEN, configured: true }], [ZEN_OVERRIDE]);
  const loadOverview = openSettings(configured)
    .mockResolvedValueOnce(configured)
    .mockRejectedValueOnce(new Error("无法连接服务"));
  const detail = await openBuiltin(ZEN.name);
  expect(await detail.findByText(/刷新供应商配置失败：无法连接服务/)).toBeInTheDocument();
  expect(detail.getByLabelText("API Key")).toBeDisabled();
  expect(detail.getByRole("button", { name: "保存" })).toBeDisabled();
  expect(detail.getByRole("button", { name: "移除配置" })).toBeDisabled();

  fireEvent.click(detail.getByRole("button", { name: "重试刷新" }));
  await waitFor(() => expect(detail.getByRole("button", { name: "移除配置" })).toBeEnabled());
  expect(loadOverview).toHaveBeenCalledTimes(3);
  fireEvent.change(detail.getByLabelText("API Key"), { target: { value: "new-key" } });
  expect(detail.getByRole("button", { name: "保存" })).toBeEnabled();
});

it("内置目录失效时阻止已打开的新建表单提交，重试后原草稿可保存", async () => {
  const { promise, reject } = Promise.withResolvers<never>();
  const refresh = Promise.withResolvers<ProvidersResponse>();
  vi.spyOn(providerApi, "fetchBuiltinDetail").mockReturnValueOnce(promise);
  vi.spyOn(providerApi, "fetchProviderModels").mockResolvedValueOnce({
    models: [{ id: "chat", source: "provider" }], warnings: [],
  });
  const createProvider = vi.spyOn(providerApi, "createProvider");
  const configured = overview([{ ...ZEN, configured: true }], [ZEN_OVERRIDE]);
  const fresh = { ...configured, file: { ...FILE, revision: "sha256:fresh" } };
  const loadOverview = openSettings(configured)
    .mockResolvedValueOnce(configured)
    .mockRejectedValueOnce(new Error("无法连接服务"))
    .mockReturnValueOnce(refresh.promise);
  const detail = await openBuiltin(ZEN.name);
  expect(detail.getByRole("status")).toHaveTextContent("正在加载内置模型");
  fireEvent.click(screen.getByRole("button", { name: "新建供应商" }));
  const url = detail.getByLabelText("Base URL");
  fireEvent.change(url, { target: { value: "https://relay.example/v1" } });
  fireEvent.click(detail.getByRole("button", { name: "检测并获取模型" }));
  const name = await detail.findByLabelText("名称");
  fireEvent.change(name, { target: { value: "Relay Draft" } });
  fireEvent.change(detail.getByLabelText("标识"), { target: { value: "relay-draft" } });
  const save = detail.getByRole("button", { name: "保存" });
  const form = save.closest("form")!;
  expect(save).toBeEnabled();

  reject(new providerApi.ApiError(404, "builtin-unknown-provider", "内置供应商不存在"));
  await screen.findByText(/刷新供应商配置失败：无法连接服务/);
  expect(detail.getByLabelText("名称")).toBe(name);
  expect(name).toHaveValue("Relay Draft");
  expect(save).toBeDisabled();
  fireEvent.click(save);
  fireEvent.submit(form);
  expect(createProvider).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "重试刷新" }));
  await waitFor(() => expect(loadOverview).toHaveBeenCalledTimes(3));
  expect(save).toBeDisabled();
  refresh.resolve(fresh);
  await waitFor(() => expect(save).toBeEnabled());
  expect(detail.getByLabelText("Base URL")).toBe(url);
  expect(detail.getByLabelText("名称")).toBe(name);
  fireEvent.click(save);
  await screen.findByText(/已保存。新会话生效/);
  expect(createProvider).toHaveBeenCalledExactlyOnceWith({
    id: "relay-draft", kind: "custom", name: "Relay Draft", api: "openai-completions",
    baseUrl: "https://relay.example/v1", models: [{ id: "chat" }],
  }, fresh.file.revision, {});
});

it("概览过期时禁止 drift 覆盖，成功重试后恢复", async () => {
  const { promise, reject } = Promise.withResolvers<never>();
  vi.spyOn(providerApi, "fetchBuiltinDetail").mockReturnValueOnce(promise);
  const overwriteProviders = vi.spyOn(providerApi, "overwriteProviders");
  const configured = overview([{ ...ZEN, configured: true }], [ZEN_OVERRIDE]);
  const drift = { ...configured, file: { ...FILE, state: "drift" } } satisfies ProvidersResponse;
  openSettings(drift).mockResolvedValueOnce(drift).mockRejectedValueOnce(new Error("无法连接服务"));
  await openBuiltin(ZEN.name);
  const overwrite = screen.getByRole("button", { name: "覆盖" });
  expect(overwrite).toBeEnabled();

  reject(new providerApi.ApiError(404, "builtin-unknown-provider", "内置供应商不存在"));
  await screen.findByText(/刷新供应商配置失败：无法连接服务/);
  expect(overwrite).toBeDisabled();
  fireEvent.click(overwrite);
  expect(overwriteProviders).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "重试刷新" }));
  await waitFor(() => expect(overwrite).toBeEnabled());
});

it("内置目录 API helper 使用独立的摘要和详情端点，并编码详情 ID", async () => {
  await providerApi.fetchBuiltinCatalog();
  await providerApi.fetchBuiltinDetail("id with space");
  expect(globalThis.fetch).toHaveBeenNthCalledWith(1, "/api/providers/builtin", expect.objectContaining({ method: "GET" }));
  expect(globalThis.fetch).toHaveBeenNthCalledWith(2, "/api/providers/builtin/id%20with%20space", expect.objectContaining({ method: "GET" }));
});
