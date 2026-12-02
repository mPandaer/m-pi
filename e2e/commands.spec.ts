import { realpathSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";

const PASSWORD = "correct horse battery";
const PROJECT_PATH = "/tmp/m-pi-e2e-project";
const PROJECT_NAME = "m-pi-e2e-project";

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByLabel("口令").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByRole("navigation", { name: "项目与会话" })).toBeVisible();
}

async function ensureProject(page: Page): Promise<void> {
  const projectRealPath = realpathSync(PROJECT_PATH);
  const response = await page.request.get("/api/projects");
  const { projects } = (await response.json()) as { projects: Array<{ path: string }> };
  if (!projects.some((project) => project.path === projectRealPath)) {
    const nav = page.getByRole("navigation", { name: "项目与会话" });
    await nav.getByRole("button", { name: /添加项目/ }).click();
    await page.getByLabel("项目路径").fill(PROJECT_PATH);
    const form = page.locator("form").filter({ has: page.getByLabel("项目路径") });
    await form.getByRole("button", { name: "添加项目" }).click();
  }
  await expect(page.getByText(PROJECT_NAME, { exact: true })).toBeVisible();
}

async function newSession(page: Page): Promise<void> {
  await page.getByRole("button", { name: `在 ${PROJECT_NAME} 中新建会话` }).click();
  await expect(page.getByLabel("输入消息")).toBeVisible();
}

test("命令面板、模型选择器、终端命令提示与扩展确认", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);

  const composer = page.getByLabel("输入消息");
  const palette = page.getByRole("listbox", { name: "命令面板" });

  // 输入 `/` 打开命令面板，应用命令和扩展命令都在。
  await composer.fill("/");
  await expect(palette).toBeVisible();
  await expect(palette.getByRole("option", { name: /\/model/ })).toBeVisible();
  await expect(palette.getByRole("option", { name: /\/deploy/ })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();

  // `/model` 直达模型列表。
  await composer.fill("/model");
  await page.keyboard.press("Escape");
  await expect(palette).toBeHidden();
  await page.keyboard.press("Enter");
  const modelDialog = page.getByRole("dialog", { name: "模型与思考级别" });
  await expect(modelDialog).toBeVisible();
  const modelList = modelDialog.getByRole("listbox", { name: "模型" });
  await expect(modelList).toBeVisible();
  await expect(
    modelList.getByRole("option", { name: /anthropic\/claude-sonnet-4/ }),
  ).toBeVisible();
  await expect(modelDialog.getByRole("listbox", { name: "思考强度" })).toBeHidden();
  await expect(modelList.getByRole("option")).toHaveCount(3);
  await page.keyboard.press("Escape");
  await expect(modelList).toBeHidden();
  await page.keyboard.press("Escape");
  await expect(modelDialog).toBeHidden();

  await composer.fill("/thinking");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect(modelDialog.getByRole("listbox", { name: "思考强度" })).toBeVisible();
  await expect(modelList).toBeHidden();
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  await expect(page.getByRole("button", { name: /上下文/ })).toBeVisible();

  // 扩展命令从面板选中后插入 /deploy，Enter 作为 prompt 交给 pi 执行。
  await composer.fill("/dep");
  await expect(palette.getByRole("option", { name: /\/deploy/ })).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(composer).toHaveValue("/deploy ");
  await page.keyboard.press("Enter");
  await expect(page.getByText("部署命令已收到")).toBeVisible();

  // `/settings` 是 TUI 独有命令，Web 端明确提示不支持。
  await composer.fill("/settings");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Enter");
  await expect(page.getByText(/Web 端暂不支持/)).toBeVisible();

  // 扩展 confirm 弹窗：回答后假 pi 继续输出。
  await composer.fill("触发扩展");
  await page.keyboard.press("Enter");
  const extensionDialog = page.getByRole("dialog", { name: "需要确认" });
  await expect(extensionDialog).toBeVisible();
  await expect(extensionDialog.getByText("请确认扩展操作")).toBeVisible();
  await extensionDialog.getByRole("button", { name: "确认" }).click();
  await expect(page.getByText("扩展已确认")).toBeVisible({ timeout: 10_000 });
});

test("150px 高的模型面板可滚动切换模型和思考强度", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  await page.setViewportSize({ width: 390, height: 150 });

  const trigger = page.getByTestId("composer-model");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "模型与思考级别" });
  await dialog.getByRole("button", { name: /^模型 / }).click();
  await expect(dialog.getByRole("button", { name: "返回模型与思考级别" })).toBeInViewport();
  const current = dialog.getByRole("option", { name: /anthropic\/claude-sonnet-4/ });
  await current.scrollIntoViewIfNeeded();
  await expect(current).toBeInViewport({ ratio: 0.5 });
  const next = dialog.getByRole("option", { name: /openai\/gpt-5/ });
  await next.click();
  await expect(trigger).toContainText("openai/gpt-5");
  await expect(dialog.getByRole("button", { name: "模型 openai/gpt-5" })).toBeInViewport();
  await expect(dialog.getByRole("listbox", { name: "模型" })).toBeHidden();

  await dialog.getByRole("button", { name: /^思考强度 / }).click();
  await dialog.getByRole("option", { name: "high", exact: true }).click();
  await expect(trigger).toContainText("high");
});

test("桌面模型菜单先显示两行，并用键盘选择思考强度", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);

  const trigger = page.getByTestId("composer-model");
  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "模型与思考级别" });
  const modelRow = dialog.getByRole("button", { name: "模型 anthropic/claude-sonnet-4" });
  const levelRow = dialog.getByRole("button", { name: /^思考强度 / });
  const modelList = dialog.getByRole("listbox", { name: "模型" });
  const levels = dialog.getByRole("listbox", { name: "思考强度" });
  await expect(modelRow).toBeFocused();
  await expect(dialog.getByRole("button")).toHaveCount(2);
  await expect(modelList).toBeHidden();
  await expect(levels).toBeHidden();

  await modelRow.click();
  await expect(modelList).toBeVisible();
  const rowBox = (await modelRow.boundingBox())!;
  const listBox = (await modelList.boundingBox())!;
  expect(listBox.x + listBox.width <= rowBox.x || listBox.x >= rowBox.x + rowBox.width).toBe(true);
  await page.keyboard.press("Escape");
  await expect(modelRow).toBeFocused();
  await levelRow.click();
  await expect(modelList).toBeHidden();
  const selected = levels.getByRole("option", { selected: true });
  await expect(selected).toHaveAccessibleName("low");
  await expect(selected).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(levels.getByRole("option", { name: "medium" })).toBeFocused();
  await expect(trigger).toContainText("low");
  await page.keyboard.press("Enter");
  await expect(trigger).toContainText("medium");
  await expect(levels).toBeHidden();
  await expect(levelRow).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
});
