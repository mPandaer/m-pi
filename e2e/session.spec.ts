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

/** 项目在多次测试间共享，已存在时只等待它出现在左栏。 */
async function ensureProject(page: Page): Promise<void> {
  // 服务端把 /tmp 解析成 /private/tmp（macOS），用真实路径判断项目是否已存在。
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

/** 共享数据库：把之前测试遗留的未读清掉，避免标题计数相互影响。 */
async function markAllRead(page: Page): Promise<void> {
  await page.evaluate(async () => {
    const response = await fetch("/api/sessions");
    if (!response.ok) throw new Error(`读取会话失败：${response.status}`);
    const { sessions } = (await response.json()) as { sessions: Array<{ id: string }> };
    await Promise.all(sessions.map(async (session) => {
      const read = await fetch(`/api/sessions/${encodeURIComponent(session.id)}/read`, { method: "POST" });
      if (!read.ok) throw new Error(`标记已读失败：${read.status}`);
    }));
  });
  await page.reload();
  await expect(page.getByRole("navigation", { name: "项目与会话" })).toBeVisible();
}

test("登录、添加项目、新建会话并看到流式回复", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);

  await page.getByPlaceholder(/输入消息/).fill("你好");
  await page.keyboard.press("Enter");
  await expect(page.getByText("流式回复")).toBeVisible({ timeout: 10_000 });

  // 假 pi 的同一条回复里还有一条 bash 工具调用和一条 edit diff。
  await expect(page.getByText("npm test", { exact: true })).toBeVisible();
  await page.locator("summary").filter({ hasText: "src/a.ts" }).click();
  await expect(page.getByText("+const a = 2;")).toBeVisible();
});

test("切换到别的会话后完成，左栏未读与标题计数出现", async ({ page }) => {
  await login(page);
  await markAllRead(page);
  await ensureProject(page);

  // 会话 A：发送后保持运行，稍后才完成。
  await newSession(page);
  await page.getByPlaceholder(/输入消息/).fill("长时间任务");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("停止")).toBeVisible({ timeout: 10_000 });

  // 切到会话 B 时 A 仍在后台运行。
  await newSession(page);

  await expect(page).toHaveTitle("(1) m-pi", { timeout: 10_000 });
  const unreadRow = page.getByRole("button", { name: /长时间任务/ });
  await expect(unreadRow).toBeVisible();
  await expect(unreadRow.locator("span.truncate")).toHaveCSS("font-weight", "600");

  await unreadRow.click();
  await expect(page).toHaveTitle("m-pi", { timeout: 5_000 });
  await expect(unreadRow.locator("span.truncate")).toHaveCSS("font-weight", "400");
});
