import { fork } from "node:child_process";
import { appendFileSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const PASSWORD = "correct horse battery";
const PROJECT_PATH = "/tmp/m-pi-e2e-project";
const PROJECT_NAME = "m-pi-e2e-project";
const ORIGIN = "http://127.0.0.1:4173";
const UPSTREAM = "http://127.0.0.1:4174";
const CUSTOM_KEY = "e2e-relay-key";
const RICH_CONTEXT_WINDOW = 234_567;

const UNMANAGED_MODELS = {
  $schema: "https://models.dev/schema.json",
  providers: {
    "raw-relay": {
      api: "openai-completions",
      baseUrl: `${UPSTREAM}/v1`,
      models: [{ id: "e2e-model" }],
      unknownField: true,
    },
    anthropic: {
      api: "anthropic-messages",
      baseUrl: "https://api.anthropic.com",
      models: [{ id: "claude-external" }],
    },
  },
};

interface ProvidersOverview {
  file: { path: string; state: string; revision: string | null };
  providers: Array<{ id: string }>;
}

async function login(page: Page, origin = ORIGIN): Promise<void> {
  await page.goto(origin);
  await page.getByLabel("口令").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByRole("navigation", { name: "项目与会话" })
    .or(page.getByRole("button", { name: "打开项目列表" }))).toBeVisible();
}

/** 项目在多次测试间共享，已存在时只等待它出现在左栏。 */
async function ensureProject(page: Page): Promise<void> {
  const projectRealPath = realpathSync(PROJECT_PATH);
  const response = await page.request.get("/api/projects");
  const { projects } = (await response.json()) as { projects: Array<{ path: string }> };
  const nav = page.getByRole("navigation", { name: "项目与会话" });
  if (!projects.some((project) => project.path === projectRealPath)) {
    await nav.getByRole("button", { name: /添加项目/ }).click();
    await page.getByLabel("项目路径").fill(PROJECT_PATH);
    const form = page.locator("form").filter({ has: page.getByLabel("项目路径") });
    await form.getByRole("button", { name: "添加项目" }).click();
  }
  await expect(nav.getByText(PROJECT_NAME, { exact: true })).toBeVisible();
}

async function newSession(page: Page): Promise<void> {
  await page.getByRole("button", { name: `在 ${PROJECT_NAME} 中新建会话` }).click();
  await expect(page.getByLabel("输入消息")).toBeVisible();
}

async function openSettings(page: Page): Promise<void> {
  const openProjects = page.getByRole("button", { name: "打开项目列表" });
  if (await openProjects.isVisible()) await openProjects.click();
  await page.getByRole("button", { name: "设置" }).click();
  await expect(page.getByRole("heading", { name: "供应商" })).toBeVisible();
}

async function createModelsFile(page: Page): Promise<void> {
  await page.getByRole("button", { name: "创建配置" }).click();
  await page.getByRole("dialog", { name: "创建 models.json" })
    .getByRole("button", { name: "创建配置" }).click();
  await expect(page.getByText("models.json 由 m-pi 管理")).toBeVisible();
}

async function openFreshManagedSettings(page: Page): Promise<void> {
  await login(page);
  rmSync(await modelsPath(page), { force: true });
  await openSettings(page);
  await createModelsFile(page);
}

async function fetchCustomModels(page: Page, url: string): Promise<void> {
  await page.getByRole("button", { name: "新建供应商" }).click();
  await page.getByLabel("粘贴连接信息").fill(`${url}\n${CUSTOM_KEY}`);
  await expect(page.getByLabel("API Key", { exact: true })).toHaveValue(CUSTOM_KEY);
  await page.getByRole("button", { name: "检测并获取模型" }).click();
  await expect(page.getByRole("checkbox", { name: /e2e-model/ })).toBeChecked();
}

async function saveCustomProvider(page: Page, id: string, name: string): Promise<void> {
  await page.getByLabel("名称", { exact: true }).fill(name);
  await page.getByLabel("标识", { exact: true }).fill(id);
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await expect(page.getByRole("heading", { name, exact: true })).toBeVisible();
}

async function overview(page: Page): Promise<ProvidersOverview> {
  const response = await page.request.get("/api/providers");
  expect(response.ok()).toBeTruthy();
  return (await response.json()) as ProvidersOverview;
}

/** 写文件前先删掉，测试不依赖其他用例留下的状态。 */
async function modelsPath(page: Page): Promise<string> {
  const data = await overview(page);
  return data.file.path;
}

