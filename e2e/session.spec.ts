import { expect, test, type Page } from "@playwright/test";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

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

  // 假 pi 的同一条回复里还有一条 bash 工具调用和一条 edit diff，它们在默认收起的执行过程里。
  const feed = page.getByTestId("chat-scroll");
  await feed.getByRole("button", { name: /执行过程/ }).click();
  await expect(feed.getByText("npm test", { exact: true })).toBeVisible();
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
