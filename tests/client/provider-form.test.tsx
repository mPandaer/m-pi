// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type {
  BackupInfo,
  ProviderConfig,
  ProvidersResponse,
  TakeoverPreview,
} from "../../src/shared/providers.js";
import { AdvancedJson } from "../../client/src/components/settings/AdvancedJson.js";
import { BackupList } from "../../client/src/components/settings/BackupList.js";
import { ProviderForm } from "../../client/src/components/settings/ProviderForm.js";
import { ProviderSettings } from "../../client/src/components/settings/ProviderSettings.js";
import { slugifyProviderName as clientSlug } from "../../client/src/components/settings/slug.js";
import { TakeoverDialog } from "../../client/src/components/settings/TakeoverDialog.js";
import { slugifyProviderName as serverSlug } from "../../src/server/providers/schema.js";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

it("名称生成标识，中文名留空；冲突标红", async () => {
  render(
    <ProviderForm
      initial={null}
      reservedIds={new Set(["anthropic"])}
      existingIds={new Set()}
      onSave={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  await userEvent.type(screen.getByLabelText("名称"), "My Relay");
  expect(screen.getByLabelText("标识")).toHaveValue("my-relay");
  await userEvent.clear(screen.getByLabelText("名称"));
  await userEvent.type(screen.getByLabelText("名称"), "我的中转");
  expect(screen.getByLabelText("标识")).toHaveValue("");
  await userEvent.type(screen.getByLabelText("标识"), "anthropic");
  expect(screen.getByText(/内置|占用/)).toBeInTheDocument();
});

it("标识与已有供应商重名时报错", async () => {
  render(
    <ProviderForm
      initial={null}
      reservedIds={new Set()}
      existingIds={new Set(["relay"])}
      onSave={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  await userEvent.type(screen.getByLabelText("标识"), "relay");
  expect(screen.getByText(/已存在同名供应商/)).toBeInTheDocument();
});

it("高级 JSON 不允许覆盖表单键", async () => {
  render(<AdvancedJson value={{}} onChange={vi.fn()} forbidden={["baseUrl"]} />);
  await userEvent.type(screen.getByRole("textbox"), '{{"baseUrl":"http://x"}');
  expect(screen.getByRole("alert")).toHaveTextContent("baseUrl");
});

it("接管弹窗列出丢弃字段与整条覆盖", () => {
  const preview: TakeoverPreview = {
    file: { path: "/a/models.json", state: "unmanaged", revision: "sha256:x" },
    dropped: ["providers.relay.models[0].foo"],
    overrides: ["anthropic"],
  };
  render(<TakeoverDialog preview={preview} onConfirm={vi.fn()} onCancel={vi.fn()} />);

  expect(screen.getByText("providers.relay.models[0].foo")).toBeInTheDocument();
  expect(screen.getByText("anthropic")).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: "接管并丢弃这些内容" }),
  ).toBeInTheDocument();
});

it("没有文件时接管弹窗的动作是「创建配置」", () => {
  render(
    <TakeoverDialog
      preview={{
        file: { path: "/a/models.json", state: "absent", revision: null },
        dropped: [],
        overrides: [],
      }}
      onConfirm={vi.fn()}
      onCancel={vi.fn()}
    />,
  );
  expect(screen.getByRole("button", { name: "创建配置" })).toBeInTheDocument();
});

it("未改动的来源原样提交", async () => {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <ProviderForm
      initial={initialProvider()}
      sources={{ relay: { m1: { contextWindow: "catalog" } } }}
      reservedIds={new Set()}
      existingIds={new Set(["relay"])}
      onSave={onSave}
      onCancel={vi.fn()}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

  const [provider, sources] = onSave.mock.calls[0] as [
    ProviderConfig,
    Record<string, unknown>,
  ];
  expect(provider.models[0].contextWindow).toBe(1000);
  expect(sources).toEqual({ relay: { m1: { contextWindow: "catalog" } } });
});

it("手动修改的字段来源变成「手填」", async () => {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <ProviderForm
      initial={initialProvider()}
      sources={{ relay: { m1: { contextWindow: "catalog" } } }}
      reservedIds={new Set()}
      existingIds={new Set(["relay"])}
      onSave={onSave}
      onCancel={vi.fn()}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "展开模型 m1" }));
  const context = screen.getByLabelText("模型 1 上下文");
  await userEvent.clear(context);
  await userEvent.type(context, "2000");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

  const [provider, sources] = onSave.mock.calls[0] as [
    ProviderConfig,
    Record<string, unknown>,
  ];
  expect(provider.models[0].contextWindow).toBe(2000);
  expect(sources).toEqual({ relay: { m1: { contextWindow: "manual" } } });
});

