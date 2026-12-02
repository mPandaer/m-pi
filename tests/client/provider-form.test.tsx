// @vitest-environment jsdom
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type {
  BackupInfo,
  ProviderConfig,
  ProviderSources,
  ProvidersResponse,
  TakeoverPreview,
} from "../../src/shared/providers.js";
import { AdvancedJson } from "../../client/src/components/settings/AdvancedJson.js";
import { BackupList } from "../../client/src/components/settings/BackupList.js";
import { ProviderDetail } from "../../client/src/components/settings/ProviderDetail.js";
import { ProviderForm } from "../../client/src/components/settings/ProviderForm.js";
import { ProviderList } from "../../client/src/components/settings/ProviderList.js";
import { ProviderSettings } from "../../client/src/components/settings/ProviderSettings.js";
import { slugifyProviderName as clientSlug } from "../../client/src/components/settings/slug.js";
import { TakeoverDialog } from "../../client/src/components/settings/TakeoverDialog.js";
import { slugifyProviderName as serverSlug } from "../../src/server/providers/schema.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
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
      sources={{ relay: { m1: { contextWindow: "models-dev" } } }}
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
  expect(sources).toEqual({ relay: { m1: { contextWindow: "models-dev" } } });
});

it("手动修改的字段来源变成「手填」", async () => {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <ProviderForm
      initial={initialProvider()}
      sources={{ relay: { m1: { contextWindow: "models-dev" } } }}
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

it("价格四项都空时省略，部分填写时只写实填值", async () => {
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
  expect(provider.models[0].cost).toEqual({ input: 1.5 });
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

it("编辑已有模型时补齐档位恒等映射和实报价格，保留逐字段来源", async () => {
  const onSave = vi.fn(async () => undefined);
  render(<ProviderForm initial={initialProvider()} existingIds={new Set()} reservedIds={new Set()}
    onCancel={() => undefined} onSave={onSave} fetchModels={async () => ({ warnings: [], models: [{
      id: "m1", source: "pi-catalog", thinkingLevels: ["off", "low", "max"], cost: { output: 2 },
      sources: { thinkingLevelMap: "pi-catalog", "cost.output": "provider" },
    }] })} />);
  await userEvent.click(screen.getByRole("button", { name: "获取模型列表" }));
  await userEvent.click(await screen.findByRole("checkbox", { name: "选择模型 m1" }));
  await userEvent.click(screen.getByRole("button", { name: "展开模型 m1" }));
  expect(screen.getByLabelText("模型 1 价格 input")).toHaveValue("");
  expect(screen.getByLabelText("模型 1 思考档位映射")).toHaveValue(JSON.stringify({ low: "low", max: "max" }, null, 2));
  await userEvent.click(screen.getByRole("button", { name: "保存", exact: true }));
  await waitFor(() => expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ models: [expect.objectContaining({
    id: "m1", cost: { output: 2 }, thinkingLevelMap: { low: "low", max: "max" },
  })] }), { relay: { m1: { thinkingLevelMap: "pi-catalog", "cost.output": "provider" } } }));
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
    builtinCatalog: { available: false, reason: "test" },
  };
  const preview: TakeoverPreview = {
    file: unmanaged.file,
    planHash: "plan-1",
    dropped: ["providers.anthropic.baseUrl"],
    overrides: ["anthropic"],
  };
  const updatedPreview = { ...preview, planHash: "plan-2", dropped: ["providers.anthropic.headers"] };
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
        const body = JSON.parse(String(init?.body ?? "{}")) as { dryRun?: boolean; planHash?: string };
        if (body.dryRun) return jsonResponse(preview);
        if (body.planHash === preview.planHash) return jsonResponse({ error: {
          code: "takeover-preview-changed", message: "接管方案已变更", details: updatedPreview,
        } }, 409);
        return jsonResponse(updatedPreview);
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
  const request = (index: number) => JSON.parse(String(fetchMock.mock.calls[index][1]?.body));
  expect(first.dryRun).toBe(true);
  expect(request(1)).toEqual({ dryRun: false, revision: "sha256:x", planHash: "plan-1" });
  expect(await screen.findByText("providers.anthropic.headers")).toBeInTheDocument();
  expect(fetchMock).toHaveBeenCalledTimes(2);
  await userEvent.click(screen.getByRole("button", { name: "接管并丢弃这些内容" }));
  expect(request(2)).toEqual({ dryRun: false, revision: "sha256:x", planHash: "plan-2" });
  fetchMock.mockRestore();
});

