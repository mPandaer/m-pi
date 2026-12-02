import { appendFileSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const PASSWORD = "correct horse battery";
const PROJECT_PATH = "/tmp/m-pi-e2e-project";
const PROJECT_NAME = "m-pi-e2e-project";
const ORIGIN = "http://127.0.0.1:4173";
const UPSTREAM = "http://127.0.0.1:4174";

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

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByLabel("口令").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByRole("navigation", { name: "项目与会话" })).toBeVisible();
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
  await page.getByRole("button", { name: "设置" }).click();
  await expect(page.getByRole("heading", { name: "供应商" })).toBeVisible();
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
    const takeover = await page.request.post("/api/providers/takeover", {
      data: { dryRun: false, revision: data.file.revision },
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
