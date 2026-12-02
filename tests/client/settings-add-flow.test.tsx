// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { FetchedModel } from "../../src/shared/providers.js";
import { AddProviderFlow, parseConnection } from "../../client/src/components/settings/AddProviderFlow.js";

const CONNECTION = "https://relay.example.com/v1\nsk-abc";
const MODELS: FetchedModel[] = [
  {
    id: "chat",
    chat: true,
    contextWindow: 128_000,
    input: ["text", "image"],
    thinkingLevels: ["low", "high"],
    source: "provider",
    sources: { contextWindow: "provider" },
  },
  { id: "embedding", chat: false, source: "provider" },
];

function setup() {
  const fetchModels = vi.fn(async () => ({ models: MODELS, warnings: [] }));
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
    models: [{ id: "chat", contextWindow: 128_000, input: ["text", "image"] }],
  }), { "relay-example-com": { chat: { contextWindow: "provider" } } });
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