it("drift 覆盖提交完整供应商列表与 revision", async () => {
  const drift: ProvidersResponse = {
    file: { path: "/a/models.json", state: "drift", revision: "sha256:drift" },
    providers: [initialProvider()],
    external: [],
    backups: [],
    sources: { relay: { m1: { contextWindow: "models-dev" } } },
    builtinCatalog: { available: false, reason: "test" },
  };
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    jsonResponse({
      file: { path: "/a/models.json", state: "managed", revision: "sha256:next" },
      warnings: [],
      affectedSessions: [],
    }),
  );

  render(<ProviderSettings loadOverview={async () => drift} />);
  await userEvent.click(await screen.findByRole("button", { name: "覆盖" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("/api/providers/overwrite");
  const body = JSON.parse(String(init?.body)) as {
    providers: ProviderConfig[];
    revision: string;
    sources: Record<string, unknown>;
  };
  expect(body.revision).toBe("sha256:drift");
  expect(body.providers).toEqual(drift.providers);
  // 外部修改后旧来源失效（spec §9.3）：没有草稿时不带 sources。
  expect(body.sources).toBeUndefined();
  fetchMock.mockRestore();
});

it("解锁后改标识：保存新标识并选中改名后的供应商", async () => {
  const first: ProvidersResponse = {
    file: { path: "/a/models.json", state: "managed", revision: "sha256:r1" },
    providers: [initialProvider()],
    external: [],
    backups: [],
    sources: {},
    builtinCatalog: { available: false, reason: "test" },
  };
  const renamedProvider: ProviderConfig = {
    ...initialProvider(),
    id: "renamed",
    name: "Renamed",
  };
  const renamedOverview: ProvidersResponse = {
    ...first,
    file: { ...first.file, revision: "sha256:r2" },
    providers: [renamedProvider],
  };
  let loads = 0;
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    jsonResponse({ file: renamedOverview.file, warnings: [], affectedSessions: [] }),
  );

  render(
    <ProviderSettings
      loadOverview={async () => {
        loads += 1;
        return loads === 1 ? first : renamedOverview;
      }}
    />,
  );

  await userEvent.click(await screen.findByRole("button", { name: /Relay/ }));
  await userEvent.click(await screen.findByRole("button", { name: "编辑" }));
  expect(screen.getByLabelText("标识")).toBeDisabled();
  await userEvent.click(screen.getByRole("button", { name: "修改标识" }));
  await userEvent.click(screen.getByRole("button", { name: "确认修改标识" }));
  const idInput = screen.getByLabelText("标识");
  await userEvent.clear(idInput);
  await userEvent.type(idInput, "renamed");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

  const [url, init] = fetchMock.mock.calls[0];
  expect(url).toBe("/api/providers/relay");
  const body = JSON.parse(String(init?.body)) as { provider: ProviderConfig };
  expect(body.provider.id).toBe("renamed");

  expect(await screen.findByRole("heading", { name: "Renamed" })).toBeInTheDocument();
  fetchMock.mockRestore();
});

function initialProvider(): ProviderConfig {
  return {
    id: "relay",
    kind: "custom",
    name: "Relay",
    api: "openai-completions",
    baseUrl: "http://x/v1",
    models: [{ id: "m1", contextWindow: 1000 }],
  };
}

it("模型行测试先确认固定提示，再行内显示回复与耗时", async () => {
  const onTestModel = vi.fn(async () => ({
    ok: true,
    reply: "你好！".repeat(100),
    latencyMs: 12,
    model: "m1",
  }));
  render(
    <ProviderDetail
      subject={{ kind: "provider", provider: initialProvider() }}
      onTestModel={onTestModel}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "测试" }));
  expect(
    screen.getByText(/将发送『请回复你好』，可能产生少量费用/),
  ).toBeInTheDocument();
  expect(onTestModel).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "确认测试" }));
  await waitFor(() => expect(onTestModel).toHaveBeenCalledWith("m1"));
  const result = await screen.findByRole("status");
  expect(result).toHaveTextContent("回复：你好！");
  expect(result).toHaveTextContent("12 ms");
  // 回复截断显示，避免长文本撑开表格。
  expect(result.textContent).toContain("…");
});

it("有未保存改动时禁用测试并提示先保存", () => {
  render(
    <ProviderDetail
      subject={{ kind: "provider", provider: initialProvider() }}
      onTestModel={vi.fn()}
      hasUnsavedChanges
    />,
  );
  expect(screen.getByText(/先保存再测试/)).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "测试" })).toBeDisabled();
});

