import { expect, test, type Page } from "@playwright/test";
import { newSession, prepareOnDesktop, reloadInMobile, sendOnMobile } from "./helpers/workspace.js";

/** 一张 4x4 不透明红 PNG，压缩后是 WebP，远低于 1.5MB 上限。 */
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGO4Y2PzHxkzkC4AAO2YJTEp0GzbAAAAAElFTkSuQmCC";

/** 本次用例创建的会话 id：teardown 按 id 删除，不按标题猜测。 */
const createdSessionIds: string[] = [];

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

/**
 * 手机壳没有桌面侧栏的新建入口，空会话在首次 prompt 前也不进会话列表：
 * 先在桌面宽度建好会话并发一条消息，再切到手机视口重载。
 */
async function prepareMobileSession(page: Page): Promise<void> {
  await prepareOnDesktop(page);
  const created = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/sessions" && response.request().method() === "POST");
  await newSession(page);
  const { session } = await (await created).json() as { session: { id: string } };
  createdSessionIds.push(session.id);
  await page.getByLabel("输入消息").fill("你好");
  await page.getByTestId("composer").getByRole("button", { name: "发送" }).click();
  await expect(page.getByTestId("chat-scroll").getByText("流式回复")).toBeVisible({ timeout: 15_000 });
  await reloadInMobile(page);
}

test.describe("手机端图片与路径", () => {
  test.use({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("点气泡缩略图全屏预览，点背景关闭并把焦点还给缩略图", async ({ page }) => {
    await prepareMobileSession(page);

    await expect(page.getByRole("button", { name: "添加图片" })).toBeEnabled();
    await page.setInputFiles('input[type="file"]', {
      name: "pixel.png",
      mimeType: "image/png",
      buffer: Buffer.from(PNG_BASE64, "base64"),
    });
    // 上一轮可能仍在运行，手机端此时是「排队发送」。
    await page.getByTestId("composer").getByRole("button", { name: /^(发送|排队发送)$/ }).click();

    const thumbnail = page.getByTestId("mobile-chat-feed").getByRole("button", { name: "图片 1" });
    await expect(thumbnail).toBeVisible();
    await thumbnail.tap();

    const dialog = page.getByRole("dialog", { name: "图片 1" });
    await expect(dialog).toBeVisible();
    const preview = dialog.locator("img");
    // 预览从本地副本解码出真实尺寸，不是空占位。
    await expect.poll(() => preview.evaluate((img) => (img as HTMLImageElement).naturalWidth))
      .toBeGreaterThan(0);
    await expect(page.getByRole("button", { name: "关闭图片预览" })).toBeFocused();

    // 点图外的遮罩关闭；焦点回到打开它的缩略图。
    await page.touchscreen.tap(8, 8);
    await expect(dialog).toHaveCount(0);
    await expect(thumbnail).toBeFocused();
  });

  test("路径在底部 sheet 里完整显示，关闭后焦点回到路径入口", async ({ page }) => {
    await prepareMobileSession(page);
    await sendOnMobile(page, "路径样例");

    const path = "/tmp/m-pi-e2e-project/src/main.ts";
    const link = page.getByTestId("mobile-chat-feed").getByRole("button", { name: path });
    await expect(link).toBeVisible({ timeout: 15_000 });
    await link.tap();

    const sheet = page.getByRole("dialog", { name: "文件路径" });
    await expect(sheet).toBeVisible();
    const value = sheet.getByTestId("path-sheet-value");
    await expect(value).toHaveText(path);
    await expect(value).toBeInViewport({ ratio: 1 });
    // sheet 贴在手机壳底部，整块落在视口内。
    const [sheetBox, shellBox] = await Promise.all([
      sheet.boundingBox(),
      page.getByTestId("mobile-shell").boundingBox(),
    ]);
    expect(Math.round(sheetBox!.y + sheetBox!.height)).toBe(Math.round(shellBox!.y + shellBox!.height));

    await sheet.getByRole("button", { name: "关闭" }).tap();
    await expect(sheet).toHaveCount(0);
    await expect(link).toBeFocused();
  });
});
