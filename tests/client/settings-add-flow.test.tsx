// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { FetchedModel } from "../../src/shared/providers.js";
import {
  AddProviderFlow,
  AddProviderFlowWithDraft,
  parseConnection,
  type AddProviderDraft,
} from "../../client/src/components/settings/AddProviderFlow.js";

const CONNECTION = "https://relay.example.com/v1\nsk-abc";
const MODELS: FetchedModel[] = [
  {
    id: "chat",
    chat: true,
    contextWindow: 128_000,
    input: ["text", "image"],
    thinkingLevels: ["low", "high"],
    source: "provider",
    sources: { contextWindow: "provider", thinkingLevelMap: "provider" },
  },
  { id: "embedding", chat: false, source: "provider" },
];

function setup(fetchModels = vi.fn(async () => ({ models: MODELS, warnings: [] as string[] }))) {
  const onSave = vi.fn(async () => {});
  render(<AddProviderFlow
    reservedIds={new Set(["openai"])}
    existingIds={new Set()}
    fetchModels={fetchModels}
    onSave={onSave}
    onCancel={vi.fn()}
  />);
  return { fetchModels, onSave };
}

function paste(text: string): void {
  fireEvent.change(screen.getByLabelText("粘贴连接信息"), { target: { value: text } });
}

async function loadModels(): Promise<void> {
  paste(CONNECTION);
  fireEvent.click(screen.getByRole("button", { name: "检测并获取模型" }));
  await screen.findByRole("checkbox", { name: "选择模型 chat" });
}

it("粘贴 `https://relay.example.com/v1\\nsk-abc` → Base URL 与 Key 被填入（断言两个 input 的 value）。", () => {
  setup();
  paste(CONNECTION);
  expect(screen.getByLabelText("Base URL")).toHaveValue("https://relay.example.com/v1");
  expect(screen.getByLabelText("API Key")).toHaveValue("sk-abc");
});

it('点「检测并获取模型」→ `fetchModels` 收到 `{ api: "openai-completions", baseUrl: "https://relay.example.com/v1", apiKey: "sk-abc" }`。', async () => {
  const { fetchModels } = setup();
  expect(fetchModels).not.toHaveBeenCalled();
  paste(CONNECTION);
  expect(fetchModels).not.toHaveBeenCalled();
  await loadModels();
  expect(fetchModels).toHaveBeenCalledExactlyOnceWith({
    api: "openai-completions", baseUrl: "https://relay.example.com/v1", apiKey: "sk-abc",
  });
});

it("候选里 `embedding` 条目默认不勾选、chat 条目默认勾选。", async () => {
  setup();
  await loadModels();
  expect(screen.getByRole("checkbox", { name: "选择模型 embedding" })).not.toBeChecked();
  expect(screen.getByRole("checkbox", { name: "选择模型 chat" })).toBeChecked();
  expect(screen.getByText("上下文 128,000 · text/image · 档位 low/high")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "展开模型 chat" }));
  expect(screen.getByLabelText("模型 1 上下文")).toHaveValue("128000");
  fireEvent.click(screen.getByRole("checkbox", { name: "选择模型 embedding" }));
  expect(screen.getByRole("checkbox", { name: "选择模型 embedding" })).toBeChecked();
});

it('保存 → `onSave` 收到 `id: "relay-example-com"`（无手改时）且 `models` 只含勾选项。', async () => {
  const { onSave } = setup();
  await loadModels();
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: "relay-example-com",
    kind: "custom",
    models: [{ id: "chat", contextWindow: 128_000, input: ["text", "image"], thinkingLevelMap: { low: "low", high: "high" } }],
  }), { "relay-example-com": { chat: { contextWindow: "provider", thinkingLevelMap: "provider" } } });
});

it("标识手改成 `openai` → 保存按钮 disabled 且有红色提示。", async () => {
  setup();
  await loadModels();
  fireEvent.change(screen.getByLabelText("标识"), { target: { value: "openai" } });
  expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  expect(screen.getByRole("alert")).toHaveTextContent("该标识已被内置或扩展供应商占用");
  expect(screen.getByRole("alert")).toHaveClass("text-red-300");
});

it("粘贴整条 curl（`curl https://x/v1/chat/completions -H 'Authorization: Bearer sk-1'`）→ URL 去掉 `/chat/completions`，Key 为 `sk-1`。", () => {
  const curl = "curl https://x/v1/chat/completions -H 'Authorization: Bearer sk-1'";
  expect(parseConnection(curl)).toEqual({ baseUrl: "https://x/v1", apiKey: "sk-1", api: "openai-completions" });
  setup();
  paste(curl);
  expect(screen.getByLabelText("Base URL")).toHaveValue("https://x/v1");
  expect(screen.getByLabelText("API Key")).toHaveValue("sk-1");

  expect(parseConnection('curl "https://x/v1/messages" -H "x-api-key: sk-2"')).toEqual({
    baseUrl: "https://x/v1", apiKey: "sk-2", api: "anthropic-messages",
  });
  expect(parseConnection("https://generativelanguage.example.com/v1beta")).toEqual({
    baseUrl: "https://generativelanguage.example.com/v1beta", api: "google-generative-ai",
  });
  expect(parseConnection("https://api.anthropic.com").api).toBe("anthropic-messages");
  expect(parseConnection("https://x/v1/responses").baseUrl).toBe("https://x/v1");
});