it("测试失败时行内显示脱敏错误", async () => {
  const onTestModel = vi.fn(async () => ({
    ok: false,
    error: "上游返回 HTTP 401：invalid key ***",
    model: "m1",
  }));
  render(
    <ProviderDetail
      subject={{ kind: "provider", provider: initialProvider() }}
      onTestModel={onTestModel}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "测试" }));
  await userEvent.click(screen.getByRole("button", { name: "确认测试" }));

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("测试失败：上游返回 HTTP 401");
  expect(alert).not.toHaveTextContent("sk-");
});

it("外部供应商不显示测试按钮", () => {
  render(
    <ProviderDetail
      subject={{ kind: "external", external: { id: "anthropic", modelCount: 2 } }}
      onTestModel={vi.fn()}
    />,
  );
  expect(screen.queryByRole("button", { name: "测试" })).toBeNull();
});

it("详情顶部「测试连接」测试第一个已选模型", async () => {
  const onTestModel = vi.fn(async () => ({
    ok: true, reply: "你好", latencyMs: 3, model: "m1",
  }));
  const provider = { ...initialProvider(), models: [{ id: "m1" }, { id: "m2" }] };
  render(
    <ProviderDetail
      subject={{ kind: "provider", provider }}
      onTestModel={onTestModel}
    />,
  );

  await userEvent.click(screen.getByRole("button", { name: "测试连接" }));
  expect(screen.getByText(/将发送『请回复你好』/)).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "确认测试" }));
  await waitFor(() => expect(onTestModel).toHaveBeenCalledWith("m1"));
});

it("供应商列表显示标识、Base URL 与状态点，外部组可折叠", async () => {
  render(
    <ProviderList
      providers={[initialProvider()]}
      external={[{ id: "anthropic", modelCount: 2 }]}
      selectedKey={null}
      sources={{}}
      fileState="managed"
      onSelect={vi.fn()}
    />,
  );

  expect(screen.getByText("relay")).toBeInTheDocument();
  expect(screen.getByText(/http:\/\/x\/v1/)).toBeInTheDocument();
  expect(screen.getByRole("img", { name: "已接管" })).toHaveAttribute(
    "data-status",
    "managed",
  );

  // 外部供应商标默认折叠。
  expect(screen.queryByText("anthropic")).toBeNull();
  await userEvent.click(screen.getByRole("button", { name: /由扩展\/内置提供/ }));
  expect(screen.getAllByText("anthropic").length).toBeGreaterThan(0);
  expect(screen.getByRole("img", { name: "由扩展/内置提供" })).toHaveAttribute(
    "data-status",
    "external",
  );
});

it("高级 JSON 语法错误时阻止保存并提示", async () => {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <ProviderForm
      initial={initialProvider()}
      reservedIds={new Set()}
      existingIds={new Set(["relay"])}
      onSave={onSave}
      onCancel={vi.fn()}
    />,
  );

  await userEvent.type(screen.getByLabelText("供应商高级 JSON"), "not json");
  expect(screen.getByText("JSON 语法错误")).toBeInTheDocument();
  expect(screen.getByText(/高级 JSON 有错误/)).toBeInTheDocument();
  const save = screen.getByRole("button", { name: "保存" });
  expect(save).toBeDisabled();
  await userEvent.click(save);
  expect(onSave).not.toHaveBeenCalled();
});

it("删除含非法 JSON 的模型后恢复保存", async () => {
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

  await userEvent.type(screen.getByLabelText("模型 1 高级 JSON"), "not json");
  expect(screen.getByRole("button", { name: "保存" })).toBeDisabled();

  await userEvent.click(screen.getByRole("button", { name: "删除模型 m1" }));
  expect(screen.getByRole("button", { name: "保存" })).toBeEnabled();
  expect(screen.queryByText("高级 JSON 有错误，请先修正再保存。")).toBeNull();
  expect(screen.queryByText("JSON 语法错误")).toBeNull();
});

