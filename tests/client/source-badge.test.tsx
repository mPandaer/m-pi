// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { FetchedModel, ProviderConfig, SourceKind } from "../../src/shared/providers.js";
import { ProviderForm } from "../../client/src/components/settings/ProviderForm.js";
import { SourceBadge } from "../../client/src/components/settings/SourceBadge.js";

function renderForm(fetchModels: ReturnType<typeof vi.fn>) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <ProviderForm
      initial={null}
      reservedIds={new Set()}
      existingIds={new Set()}
      fetchModels={fetchModels}
      onSave={onSave}
      onCancel={vi.fn()}
    />,
  );
  return onSave;
}

const fetched: FetchedModel = {
  id: "m1",
  name: "Model 1",
  contextWindow: 64000,
  maxTokens: 4096,
  input: ["text", "image"],
  reasoning: true,
  cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  source: "models-dev",
  sources: {
    contextWindow: "models-dev",
    maxTokens: "models-dev",
    input: "models-dev",
    reasoning: "models-dev",
    cost: "models-dev",
  },
};

it("SourceBadge 显示五种来源，未指定时不渲染", () => {
  const labels: Array<[SourceKind, string]> = [
    ["provider", "供应商"],
    ["pi-catalog", "pi 目录"],
    ["models-dev", "目录（参考）"],
    ["default", "默认"],
    ["manual", "手填"],
  ];
  for (const [kind, label] of labels) {
    const { unmount } = render(<SourceBadge kind={kind} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    unmount();
  }
  const { container } = render(<SourceBadge />);
  expect(container).toBeEmptyDOMElement();
});

it("获取模型列表后勾选候选，逐字段预填并保存来源", async () => {
  const fetchModels = vi.fn().mockResolvedValue({ models: [fetched], warnings: [] });
  const onSave = renderForm(fetchModels);

  await userEvent.type(screen.getByLabelText("名称"), "Relay");
  await userEvent.type(screen.getByLabelText("Base URL"), "http://x/v1");
  await userEvent.click(screen.getByRole("button", { name: "获取模型列表" }));

  await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(1));
  expect(fetchModels.mock.calls[0]?.[0]).toMatchObject({
    api: "openai-completions",
    baseUrl: "http://x/v1",
  });

  const checkbox = await screen.findByLabelText("选择模型 m1");
  await userEvent.click(checkbox);

  expect(screen.getByLabelText("模型 1 上下文")).toHaveValue("64000");
  expect(screen.getByLabelText("模型 1 最大输出")).toHaveValue("4096");
  expect(screen.getAllByText("目录（参考）").length).toBeGreaterThan(0);

  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

  const [provider, sources] = onSave.mock.calls[0] as [
    ProviderConfig,
    Record<string, Record<string, SourceKind>>,
  ];
  expect(provider.models[0]).toMatchObject({
    id: "m1",
    contextWindow: 64000,
    maxTokens: 4096,
    input: ["text", "image"],
    reasoning: true,
    cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
  });
  expect(sources).toEqual({
    relay: {
      m1: {
        contextWindow: "models-dev",
        maxTokens: "models-dev",
        input: "models-dev",
        reasoning: "models-dev",
        "cost.input": "models-dev",
        "cost.output": "models-dev",
        "cost.cacheRead": "models-dev",
        "cost.cacheWrite": "models-dev",
      },
    },
  });
});

it("取消勾选会移除由本次拉取新增的候选", async () => {
  const fetchModels = vi
    .fn()
    .mockResolvedValue({ models: [fetched], warnings: [] });
  renderForm(fetchModels);

  await userEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  const checkbox = await screen.findByLabelText("选择模型 m1");
  await userEvent.click(checkbox);
  expect(screen.getByLabelText("模型 1 上下文")).toHaveValue("64000");

  await userEvent.click(checkbox);
  expect(screen.queryByLabelText("模型 1 上下文")).not.toBeInTheDocument();
});

it("!command 凭据要求临时明文 Key，且不改写表单里的 key", async () => {
  const fetchModels = vi.fn().mockResolvedValue({ models: [], warnings: [] });
  renderForm(fetchModels);

  await userEvent.type(screen.getByLabelText("Base URL"), "http://x/v1");
  const keyInput = screen.getByLabelText("API Key");
  await userEvent.type(keyInput, "!echo key");
  await userEvent.click(screen.getByRole("button", { name: "获取模型列表" }));

  const dialog = await screen.findByRole("dialog");
  expect(dialog).toBeInTheDocument();
  expect(fetchModels).not.toHaveBeenCalled();

  await userEvent.type(screen.getByLabelText("临时 API Key"), "temp-key");
  await userEvent.click(screen.getByRole("button", { name: "使用临时 Key 获取" }));

  await waitFor(() => expect(fetchModels).toHaveBeenCalledTimes(1));
  expect(fetchModels.mock.calls[0]?.[0]).toMatchObject({ apiKey: "temp-key" });
  expect(keyInput).toHaveValue("!echo key");
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
});

it("非 openai-completions 协议标注「实验」", () => {
  render(
    <ProviderForm
      initial={null}
      reservedIds={new Set()}
      existingIds={new Set()}
      onSave={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  expect(
    screen.getByRole("option", { name: "openai-completions" }),
  ).toBeInTheDocument();
  for (const api of [
    "openai-responses",
    "anthropic-messages",
    "google-generative-ai",
    "azure-openai-responses",
  ]) {
    expect(
      screen.getByRole("option", { name: `${api}（实验）` }),
    ).toBeInTheDocument();
  }
});