test("供应商设置：创建、拉取、保存、测试、切模型", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);

  // 从干净的 absent 状态开始（删除文件不影响 state 指纹，absent 优先）。
  rmSync(await modelsPath(page), { force: true });

  await openSettings(page);
  await expect(page.getByText(/尚未创建 models.json/)).toBeVisible();
  await page.getByRole("button", { name: "创建配置" }).click();
  const createDialog = page.getByRole("dialog", { name: "创建 models.json" });
  await expect(createDialog).toBeVisible();
  await createDialog.getByRole("button", { name: "创建配置" }).click();
  await expect(page.getByText("models.json 由 m-pi 管理")).toBeVisible();

  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  const detail = page.getByTestId("provider-detail");
  const expectNoOverflow = async () => {
    const widths = await detail.evaluate((node) => [
      node.scrollWidth - node.clientWidth,
      document.documentElement.scrollWidth - document.documentElement.clientWidth,
    ]);
    expect(widths).toEqual([0, 0]);
  };
  await page.getByRole("button", { name: "新建供应商" }).click();
  await page.getByLabel("粘贴连接信息").fill(`${UPSTREAM}/v1`);
  await expectNoOverflow();
  await page.route("**/api/providers/fetch-models", (route) => route.fulfill({
    status: 502,
    json: { error: { code: "test", message: "上游连接失败" } },
  }), { times: 1 });
  await page.getByRole("button", { name: "检测并获取模型" }).click();
  await expect(detail.getByRole("alert")).toContainText("上游连接失败");
  await expect(page.getByLabel("Base URL", { exact: true })).toBeEditable();
  await expect(page.getByRole("radio", { name: "anthropic-messages" })).toBeEnabled();
  await page.getByRole("button", { name: "重试获取模型" }).click();
  const modelCheckbox = page.getByRole("checkbox", { name: /e2e-model/ });
  await expect(modelCheckbox).toBeVisible();
  await expect(modelCheckbox).toBeChecked();
  await page.getByRole("button", { name: "展开模型 e2e-model" }).click();
  await expectNoOverflow();
  const modelId = page.getByLabel("模型 ID", { exact: true });
  await modelId.fill("long-model-id-".repeat(12));
  await expectNoOverflow();
  await modelId.fill("e2e-model");
  await page.getByLabel("名称", { exact: true }).fill("E2E Relay");
  await page.getByLabel("标识", { exact: true }).fill("e2e-relay");
  await expectNoOverflow();
  await page.getByRole("button", { name: "保存", exact: true }).click();
  await page.setViewportSize(desktop);

  // 保存后回到详情页；文件状态由 absent 变为 managed。
  await expect(page.getByText("models.json 由 m-pi 管理")).toBeVisible();
  await expect(page.getByRole("heading", { name: "E2E Relay" })).toBeVisible();

  await page.getByRole("button", { name: "测试", exact: true }).first().click();
  await page.getByRole("button", { name: "确认测试" }).click();
  await expect(page.getByText(/你好！/)).toBeVisible();

  await page.getByRole("button", { name: "← 返回会话" }).click();
  await page.getByTestId("composer-model").click();
  const modelDialog = page.getByRole("dialog", { name: "模型与思考级别" });
  await modelDialog.getByRole("button", { name: /^模型 / }).click();
  await expect(modelDialog.getByRole("option", { name: /e2e-relay\/e2e-model/ })).toBeVisible();
});