it("价格四项都空时省略，部分填写时缺项补 0", async () => {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <ProviderForm
      initial={null}
      reservedIds={new Set()}
      existingIds={new Set()}
      onSave={onSave}
      onCancel={vi.fn()}
    />,
  );

  await userEvent.type(screen.getByLabelText("名称"), "Relay");
  await userEvent.type(screen.getByLabelText("Base URL"), "http://x/v1");
  await userEvent.type(screen.getByLabelText("新模型 ID"), "m1");
  await userEvent.click(screen.getByRole("button", { name: "添加模型" }));
  await userEvent.type(screen.getByLabelText("模型 1 价格 input"), "1.5");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));

  const provider = onSave.mock.calls[0][0] as ProviderConfig;
  expect(provider.models[0].cost).toEqual({
    input: 1.5,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
  });
});

it("备份列表显示无法解析的模型数与可还原按钮", async () => {
  const onRestore = vi.fn().mockResolvedValue(undefined);
  const backups: BackupInfo[] = [
    {
      name: "models-20261129-100000-000-save.json",
      createdAt: "2026-11-29T10:00:00.000Z",
      reason: "save",
      size: 2048,
      modelCount: null,
    },
    {
      name: "models-20261129-090000-000-takeover.json",
      createdAt: "2026-11-29T09:00:00.000Z",
      reason: "takeover",
      size: 1024,
      modelCount: 3,
    },
  ];
  render(<BackupList backups={backups} onRestore={onRestore} />);

  expect(screen.getByText("无法解析")).toBeInTheDocument();
  expect(screen.getByText("3 个模型")).toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", {
      name: "还原 models-20261129-100000-000-save.json",
    }),
  );
  expect(onRestore).toHaveBeenCalledWith("models-20261129-100000-000-save.json");
});

it("前端 slug 与服务端算法一致", () => {
  for (const name of ["My Relay", "我的中转", "  A__b.c ", "OpenAI/GPT-4", "---"]) {
    expect(clientSlug(name)).toBe(serverSlug(name));
  }
});

it("unmanaged 接管先 dry-run，确认后再次写入", async () => {
  const unmanaged: ProvidersResponse = {
    file: { path: "/a/models.json", state: "unmanaged", revision: "sha256:x" },
    providers: [],
    external: [],
    backups: [],
    sources: {},
  };
  const preview: TakeoverPreview = {
    file: unmanaged.file,
    dropped: ["providers.anthropic.baseUrl"],
    overrides: ["anthropic"],
  };
  const fetchMock = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(async (input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url === "/api/providers/takeover") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { dryRun?: boolean };
        return jsonResponse(body.dryRun === true ? preview : preview);
      }
      return jsonResponse(unmanaged);
    });

  render(<ProviderSettings loadOverview={async () => unmanaged} />);
  await userEvent.click(await screen.findByRole("button", { name: "备份并接管" }));

  expect(await screen.findByText("providers.anthropic.baseUrl")).toBeInTheDocument();
  await userEvent.click(
    screen.getByRole("button", { name: "接管并丢弃这些内容" }),
  );
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

  const first = JSON.parse(String(fetchMock.mock.calls[0][1]?.body)) as {
    dryRun?: boolean;
  };
  const second = JSON.parse(String(fetchMock.mock.calls[1][1]?.body)) as {
    dryRun?: boolean;
  };
  expect(first.dryRun).toBe(true);
  expect(second.dryRun).toBe(false);
  fetchMock.mockRestore();
});

function initialProvider(): ProviderConfig {
  return {
    id: "relay",
    name: "Relay",
    api: "openai-completions",
    baseUrl: "http://x/v1",
    models: [{ id: "m1", contextWindow: 1000 }],
  };
}