it("parseConnection 不把 curl 选项值里的 URL 当作请求地址", () => {
  const headers = "-H 'Authorization: Bearer sk-1'";
  const prefix = `curl --referer https://dashboard.example --location ${headers}`;
  const parsed = { baseUrl: "https://relay.example.com/v1", apiKey: "sk-1", api: "openai-completions" };
  expect(parseConnection(`${prefix} https://relay.example.com/v1/chat/completions`)).toEqual(parsed);
  expect(parseConnection(`${prefix} --url='https://relay.example.com/v1/chat/completions'`)).toEqual(parsed);
  expect(parseConnection(`${prefix} --url https://relay.example.com/v1/chat/completions`)).toEqual(parsed);
  expect(parseConnection(`${prefix} --proxy https://proxy.example`)).toEqual({
    reason: expect.any(String),
  });
  expect(parseConnection(`${prefix} https://relay.example.com https://other.example`)).toEqual({
    reason: expect.any(String),
  });
});

it.each(["{https://ref.example,https://real.example,--referer}", "$REFERER", "`echo ref`"])(
  "拒绝含未加引号的 Shell 展开 %s 的 curl，不把 Key 填入其他请求地址",
  (referer) => {
    const curl = `curl --referer ${referer} https://wrong.example -H 'Authorization: Bearer sk-test'`;
    const reason = "curl 含 Shell 展开，请粘贴纯文本「URL + Key」或不含 Shell 展开的 curl";
    expect(parseConnection(curl)).toEqual({ reason });
    expect(parseConnection("curl --referer https://ref.example").reason).not.toBe(reason);

    const { fetchModels } = setup();
    paste(curl);
    expect(screen.getByRole("alert")).toHaveTextContent(reason);
    expect(screen.getByLabelText("Base URL")).toHaveValue("");
    expect(screen.getByLabelText("API Key")).toHaveValue("");
    expect(screen.getByRole("button", { name: "检测并获取模型" })).toBeDisabled();
    expect(fetchModels).not.toHaveBeenCalled();
  },
);

it.each(["'", '"'])("接受 %s 引号内的字面花括号，不改变请求地址", (quote) => {
  const value = `${quote}{https://ref.example,https://real.example,--referer}${quote}`;
  expect(parseConnection(`curl --referer ${value} https://relay.example.com/v1 -H 'Authorization: Bearer sk-test'`)).toEqual({
    baseUrl: "https://relay.example.com/v1", apiKey: "sk-test", api: "openai-completions",
  });
});

it("拒绝含多个请求 URL 的 curl，不把解析失败的 Key 带入连接", () => {
  const { fetchModels } = setup();
  paste("curl --url https://relay.example.com --url https://other.example -H 'x-api-key: sk-1'");
  expect(screen.getByRole("alert")).toHaveTextContent(/curl.*多个/);
  expect(screen.getByLabelText("Base URL")).toHaveValue("");
  expect(screen.getByLabelText("API Key")).toHaveValue("");
  expect(screen.getByRole("button", { name: "检测并获取模型" })).toBeDisabled();
  expect(fetchModels).not.toHaveBeenCalled();
});

it.each(["失败", "返回空列表"])("获取模型%s后可以按 ID 添加并保存", async (outcome) => {
  const fetchModels = vi.fn(async () => {
    if (outcome === "失败") throw new Error("供应商不支持模型列表");
    return { models: [], warnings: [] };
  });
  const { onSave } = setup(fetchModels);
  paste(CONNECTION);
  expect(screen.queryByLabelText("名称")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "检测并获取模型" }));
  const input = await screen.findByLabelText("手动模型 ID");
  expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();
  fireEvent.change(input, { target: { value: "manual-model" } });
  fireEvent.click(screen.getByRole("button", { name: "按 ID 添加" }));
  expect(screen.getByRole("checkbox", { name: "选择模型 manual-model" })).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "展开模型 manual-model" }));
  expect(screen.getByLabelText("模型 1 上下文")).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(onSave).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ models: [{ id: "manual-model" }] }), {});
});

it("恢复新建草稿时保留尚未添加的手动模型 ID，但不保存它", async () => {
  const onDraftChange = vi.fn<(draft: AddProviderDraft) => void>();
  const onSave = vi.fn(async () => {});
  const props = {
    reservedIds: new Set<string>(),
    existingIds: new Set<string>(),
    fetchModels: vi.fn(async () => ({ models: MODELS, warnings: [] })),
    onSave,
    onCancel: vi.fn(),
    onDraftChange,
  };
  const flow = render(<AddProviderFlowWithDraft {...props} />);
  await loadModels();
  fireEvent.change(screen.getByLabelText("手动模型 ID"), { target: { value: "not-added" } });
  const draftSeed = onDraftChange.mock.lastCall?.[0];
  flow.unmount();
  render(<AddProviderFlowWithDraft {...props} draftSeed={draftSeed} />);

  expect(screen.getByLabelText("手动模型 ID")).toHaveValue("not-added");
  expect(screen.queryByRole("checkbox", { name: "选择模型 not-added" })).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "保存" }));
  expect(onSave).toHaveBeenCalledExactlyOnceWith({
    api: "openai-completions",
    apiKey: "sk-abc",
    baseUrl: "https://relay.example.com/v1",
    id: "relay-example-com",
    kind: "custom",
    name: "relay.example.com",
    models: [{ id: "chat", contextWindow: 128_000, input: ["text", "image"], thinkingLevelMap: { low: "low", high: "high" } }],
  }, { "relay-example-com": { chat: { contextWindow: "provider", thinkingLevelMap: "provider" } } });
});
