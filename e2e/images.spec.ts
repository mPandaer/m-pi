import { expect, test, type Page } from "@playwright/test";
import { ensureProject, login, newSession, PROJECT_NAME } from "./helpers/workspace.js";

/** 一张 4x4 不透明红 PNG，压缩后变成 WebP，尺寸远低于 1.5MB 上限。 */
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGO4Y2PzHxkzkC4AAO2YJTEp0GzbAAAAAElFTkSuQmCC";

/** 本次用例创建的会话 id：teardown 按 id 删除，不按标题猜测。 */
const createdSessionIds: string[] = [];

async function newTrackedSession(page: Page): Promise<string> {
  const created = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/sessions" && response.request().method() === "POST");
  await newSession(page, PROJECT_NAME);
  const { session } = (await (await created).json()) as { session: { id: string } };
  createdSessionIds.push(session.id);
  return session.id;
}

test.afterEach(async ({ page }) => {
  const ids = createdSessionIds.splice(0);
  if (ids.length === 0) return;
  const statuses = await page.evaluate(async (sessionIdsToDelete) => {
    const results: number[] = [];
    for (const id of sessionIdsToDelete) {
      const response = await fetch(`/api/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
      results.push(response.status);
    }
    return results;
  }, ids);
  for (const status of statuses) expect([204, 404]).toContain(status);
});

function pngFile() {
  return { name: "pixel.png", mimeType: "image/png", buffer: Buffer.from(PNG_BASE64, "base64") };
}

async function naturalWidth(locator: ReturnType<Page["locator"]>): Promise<number> {
  return locator.evaluate((img) => (img as HTMLImageElement).naturalWidth);
}

test("发一张 PNG 后输入区出现 64px 缩略图并可移除", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);

  await expect(page.getByRole("button", { name: "添加图片" })).toBeEnabled();
  await page.setInputFiles('input[type="file"]', pngFile());
  const attachments = page.getByTestId("composer-attachments");
  await expect(attachments.locator("img")).toBeVisible();
  await expect(attachments.locator("img")).toHaveCount(1);
  const thumbnail = attachments.locator("img");
  await expect.poll(() => naturalWidth(thumbnail)).toBeGreaterThan(0);
  await expect(thumbnail).toHaveCSS("width", "64px");
  await attachments.getByRole("button", { name: "移除图片" }).click();
  await expect(attachments.locator("img")).toHaveCount(0);
});

test("图片-only 消息的气泡只有图，会话标题为图片消息", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  await expect(page.getByRole("button", { name: "添加图片" })).toBeEnabled();
  await page.setInputFiles('input[type="file"]', pngFile());
  await expect(page.getByTestId("composer-attachments").locator("img")).toBeVisible();
  await expect(composer.getByRole("button", { name: "发送" })).toBeEnabled();
  await composer.getByRole("button", { name: "发送" }).click();

  const bubbleImg = feed.locator('img[alt="图片 1"]');
  await expect(bubbleImg).toBeVisible();
  await expect.poll(() => naturalWidth(bubbleImg)).toBeGreaterThan(0);
  // 图片-only：用户气泡没有正文文字（只有图与复制按钮）。
  const bubbleText = await bubbleImg.evaluate((img) => (img.closest("article")?.textContent ?? "").trim());
  expect(bubbleText).toBe("");
  await expect(page.getByRole("navigation", { name: "项目与会话" })
    .getByText("图片消息", { exact: true })).toBeVisible({ timeout: 10_000 });
});

test("重载后同一会话的图片气泡仍经 HTTP 显示", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  const sessionId = await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  await expect(page.getByRole("button", { name: "添加图片" })).toBeEnabled();
  await page.setInputFiles('input[type="file"]', pngFile());
  await expect(page.getByTestId("composer-attachments").locator("img")).toBeVisible();
  await composer.getByRole("button", { name: "发送" }).click();
  await expect(feed.locator('img[alt="图片 1"]')).toBeVisible();
  // 首轮仍被门闩挂起。重载后放行应答，证明没有重开 pi。
  await expect(page.getByRole("navigation", { name: "项目与会话" })
    .getByText("图片消息", { exact: true })).toBeVisible({ timeout: 10_000 });

  await expect(composer.getByRole("button", { name: "停止" })).toBeVisible();
  await page.reload();
  await expect(page.getByTestId("sidebar")).toBeAttached();
  const reloadedImg = feed.locator('img[alt="图片 1"]');
  await expect(reloadedImg).toBeVisible({ timeout: 20_000 });
  await expect.poll(() => naturalWidth(reloadedImg)).toBeGreaterThan(0);
  expect(await reloadedImg.getAttribute("src")).toContain(`/api/sessions/${sessionId}/images/`);
  expect(await page.evaluate(async (id) =>
    (await fetch(`/api/_e2e/release/${id}/image-settle`, { method: "POST" })).ok, sessionId)).toBe(true);
  await expect(feed.getByText("已收到图片")).toBeVisible();
});