it("保存后显示警告与受影响会话", async () => {
  const managed: ProvidersResponse = {
    file: { path: "/a/models.json", state: "managed", revision: "sha256:r1" },
    providers: [initialProvider()],
    external: [],
    backups: [],
    sources: {},
    builtinCatalog: { available: false, reason: "test" },
  };
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "/api/providers/relay" && init?.method === "PUT") {
      return jsonResponse({
        file: { path: "/a/models.json", state: "managed", revision: "sha256:r2" },
        warnings: ["已保存，但凭据未在服务环境解析：relay"],
        affectedSessions: ["s1", "s2"],
      });
    }
    return jsonResponse(managed);
  });

  render(<ProviderSettings loadOverview={async () => managed} />);
  await userEvent.click(await screen.findByRole("button", { name: /Relay/ }));
  await userEvent.click(await screen.findByRole("button", { name: "编辑" }));
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(await screen.findByText("已保存。新会话生效")).toBeInTheDocument();
  expect(screen.getByText(/凭据未在服务环境解析/)).toBeInTheDocument();
  expect(screen.getByText(/请重开这些会话/)).toBeInTheDocument();
  expect(screen.getByText(/s1、s2/)).toBeInTheDocument();
  fetchMock.mockRestore();
});

it("保存遇到 409 drift 时显示恢复条并保留草稿", async () => {
  const managed: ProvidersResponse = {
    file: { path: "/a/models.json", state: "managed", revision: "sha256:r1" },
    providers: [initialProvider()],
    external: [],
    backups: [],
    sources: {},
    builtinCatalog: { available: false, reason: "test" },
  };
  const drift: ProvidersResponse = {
    ...managed,
    file: { path: "/a/models.json", state: "drift", revision: "sha256:drift" },
  };
  let loads = 0;
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "/api/providers/relay" && init?.method === "PUT") {
      return new Response(JSON.stringify({
        error: { code: "drift", message: "文件已被外部修改，请先处理" },
      }), { status: 409, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/providers/overwrite") {
      return jsonResponse({
        file: { path: "/a/models.json", state: "managed", revision: "sha256:r3" },
        warnings: [],
        affectedSessions: [],
      });
    }
    loads += 1;
    return jsonResponse(loads === 1 ? managed : drift);
  });

  render(<ProviderSettings />);
  await userEvent.click(await screen.findByRole("button", { name: /Relay/ }));
  await userEvent.click(await screen.findByRole("button", { name: "编辑" }));
  const baseUrl = screen.getByLabelText("Base URL");
  await userEvent.clear(baseUrl);
  await userEvent.type(baseUrl, "http://y/v1");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));

  expect(await screen.findByRole("button", { name: "重新加载" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "覆盖" })).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "还原" })).toBeInTheDocument();

  await userEvent.click(screen.getByRole("button", { name: "覆盖" }));
  await waitFor(() => expect(
    fetchMock.mock.calls.some(([input]) => String(input) === "/api/providers/overwrite"),
  ).toBe(true));
  const overwriteCall = fetchMock.mock.calls.find(
    ([input]) => String(input) === "/api/providers/overwrite",
  )!;
  const body = JSON.parse(String(overwriteCall[1]?.body)) as {
    providers: ProviderConfig[];
    sources?: unknown;
  };
  // 草稿仍在：覆盖提交的是未保存的 Base URL。
  expect(body.providers[0]?.baseUrl).toBe("http://y/v1");
  expect(body.sources).toBeUndefined();
  fetchMock.mockRestore();
});

