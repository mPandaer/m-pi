import { expect, test, type Page } from "@playwright/test";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

test.describe("移动端固定壳", () => {
  const viewport = { width: 390, height: 760 };
  test.use({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  async function expectPinnedShell(page: Page, { height, offsetTop }: { height: number; offsetTop: number }) {
    // 标题在单行会话头内垂直居中；用整行的上边缘测贴顶，不把内边距算进去。
    const header = page.getByRole("heading", { level: 1 }).locator("xpath=..");
    const composer = page.getByTestId("composer");
    await expect.poll(async () => Math.abs((await header.boundingBox())!.y - offsetTop)).toBeLessThan(8);
    await expect.poll(async () => {
      const box = (await composer.boundingBox())!;
      return Math.abs(box.y + box.height - (offsetTop + height));
    }).toBeLessThanOrEqual(8);
    const documentScroll = await page.evaluate(() => ({
      top: document.scrollingElement!.scrollTop,
      height: document.scrollingElement!.scrollHeight,
      clientHeight: document.scrollingElement!.clientHeight,
      layoutHeight: window.innerHeight,
    }));
    expect(documentScroll.top).toBe(0);
    expect(documentScroll.height).toBeLessThanOrEqual(viewport.height + 1);
    expect(documentScroll.height).toBe(documentScroll.clientHeight);
    expect(documentScroll.layoutHeight).toBe(viewport.height);
  }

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

    const visualBounds = { height: viewport.height, offsetTop: 0 };
    await expectPinnedShell(page, visualBounds);
    const back = page.getByRole("button", { name: "回到底部" });
    await expect(back).toBeHidden();
    const before = await feed.evaluate((el) => el.scrollTop);

    // 手指向下滑动，离开列表底部去读较早的消息。
    const box = (await feed.boundingBox())!;
    const x = Math.round(box.x + box.width / 2);
    const step = Math.min(15, Math.floor((box.height - 60) / 22));
    const startY = Math.round(box.y + box.height / 2 - 11 * step);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: startY }] });
    // 固定采样间隔，避免 CDP 往返延迟改变甩动速度。
    let timestamp = Date.now() / 1000;
    for (let i = 1; i <= 22; i++) {
      timestamp += 0.016;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        timestamp,
        touchPoints: [{ x, y: startY + i * step }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", timestamp: timestamp + 0.008, touchPoints: [] });
    await cdp.detach();

    await expect.poll(() => feed.evaluate((el) => el.scrollTop), {
      message: "触摸滑动使对话区向较早的消息移动",
    }).toBeLessThan(before - 100);
    await expect(back).toBeVisible();
    expect(await feed.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    await expectPinnedShell(page, visualBounds);

    const heading = page.getByRole("heading", { level: 1 });
    await expect(heading).toBeInViewport();
    await expect(drawer).toBeVisible();
    await expect(drawer).toBeInViewport();
    const [titleBox, drawerBox] = await Promise.all([heading.boundingBox(), drawer.boundingBox()]);
    const titleCenterY = titleBox!.y + titleBox!.height / 2;
    const drawerCenterY = drawerBox!.y + drawerBox!.height / 2;
    expect(Math.abs(titleCenterY - drawerCenterY)).toBeLessThanOrEqual(3);
  });

  test("可视视口独立缩小时，会话头与输入区跟随可视边界", async ({ page }) => {
    const initialBounds = { height: viewport.height, offsetTop: 0 };
    // 应用挂载前替换对象，让它监听替身的 resize，而不是布局视口的 resize。
    await page.addInitScript((bounds) => {
      const fake = Object.assign(new EventTarget(), bounds);
      Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fake });
    }, initialBounds);
    await login(page);
    await page.getByRole("button", { name: "打开项目列表" }).tap();
    await ensureProject(page);
    await newSession(page);
    await expect(page.getByTestId("chat-scroll").getByText("开始新的对话", { exact: true })).toBeVisible();
    await expectPinnedShell(page, initialBounds);

    const resizedBounds = { height: 500, offsetTop: 36 };
    await page.evaluate((bounds) => {
      const fake = Object.assign(window.visualViewport!, bounds);
      fake.dispatchEvent(new Event("resize"));
    }, resizedBounds);
    await expectPinnedShell(page, resizedBounds);

    await page.getByRole("button", { name: "打开项目列表" }).tap();
    const sidebar = page.getByTestId("sidebar");
    for (const control of [
      sidebar.getByRole("button", { name: "关闭项目列表" }),
      sidebar.getByRole("button", { name: /添加项目/ }),
      sidebar.getByRole("button", { name: "设置" }),
    ]) {
      await expect(control).toBeVisible();
      const box = (await control.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(resizedBounds.offsetTop);
      expect(box.y + box.height).toBeLessThanOrEqual(resizedBounds.offsetTop + resizedBounds.height);
    }
    const backdrop = (await page.getByTestId("sidebar-backdrop").boundingBox())!;
    expect(backdrop.y).toBe(resizedBounds.offsetTop);
    expect(backdrop.height).toBe(resizedBounds.height);
  });

  test("横屏软键盘缩小时，多行草稿可滚动且发送按钮不被裁切", async ({ page }) => {
    await page.setViewportSize({ width: 740, height: 390 });
    const initialBounds = { height: 390, offsetTop: 0 };
    await page.addInitScript((bounds) => {
      const fake = Object.assign(new EventTarget(), bounds);
      Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fake });
    }, initialBounds);
    await login(page);
    await page.getByRole("button", { name: "打开项目列表" }).tap();
    await ensureProject(page);
    await newSession(page);

    const input = page.getByRole("textbox", { name: "输入消息" });
    const draft = Array.from({ length: 20 }, (_, i) => `多行草稿 ${i + 1}`).join("\n");
    await input.fill(draft);
    const before = (await input.boundingBox())!.height;
    const shortBounds = { height: 180, offsetTop: 36 };
    await page.evaluate((bounds) => {
      const fake = Object.assign(window.visualViewport!, bounds);
      fake.dispatchEvent(new Event("resize"));
    }, shortBounds);

    const send = page.getByRole("button", { name: "发送" });
    await expect(send).toBeEnabled();
    const sendBox = (await send.boundingBox())!;
    const inputBox = (await input.boundingBox())!;
    const visibleBottom = shortBounds.offsetTop + shortBounds.height;
    expect(sendBox.y).toBeGreaterThanOrEqual(shortBounds.offsetTop);
    expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(visibleBottom);
    expect(inputBox.y).toBeGreaterThanOrEqual(shortBounds.offsetTop);
    expect(inputBox.y + inputBox.height).toBeLessThanOrEqual(visibleBottom);
    expect(inputBox.height).toBeLessThan(before);
    expect(await input.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
    await expect(input).toHaveValue(draft);
    await send.tap({ trial: true });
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
