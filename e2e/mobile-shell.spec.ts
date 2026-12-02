import { expect, test } from "@playwright/test";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

test.describe("移动端固定壳", () => {
  test.use({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("对话区滚动时标题贴顶、输入区贴底，页面本身不滚动", async ({ page }) => {
    await login(page);
    const drawer = page.getByRole("button", { name: "打开项目列表" });
    await drawer.tap();
    await ensureProject(page);
    await newSession(page);
    const feed = page.getByTestId("chat-scroll");
    // 共享数据库可能恢复旧会话，等新建会话的空对话出现再发消息。
    await expect(feed.getByText("开始新的对话", { exact: true })).toBeVisible();
    const input = page.getByLabel("输入消息");
    await input.fill("长对话滚动样例");
    await page.keyboard.press("Enter");
    await expect(feed).toBeVisible();
    await expect(feed.getByTestId("virtual-entries")).toBeAttached();
    await expect(feed.getByText("历史消息 205", { exact: true })).toBeVisible();
    await expect(input).toBeEditable();

    const composer = page.getByTestId("composer");
    const heading = page.getByRole("heading", { level: 1 });
    // 标题在单行会话头内垂直居中；用整行的上边缘测贴顶，不把内边距算进去。
    const header = heading.locator("xpath=..");
    async function expectPinnedShell() {
      await expect.poll(async () => Math.abs((await header.boundingBox())!.y)).toBeLessThan(8);
      await expect.poll(async () => {
        const box = (await composer.boundingBox())!;
        return Math.abs(box.y + box.height - 760);
      }).toBeLessThanOrEqual(8);
      const documentScroll = await page.evaluate(() => ({
        top: document.scrollingElement!.scrollTop,
        height: document.scrollingElement!.scrollHeight,
      }));
      expect(documentScroll.top).toBe(0);
      expect(documentScroll.height).toBeLessThanOrEqual(761);
    }

    await expectPinnedShell();
    const before = await feed.evaluate((el) => el.scrollTop);
    await feed.evaluate((el) => { el.scrollTop = 2000; });
    await expect(page.getByRole("button", { name: "回到底部" })).toBeVisible();
    const after = await feed.evaluate((el) => el.scrollTop);
    expect(after).toBeGreaterThan(0);
    expect(after).toBeLessThan(before);
    await expectPinnedShell();

    await expect(heading).toBeInViewport();
    await expect(drawer).toBeVisible();
    await expect(drawer).toBeInViewport();
    const [titleBox, drawerBox] = await Promise.all([heading.boundingBox(), drawer.boundingBox()]);
    const titleCenterY = titleBox!.y + titleBox!.height / 2;
    const drawerCenterY = drawerBox!.y + drawerBox!.height / 2;
    expect(Math.abs(titleCenterY - drawerCenterY)).toBeLessThanOrEqual(3);
  });
});

test.describe("桌面内容列", () => {
  test.use({ viewport: { width: 1280, height: 820 } });

  test("输入区与对话列同宽并居中", async ({ page }) => {
    await login(page);
    await ensureProject(page);
    await newSession(page);
    const feed = page.getByTestId("chat-scroll");
    await expect(feed.getByText("开始新的对话", { exact: true })).toBeVisible();
    const input = page.getByLabel("输入消息");
    await input.fill("你好");
    await page.keyboard.press("Enter");
    await expect(feed.getByText("流式回复", { exact: true })).toBeVisible();
    await expect(input).toBeEditable();

    const [composer, chat, chatPane] = await Promise.all([
      page.getByTestId("composer-column").boundingBox(),
      feed.getByTestId("chat-column").boundingBox(),
      feed.boundingBox(),
    ]);
    expect(Math.round(composer!.width)).toBe(840);
    expect(Math.round(chat!.width)).toBe(840);
    const chatCenter = chat!.x + chat!.width / 2;
    expect(Math.abs(composer!.x + composer!.width / 2 - chatCenter)).toBeLessThanOrEqual(3);
    expect(Math.abs(chatPane!.x + chatPane!.width / 2 - chatCenter)).toBeLessThanOrEqual(3);
  });
});