it("新建供应商遇到 drift 时保留草稿并可由「覆盖」提交", async () => {
  const managed: ProvidersResponse = {
    file: { path: "/a/models.json", state: "managed", revision: "sha256:r1" },
    providers: [initialProvider()],
    external: [],
    backups: [],
    sources: {},
    builtinCatalog: { available: false, reason: "test" },
  };
  const drift: ProvidersResponse = {
    ...managed,
    file: { path: "/a/models.json", state: "drift", revision: "sha256:drift" },
    providers: [...managed.providers, { ...initialProvider(), id: "new-relay", name: "外部创建" }],
  };
  let loads = 0;
  const driftOverview = Promise.withResolvers<Response>();
  const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = typeof input === "string" ? input : input.url;
    if (url === "/api/providers" && init?.method === "POST") {
      return new Response(JSON.stringify({
        error: { code: "drift", message: "文件已被外部修改，请先处理" },
      }), { status: 409, headers: { "content-type": "application/json" } });
    }
    if (url === "/api/providers/overwrite") {
      return jsonResponse({
        file: { path: "/a/models.json", state: "managed", revision: "sha256:r3" },
        warnings: [],
        affectedSessions: [],
      });
    }
    if (url === "/api/providers/fetch-models") {
      return jsonResponse({ models: [
        { id: "new-chat", source: "provider" },
        { id: "embedding", chat: false, source: "provider" },
      ], warnings: [] });
    }
    loads += 1;
    return loads === 2 ? driftOverview.promise : jsonResponse(managed);
  });

  render(<ProviderSettings />);
  await userEvent.click(await screen.findByRole("button", { name: "新建供应商" }));
  await userEvent.type(screen.getByLabelText("Base URL"), "http://new/v1");
  await userEvent.click(screen.getByRole("button", { name: "检测并获取模型" }));
  await userEvent.clear(await screen.findByLabelText("名称"));
  await userEvent.type(screen.getByLabelText("名称"), "New Relay");
  await userEvent.clear(screen.getByLabelText("标识"));
  await userEvent.type(screen.getByLabelText("标识"), "new-relay");
  await userEvent.click(screen.getByRole("button", { name: "展开模型 embedding" }));
  await userEvent.type(screen.getByLabelText("模型 2 上下文"), "24000");
  await userEvent.type(screen.getByLabelText("手动模型 ID"), "manual-model");
  await userEvent.click(screen.getByRole("button", { name: "按 ID 添加" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "选择模型 manual-model" }));
  await userEvent.type(screen.getByLabelText("手动模型 ID"), "not-added");
  await userEvent.click(screen.getByRole("button", { name: "保存" }));
  const createCall = fetchMock.mock.calls.find(([input, init]) => input === "/api/providers" && init?.method === "POST");
  const createProvider = JSON.parse(String(createCall?.[1]?.body)).provider;
  expect(createProvider.models).toEqual([{ id: "new-chat" }]);
  expect(createProvider).not.toHaveProperty("manualId");

  await screen.findByText("正在加载供应商配置…");
  expect(screen.queryByLabelText("Base URL")).not.toBeInTheDocument();
  driftOverview.resolve(jsonResponse(drift));
  expect(await screen.findByRole("button", { name: "重新加载" })).toBeInTheDocument();
  // 未勾选的候选和字段编辑也随草稿恢复。
  expect(await screen.findByLabelText("Base URL")).toHaveValue("http://new/v1");
  expect(screen.getByRole("checkbox", { name: "选择模型 embedding" })).not.toBeChecked();
  expect(screen.getByLabelText("模型 2 上下文")).toHaveValue("24000");
  expect(screen.getByRole("checkbox", { name: "选择模型 manual-model" })).not.toBeChecked();
  expect(screen.getByLabelText("手动模型 ID")).toHaveValue("not-added");
  const wroteOverwrite = () => fetchMock.mock.calls.some(([input]) => String(input) === "/api/providers/overwrite");
  await userEvent.click(screen.getByRole("button", { name: "覆盖" }));
  expect(await screen.findByText(/请换一个供应商标识/)).toBeInTheDocument();
  expect(wroteOverwrite()).toBe(false);
  expect(screen.getByLabelText("标识")).toHaveValue("new-relay");
  await userEvent.clear(screen.getByLabelText("标识"));
  await userEvent.type(screen.getByLabelText("标识"), "renamed-relay");
  await userEvent.click(screen.getByRole("checkbox", { name: "选择模型 new-chat" }));
  await userEvent.click(screen.getByRole("button", { name: "覆盖" }));
  expect(await screen.findByText("请选择至少一个模型", { selector: '[role="alert"] span' })).toBeInTheDocument();
  expect(wroteOverwrite()).toBe(false);
  await userEvent.click(screen.getByRole("checkbox", { name: "选择模型 embedding" }));
  await userEvent.click(screen.getByRole("checkbox", { name: "选择模型 manual-model" }));

  await userEvent.click(screen.getByRole("button", { name: "覆盖" }));
  await waitFor(() => expect(
    fetchMock.mock.calls.some(([input]) => String(input) === "/api/providers/overwrite"),
  ).toBe(true));
  const overwriteCall = fetchMock.mock.calls.find(
    ([input]) => String(input) === "/api/providers/overwrite",
  )!;
  const body = JSON.parse(String(overwriteCall[1]?.body)) as {
    providers: ProviderConfig[];
    sources: ProviderSources;
  };
  expect(body.providers.find((provider) => provider.id === "new-relay")?.name).toBe("外部创建");
  expect(body.sources).toEqual({ "renamed-relay": { embedding: { contextWindow: "manual" } } });
  const created = body.providers.find((provider) => provider.id === "renamed-relay");
  expect(created?.baseUrl).toBe("http://new/v1");
  expect(created?.models).toEqual([{ id: "embedding", contextWindow: 24000 }, { id: "manual-model" }]);
  expect(created).not.toHaveProperty("manualId");
  fetchMock.mockRestore();
});