test("接管预览：未管理文件的丢弃项在确认前可见", async ({ page }) => {
  await login(page);
  const path = await modelsPath(page);
  rmSync(path, { force: true });
  writeFileSync(path, `${JSON.stringify(UNMANAGED_MODELS, null, 2)}\n`);

  try {
    await openSettings(page);
    await expect(page.getByText(/现有 models.json 不由 m-pi 管理/)).toBeVisible();
    await page.getByRole("button", { name: "备份并接管" }).click();

    const dialog = page.getByRole("dialog", { name: "接管 models.json" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("将丢弃的字段")).toBeVisible();
    await expect(dialog.getByText("providers.raw-relay.unknownField", { exact: true })).toBeVisible();
    await expect(dialog.getByText("将丢弃的内置/扩展供应商覆盖")).toBeVisible();
    await expect(dialog.getByText("anthropic", { exact: true })).toBeVisible();

    await dialog.getByRole("button", { name: "取消" }).click();
    await expect(dialog).toBeHidden();
  } finally {
    // 取消不写盘；删掉外部文件，让后续用例重新从 absent 开始。
    rmSync(path, { force: true });
  }
});

test("外部修改后出现 drift 横幅，可覆盖恢复管理状态", async ({ page }) => {
  await login(page);

  // 确保有 m-pi 管理的文件（前面的用例不保证执行顺序）。
  let data = await overview(page);
  if (data.file.state !== "managed" && data.file.state !== "drift") {
    const preview = await page.request.post("/api/providers/takeover", {
      data: { dryRun: true, revision: data.file.revision },
      headers: { origin: ORIGIN },
    });
    expect(preview.ok()).toBeTruthy();
    const { planHash } = await preview.json();
    const takeover = await page.request.post("/api/providers/takeover", {
      data: { dryRun: false, revision: data.file.revision, planHash },
      headers: { origin: ORIGIN },
    });
    expect(takeover.ok()).toBeTruthy();
    data = await overview(page);
  }
  expect(data.file.state).toBe("managed");
  const path = data.file.path;

  // 外部追加一个换行：内容仍合法，但哈希与 state 指纹不一致。
  appendFileSync(path, "\n");
  expect(readFileSync(path, "utf8").endsWith("\n\n")).toBe(true);

  await openSettings(page);
  await expect(page.getByText(/models.json 已在 m-pi 之外被修改/)).toBeVisible();
  await page.getByRole("button", { name: "覆盖", exact: true }).click();
  await expect(page.getByText("models.json 由 m-pi 管理")).toBeVisible();
});

test("自定义供应商保存富清单，上下文值与供应商徽章保留在详情", async ({ page }) => {
  await openFreshManagedSettings(page);
  await fetchCustomModels(page, `${UPSTREAM}/v1`);
  await saveCustomProvider(page, "rich-relay", "富清单中转");
  const path = await modelsPath(page);
  const expectedLevels = { low: "low", medium: "medium", high: "high" };
  const written = JSON.parse(readFileSync(path, "utf8"));
  expect(written.providers["rich-relay"].models[0].thinkingLevelMap).toEqual(expectedLevels);
  expect(written.providers["rich-relay"].models[0].cost).toEqual({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  const savedOverview = await (await page.request.get("/api/providers")).json();
  expect(savedOverview.sources["rich-relay"]["e2e-model"]).toMatchObject({
    thinkingLevelMap: "provider", "cost.input": "provider", "cost.output": "default",
    "cost.cacheRead": "default", "cost.cacheWrite": "default",
  });

  const detail = page.getByTestId("provider-detail");
  const row = detail.getByRole("row").filter({ hasText: "rich-relay/e2e-model" });
  await expect(row.getByRole("cell", { name: String(RICH_CONTEXT_WINDOW), exact: true })).toBeVisible();
  await detail.getByRole("button", { name: "编辑" }).click();
  await detail.getByRole("button", { name: "展开模型 e2e-model" }).click();
  const contextWindow = detail.getByLabel("模型 1 上下文", { exact: true });
  await expect(contextWindow).toHaveValue(String(RICH_CONTEXT_WINDOW));
  await expect(detail.getByLabel("模型 1 价格 input")).toHaveValue("0");
  await expect(detail.getByLabel("模型 1 价格 output")).toHaveValue("");
  await expect(detail.locator("label").filter({ hasText: /^上下文/ })
    .getByText("供应商", { exact: true })).toBeVisible();

  // 先清空已写的映射，确保第二次写盘来自编辑页的拉取，而不是保留创建结果。
  await detail.getByLabel("模型 1 思考档位映射").fill("{}");
  await detail.getByRole("button", { name: "保存", exact: true }).click();
  await expect(detail.getByRole("button", { name: "编辑" })).toBeVisible();
  expect(JSON.parse(readFileSync(path, "utf8")).providers["rich-relay"].models[0]).not.toHaveProperty("thinkingLevelMap");
  await detail.getByRole("button", { name: "编辑" }).click();
  await detail.getByRole("button", { name: "获取模型列表" }).click();
  await detail.getByRole("checkbox", { name: "选择模型 e2e-model" }).check();
  await detail.getByRole("button", { name: "保存", exact: true }).click();
  await expect(detail.getByRole("button", { name: "编辑" })).toBeVisible();
  expect(JSON.parse(readFileSync(path, "utf8")).providers["rich-relay"].models[0].thinkingLevelMap).toEqual(expectedLevels);
});

test("富清单请求被拒绝后回退到普通清单，上下文显示默认来源", async ({ page }) => {
  await openFreshManagedSettings(page);
  await fetchCustomModels(page, `${UPSTREAM}/v1?fixture=plain`);

  const detail = page.getByTestId("provider-detail");
  await expect(detail.getByRole("status")).toContainText("完整清单不可用（上游返回 HTTP 400），已改用标准 /models");
  await detail.getByRole("button", { name: "展开模型 e2e-model" }).click();
  await expect(detail.locator("label").filter({ hasText: /^上下文/ })
    .getByText("默认", { exact: true })).toBeVisible();
});

test("从内置供应商分组搜索并添加 opencode，只写入 apiKey", async ({ page }) => {
  await openFreshManagedSettings(page);
  const builtin = page.getByRole("region", { name: "内置供应商", exact: true });
  await builtin.getByRole("button", { name: /^内置供应商/ }).click();
  const search = builtin.getByRole("searchbox", { name: "搜索内置供应商" });
  const opencode = builtin.getByTitle("OpenCode Zen", { exact: true });
  await expect(opencode).toBeVisible();
  await search.fill("zzz");
  await expect(opencode).toHaveCount(0);
  await search.fill("code");
  await expect(opencode).toBeVisible();
  await opencode.click();

  const detail = page.getByTestId("provider-detail");
  await expect(detail.getByRole("heading", { name: "OpenCode Zen" })).toBeVisible();
  await expect(detail.getByRole("region", { name: "内置模型" })
    .getByText("E2E OpenCode 更新模型", { exact: true })).toBeVisible();
  const apiKey = "e2e-opencode-key";
  await detail.getByLabel("API Key", { exact: true }).fill(apiKey);
  await detail.getByRole("button", { name: "保存", exact: true }).click();
  await expect(builtin.getByRole("button", { name: /OpenCode Zen.*已配置/ })).toBeVisible();

  const path = await modelsPath(page);
  expect(JSON.parse(readFileSync(path, "utf8")).providers.opencode).toEqual({ apiKey });
});

test("390×844 设置页从列表进入详情，保存按钮固定可点且无横向滚动", async ({ page }) => {
  await openFreshManagedSettings(page);
  await fetchCustomModels(page, `${UPSTREAM}/v1`);
  await saveCustomProvider(page, "mobile-relay", "手机中转");
  await page.getByRole("button", { name: "← 返回会话" }).click();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByRole("button", { name: "打开项目列表" })).toBeVisible();
  await openSettings(page);
  const list = page.getByTestId("provider-list");
  const detail = page.getByTestId("provider-detail");
  const expectNoOverflow = async () => {
    expect(await page.evaluate(() => {
      const { scrollWidth, clientWidth } = document.documentElement;
      return scrollWidth === clientWidth;
    })).toBe(true);
  };
  await expect(list).toBeVisible();
  await expect(detail).toBeHidden();
  await expectNoOverflow();
  await list.getByRole("button", { name: /手机中转/ }).click();
  await expect(list).toBeHidden();
  await detail.getByRole("button", { name: "编辑" }).click();
  await detail.getByLabel("名称", { exact: true }).fill("手机中转已编辑");

  const actions = detail.getByTestId("provider-actions");
  await expect(actions).toHaveCSS("position", "sticky");
  const save = actions.getByRole("button", { name: "保存", exact: true });
  await expect(save).toBeInViewport();
  await expectNoOverflow();
  await save.click();
  await expect(detail.getByRole("heading", { name: "手机中转已编辑", exact: true })).toBeVisible();
});

test.describe("pi 内置目录缺失", () => {
  // 独立启动，不改动共享服务的安装目录、配置或模型文件。
  test("内置分组显示不可用，自定义供应商仍可检测并保存", async ({ page }) => {
    const server = fork(new URL("./server.ts", import.meta.url), {
      execArgv: ["--import", "tsx"],
      env: { ...process.env, M_PI_E2E_NO_CATALOG: "1" },
    });
    const closed = new Promise<void>((resolve) => server.once("close", () => resolve()));
    try {
      const { origin, upstream } = await new Promise<{ origin: string; upstream: string }>((resolve, reject) => {
        server.once("message", (message) => resolve(message as { origin: string; upstream: string }));
        server.once("error", reject);
        void closed.then(() => reject(new Error("目录缺失场景的 e2e 服务未启动")));
      });
      await login(page, origin);
      await openSettings(page);
      const builtin = page.getByRole("region", { name: "内置供应商", exact: true });
      await expect(builtin).toContainText("内置目录不可用，暂时只读：未找到包含内置目录的 pi 安装目录");
      await expect(builtin.getByRole("button", { name: /^内置供应商/ })).toHaveCount(0);
      await createModelsFile(page);
      await fetchCustomModels(page, `${upstream}/v1`);
      await saveCustomProvider(page, "no-catalog-relay", "无目录自定义中转");
      await expect(page.getByTestId("provider-detail").getByRole("cell", {
        name: "no-catalog-relay/e2e-model", exact: true,
      })).toBeVisible();
    } finally {
      server.kill();
      await closed;
    }
  });
});
