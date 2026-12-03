import { expect, test, type Locator, type Page } from "@playwright/test";
import { fork } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import type { ServerMessage } from "../src/shared/ws.js";
import { realpathSync } from "node:fs";
import { ensureProject, login, newSession, prepareOnDesktop, reloadInMobile, PROJECT_NAME, PROJECT_PATH } from "./helpers/workspace.js";

/** 一张 4x4 不透明红 PNG：四张附件足够把预览行撑到限高。 */
const PNG_BASE64 = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAYAAACp8Z5+AAAAEklEQVR4nGO4Y2PzHxkzkC4AAO2YJTEp0GzbAAAAAElFTkSuQmCC";

function pngFiles(count: number): Array<{ name: string; mimeType: string; buffer: Buffer }> {
  return Array.from({ length: count }, (_, index) => ({
    name: `pixel-${index}.png`,
    mimeType: "image/png",
    buffer: Buffer.from(PNG_BASE64, "base64"),
  }));
}

/** 手机视口下的项目预置：共享数据库里可能已有该项目，用接口补齐后刷新壳。 */
async function ensureProjectOnMobile(page: Page): Promise<void> {
  const projectRealPath = realpathSync(PROJECT_PATH);
  const response = await page.request.get("/api/projects");
  expect(response.ok()).toBe(true);
  const { projects } = (await response.json()) as { projects: Array<{ path: string }> };
  if (projects.some((project) => project.path === projectRealPath)) return;

  await page.evaluate(async (path) => {
    // 页面内 fetch 自带同源 Origin，写接口的来源校验才能通过。
    const created = await fetch("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, trustProject: false }),
    });
    if (!created.ok) throw new Error(`添加项目失败：HTTP ${created.status}`);
  }, PROJECT_PATH);
  await page.reload();
  await expect(page.getByTestId("mobile-shell")).toBeVisible();
}

/** 元素完整落在 sheet 的可视框内：没被 sheet 的滚动裁掉。 */
async function expectInsideSheet(sheet: Locator, target: Locator): Promise<void> {
  const sheetBox = (await sheet.boundingBox())!;
  const box = (await target.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(sheetBox.y - 1);
  expect(box.y + box.height).toBeLessThanOrEqual(sheetBox.y + sheetBox.height + 1);
}

function drawer(page: Page) {
  return page.getByTestId("mobile-drawer");
}

async function openDrawer(page: Page) {
  await page.getByRole("button", { name: "打开项目列表" }).tap();
  await expect(drawer(page)).toHaveAttribute("aria-hidden", "false");
  return drawer(page);
}

async function selectedSessionId(page: Page): Promise<string | null> {
  return page.evaluate(() => localStorage.getItem("m-pi.selectedSessionId"));
}

/** 浮动「＋」→ 项目列表 → 在该项目新建会话；返回新建后的会话 id。 */
async function newSessionFromPicker(page: Page): Promise<string> {
  const previous = await selectedSessionId(page);
  const panel = await openDrawer(page);
  await panel.getByRole("button", { name: "新建会话" }).tap();
  const picker = page.getByRole("dialog", { name: "在哪个项目里新建？" });
  await expect(picker).toBeVisible();
  const [created] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/sessions"
      && response.request().method() === "POST"),
    picker.getByRole("button", { name: new RegExp(`^${PROJECT_NAME}`) }).tap(),
  ]);
  expect(created.ok()).toBe(true);
  // 新会话必须落在项目列表里选中的那个项目上，而不只是换了选中 id。
  const { session } = await created.json() as { session: { id: string; projectPath: string } };
  expect(session.projectPath).toBe(realpathSync(PROJECT_PATH));

  await expect.poll(async () => {
    const id = await selectedSessionId(page);
    return id !== null && id !== previous;
  }).toBe(true);
  await expect(drawer(page)).toHaveAttribute("aria-hidden", "true");
  const id = await selectedSessionId(page);
  if (id === null) throw new Error("新建会话后没有选中会话");
  return id;
}

test.describe("移动端固定壳", () => {
  const viewport = { width: 390, height: 760 };
  test.use({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("手机壳贴满可视视口、标题贴顶，页面本身不滚动", async ({ page }) => {
    await login(page);
    await ensureProjectOnMobile(page);
    await newSessionFromPicker(page);

    const shell = page.getByTestId("mobile-shell");
    const shellBox = (await shell.boundingBox())!;
    expect(Math.round(shellBox.x)).toBe(0);
    expect(Math.round(shellBox.y)).toBe(0);
    expect(Math.round(shellBox.width)).toBe(viewport.width);
    expect(Math.round(shellBox.height)).toBe(viewport.height);

    // 标题在单行会话头内垂直居中；用整行的上边缘测贴顶，不把内边距算进去。
    const header = page.getByRole("heading", { level: 1 }).locator("xpath=..");
    await expect.poll(async () => Math.abs((await header.boundingBox())!.y)).toBeLessThan(8);
    await expect(page.getByRole("button", { name: "打开项目列表" })).toBeInViewport();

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

    // ☰ 开抽屉、点遮罩关闭，关闭后焦点回到 ☰。
    const panel = await openDrawer(page);
    const drawerBox = (await panel.boundingBox())!;
    expect(Math.round(drawerBox.width)).toBe(Math.min(320, Math.round(viewport.width * 0.84)));
    expect(Math.round(drawerBox.y)).toBe(0);
    expect(Math.round(drawerBox.height)).toBe(viewport.height);

    // 项目行折叠按钮与会话行 ⋯ 的可点区域都不低于 44px（视觉尺寸不变）。
    for (const control of [
      panel.getByRole("button", { name: new RegExp(`^${PROJECT_NAME}`) }).first(),
      panel.getByRole("button", { name: /^会话操作：/ }).first(),
    ]) {
      const box = (await control.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.width).toBeGreaterThanOrEqual(44);
    }
    await page.touchscreen.tap(viewport.width - 12, viewport.height / 2);
    await expect(drawer(page)).toHaveAttribute("aria-hidden", "true");
    await expect(page.getByRole("button", { name: "打开项目列表" })).toBeFocused();
  });

  test("对话区贴顶、发消息后滚到底，页面本身不滚动", async ({ page }) => {
    // 先在桌面宽度发出多轮消息，再切手机视口重载。
    await prepareOnDesktop(page);
    await newSession(page);
    for (let turn = 0; turn < 6; turn += 1) {
      await page.getByLabel("输入消息").fill("执行过程样例");
      await page.getByTestId("composer").getByRole("button", { name: "发送" }).click();
      await expect(page.getByTestId("chat-scroll").getByText("修复完成。"))
        .toHaveCount(turn + 1, { timeout: 15_000 });
    }
    await reloadInMobile(page, viewport);

    const feed = page.getByTestId("mobile-chat-feed");
    await expect(feed).toBeVisible();
    await expect(feed.getByText("修复完成。")).toHaveCount(6);
    // 手机端复制按钮不需要 hover，直接可见。
    await expect(feed.getByTestId("user-copy").last()).toHaveCSS("opacity", "1");

    // 对话区紧接会话头：没有留下未实现的输入区空隙，也没有页面级滚动。
    const header = page.getByRole("heading", { level: 1 }).locator("xpath=..");
    const [headerBox, feedBox] = await Promise.all([header.boundingBox(), feed.boundingBox()]);
    expect(Math.abs(feedBox!.y - (headerBox!.y + headerBox!.height))).toBeLessThanOrEqual(1);
    await expect.poll(async () => Math.abs((await header.boundingBox())!.y)).toBeLessThan(8);

    const distance = () => feed.evaluate((element) =>
      element.scrollHeight - element.scrollTop - element.clientHeight);
    // 重载后自动贴在最新消息；上滚出现胶囊，点一下回到底部。
    await expect.poll(distance).toBeLessThanOrEqual(2);
    await expect(feed.getByText("修复完成。").last()).toBeVisible();
    await feed.evaluate((element) => { element.scrollTop = 0; });
    const back = page.getByRole("button", { name: "回到底部" });
    await expect(back).toBeVisible();
    await back.tap();
    await expect.poll(distance).toBeLessThanOrEqual(2);

    const documentScroll = await page.evaluate(() => ({
      top: document.scrollingElement!.scrollTop,
      height: document.scrollingElement!.scrollHeight,
      clientHeight: document.scrollingElement!.clientHeight,
    }));
    expect(documentScroll.top).toBe(0);
    expect(documentScroll.height).toBeLessThanOrEqual(viewport.height + 1);
    expect(documentScroll.height).toBe(documentScroll.clientHeight);
  });

  test("长会话用虚拟列表，重载后仍贴在最新消息", async ({ page }) => {
    await prepareOnDesktop(page);
    await newSession(page);
    await page.getByLabel("输入消息").fill("长对话滚动样例");
    await page.getByTestId("composer").getByRole("button", { name: "发送" }).click();
    await expect(page.getByTestId("chat-scroll").getByText("历史消息 205"))
      .toBeVisible({ timeout: 15_000 });
    await reloadInMobile(page, viewport);

    const feed = page.getByTestId("mobile-chat-feed");
    await expect(feed.getByTestId("virtual-entries")).toBeAttached();
    await expect(feed.getByText("历史消息 205", { exact: true })).toBeVisible();
    const distance = await feed.evaluate((element) =>
      element.scrollHeight - element.scrollTop - element.clientHeight);
    expect(distance).toBeLessThanOrEqual(2);
    await expect(feed.getByRole("button", { name: /执行完成/ })).toBeVisible();
  });

  test("可视视口独立缩小时，会话头、抽屉与遮罩跟随可视边界", async ({ page }) => {
    const initialBounds = { height: viewport.height, offsetTop: 0 };
    // 应用挂载前替换对象，让它监听替身的 resize，而不是布局视口的 resize。
    await page.addInitScript((bounds) => {
      const fake = Object.assign(new EventTarget(), bounds);
      Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fake });
    }, initialBounds);
    await login(page);
    await ensureProjectOnMobile(page);
    const panel = await openDrawer(page);

    const resizedBounds = { height: 500, offsetTop: 36 };
    await page.evaluate((bounds) => {
      const fake = Object.assign(window.visualViewport!, bounds);
      fake.dispatchEvent(new Event("resize"));
    }, resizedBounds);

    const shellBox = (await page.getByTestId("mobile-shell").boundingBox())!;
    expect(Math.round(shellBox.y)).toBe(resizedBounds.offsetTop);
    expect(Math.round(shellBox.height)).toBe(resizedBounds.height);
    const headerBox = (await page.getByRole("heading", { level: 1 }).locator("xpath=..").boundingBox())!;
    expect(Math.abs(headerBox.y - resizedBounds.offsetTop)).toBeLessThan(8);

    for (const control of [
      panel.getByRole("button", { name: "关闭项目列表" }),
      panel.getByRole("button", { name: "新建会话" }),
    ]) {
      await expect(control).toBeVisible();
      const box = (await control.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(resizedBounds.offsetTop);
      expect(box.y + box.height).toBeLessThanOrEqual(resizedBounds.offsetTop + resizedBounds.height);
    }
    const drawerBox = (await panel.boundingBox())!;
    expect(Math.round(drawerBox.y)).toBe(resizedBounds.offsetTop);
    expect(Math.round(drawerBox.height)).toBe(resizedBounds.height);
    const backdrop = (await page.getByTestId("mobile-drawer-backdrop").boundingBox())!;
    expect(Math.round(backdrop.y)).toBe(resizedBounds.offsetTop);
    expect(Math.round(backdrop.height)).toBe(resizedBounds.height);
  });

  test("可视视口自报顶部偏移但没被键盘盖住时，会话头仍贴页面顶部", async ({ page }) => {
    // 有的手机浏览器在页面没滚动时也报非零 offsetTop（相当于把地址栏算了两遍）。
    // 这时壳不能跟着下移：顶上会露出一段不属于 App 的页面底色。
    await page.addInitScript((bounds) => {
      const fake = Object.assign(new EventTarget(), bounds);
      Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fake });
    }, { height: viewport.height - 40, offsetTop: 40 });
    await prepareOnDesktop(page);
    await newSession(page);
    await reloadInMobile(page, viewport);

    const shell = page.getByTestId("mobile-shell");
    const header = page.getByRole("heading", { level: 1 }).locator("xpath=..");
    const [shellBox, headerBox] = await Promise.all([shell.boundingBox(), header.boundingBox()]);
    expect(Math.round(shellBox!.y)).toBe(0);
    expect(Math.round(headerBox!.y)).toBe(0);
    // 壳仍然铺到页面底部：底边按可视视口补回，不会被 40px 的偏移偷走。
    expect(Math.round(shellBox!.height)).toBe(viewport.height);
    const composer = page.getByTestId("composer");
    await expect.poll(async () => {
      const box = await composer.boundingBox();
      return Math.round(box!.y + box!.height);
    }).toBe(viewport.height);
  });

  test("竖屏缩到 390×420 滚到底，最后一行的 ⋯ 不被浮动新建盖住", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 420 });
    await login(page);
    await ensureProjectOnMobile(page);
    // 会话多到抽屉列表必须滚动：滚到底才会出现贴着浮动「＋」的那一行。
    for (let i = 0; i < 8; i += 1) await newSessionFromPicker(page);
    const panel = await openDrawer(page);

    const list = panel.getByTestId("drawer-list");
    await expect.poll(() => list.evaluate((element) => element.scrollHeight > element.clientHeight))
      .toBe(true);
    await list.evaluate((element) => {
      element.scrollTop = element.scrollHeight;
    });

    const lastActions = panel.locator("li").last().getByRole("button", { name: /^会话操作：/ });
    await expect(lastActions).toBeVisible();
    const actionBox = (await lastActions.boundingBox())!;
    const fabBox = (await panel.getByRole("button", { name: "新建会话" }).boundingBox())!;
    const overlaps = actionBox.x < fabBox.x + fabBox.width
      && fabBox.x < actionBox.x + actionBox.width
      && actionBox.y < fabBox.y + fabBox.height
      && fabBox.y < actionBox.y + actionBox.height;
    expect(overlaps).toBe(false);

    // 滚到底后直接可点：不必再为让开「＋」多滚一次。
    await lastActions.tap();
    await expect(page.getByRole("dialog")).toBeVisible();
  });

  test("横屏缩小时浮动新建与项目列表仍在可视区内，选中项目后自动收起抽屉", async ({ page }) => {
    await page.setViewportSize({ width: 740, height: 390 });
    const initialBounds = { height: 390, offsetTop: 0 };
    await page.addInitScript((bounds) => {
      const fake = Object.assign(new EventTarget(), bounds);
      Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fake });
    }, initialBounds);
    await login(page);
    await ensureProjectOnMobile(page);
    const panel = await openDrawer(page);

    // 软键盘弹出：可视视口只剩 180 高，并从 36 开始。
    const shortBounds = { height: 180, offsetTop: 36 };
    await page.evaluate((bounds) => {
      const fake = Object.assign(window.visualViewport!, bounds);
      fake.dispatchEvent(new Event("resize"));
    }, shortBounds);
    const visibleBottom = shortBounds.offsetTop + shortBounds.height;

    const fab = panel.getByRole("button", { name: "新建会话" });
    await expect(fab).toBeVisible();
    const fabBox = (await fab.boundingBox())!;
    expect(fabBox.y).toBeGreaterThanOrEqual(shortBounds.offsetTop);
    expect(fabBox.y + fabBox.height).toBeLessThanOrEqual(visibleBottom);

    const previous = await selectedSessionId(page);
    await fab.tap();
    const picker = page.getByRole("dialog", { name: "在哪个项目里新建？" });
    await expect(picker).toBeVisible();
    const pickerBox = (await picker.boundingBox())!;
    expect(pickerBox.y).toBeGreaterThanOrEqual(shortBounds.offsetTop);
    expect(pickerBox.y + pickerBox.height).toBeLessThanOrEqual(visibleBottom + 1);

    await picker.getByRole("button", { name: new RegExp(`^${PROJECT_NAME}`) }).tap();
    await expect.poll(async () => {
      const id = await selectedSessionId(page);
      return id !== null && id !== previous;
    }).toBe(true);
    await expect(drawer(page)).toHaveAttribute("aria-hidden", "true");
  });

  test("输入区贴住可视底部，软键盘缩小时仍贴底", async ({ page }) => {
    await prepareOnDesktop(page);
    await newSession(page);
    // 重载前挂上替身，让应用只监听可视视口的收缩。
    await page.addInitScript((bounds) => {
      const fake = Object.assign(new EventTarget(), bounds);
      Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fake });
    }, { height: viewport.height, offsetTop: 0 });
    await reloadInMobile(page, viewport);

    const composer = page.getByTestId("composer");
    const input = page.getByLabel("输入消息");
    await expect(composer).toBeVisible();
    await input.fill("你好");

    const shrunk = { height: 500, offsetTop: 36 };
    await page.evaluate((bounds) => {
      const fake = Object.assign(window.visualViewport!, bounds);
      fake.dispatchEvent(new Event("resize"));
    }, shrunk);
    const visibleBottom = shrunk.offsetTop + shrunk.height;

    await expect.poll(async () => {
      const box = await composer.boundingBox();
      return Math.round(box!.y + box!.height);
    }).toBe(visibleBottom);

    const [composerBox, feedBox, sendBox] = await Promise.all([
      composer.boundingBox(),
      page.getByTestId("mobile-chat-feed").boundingBox(),
      composer.getByRole("button", { name: "发送" }).boundingBox(),
    ]);
    expect(Math.round(composerBox!.y)).toBeGreaterThanOrEqual(shrunk.offsetTop);
    // 对话流与输入区之间没有空隙，输入区也没有被溢出裁掉。
    expect(Math.abs(feedBox!.y + feedBox!.height - composerBox!.y)).toBeLessThanOrEqual(1);
    expect(sendBox!.height).toBeGreaterThanOrEqual(40);
    expect(sendBox!.y + sendBox!.height).toBeLessThanOrEqual(visibleBottom);
    expect(await page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);
  });

  test("横屏软键盘缩小时多行草稿可滚动，发送键不被裁切", async ({ page }) => {
    await prepareOnDesktop(page);
    await newSession(page);
    await page.addInitScript((bounds) => {
      const fake = Object.assign(new EventTarget(), bounds);
      Object.defineProperty(window, "visualViewport", { configurable: true, get: () => fake });
    }, { height: 390, offsetTop: 0 });
    await reloadInMobile(page, { width: 740, height: 390 });

    const input = page.getByLabel("输入消息");
    await input.fill(Array.from({ length: 12 }, (_, index) => `第 ${index + 1} 行`).join("\n"));

    // 软键盘弹出：可视视口只剩 300 高，并从 30 开始。
    const shrunk = { height: 300, offsetTop: 30 };
    await page.evaluate((bounds) => {
      const fake = Object.assign(window.visualViewport!, bounds);
      fake.dispatchEvent(new Event("resize"));
    }, shrunk);
    const visibleBottom = shrunk.offsetTop + shrunk.height;

    const composer = page.getByTestId("composer");
    await expect.poll(async () => {
      const box = await composer.boundingBox();
      return Math.round(box!.y + box!.height);
    }).toBe(visibleBottom);

    const send = composer.getByRole("button", { name: "发送" });
    const [composerBox, sendBox, metrics] = await Promise.all([
      composer.boundingBox(),
      send.boundingBox(),
      input.evaluate((element) => ({ scrollHeight: element.scrollHeight, clientHeight: element.clientHeight })),
    ]);
    expect(Math.round(composerBox!.y)).toBeGreaterThanOrEqual(shrunk.offsetTop);
    expect(sendBox!.height).toBeGreaterThanOrEqual(40);
    expect(sendBox!.y + sendBox!.height).toBeLessThanOrEqual(visibleBottom);
    // 草稿超出可视高度后输入框内部滚动，而不是把发送键顶出屏幕。
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);
    await input.evaluate((element) => { element.scrollTop = element.scrollHeight; });
    expect(await input.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  });

  test("横屏 740×300 下附件、子代理行与提示共存，发送键完整可见", async ({ page }) => {
    await page.setViewportSize({ width: 740, height: 300 });
    // Chromium 桌面模拟的 env 值为 0，注入横屏刘海/底部手势区的实际尺寸复核布局。
    await page.addInitScript(() => {
      const applyInsets = () => {
        const style = document.createElement("style");
        style.textContent = `.mpi-mobile-safe-area {
          --mpi-safe-top: 18px !important; --mpi-safe-bottom: 12px !important;
          --mpi-safe-left: 34px !important; --mpi-safe-right: 24px !important;
        }`;
        document.head.append(style);
      };
      document.addEventListener("DOMContentLoaded", applyInsets, { once: true });
    });
    await page.routeWebSocket("**/ws", (client) => {
      const server = client.connectToServer();
      server.onMessage((message) => {
        if (typeof message !== "string") return client.send(message);
        const frame = JSON.parse(message) as ServerMessage;
        if (frame.type === "snapshot") {
          frame.state.subagents = [{ id: "a1", agent: "explorer" }];
          client.send(JSON.stringify(frame));
        } else client.send(message);
      });
    });
    await login(page);
    await ensureProjectOnMobile(page);
    const id = await newSessionFromPicker(page);
    try {
      const composer = page.getByTestId("composer");
      const input = page.getByLabel("输入消息");
      await input.fill(Array.from({ length: 10 }, (_, index) => `第 ${index + 1} 行`).join("\n"));
      await expect(page.getByRole("button", { name: "添加图片" })).toBeEnabled();
      // 第五张附件立即触发提示，布局与共享库都不依赖任何延迟回执。
      await page.setInputFiles('input[type="file"]', pngFiles(5));
      await expect(composer.getByTestId("composer-attachments").locator("img")).toHaveCount(4);
      await expect(composer.getByTestId("composer-notice")).toContainText("一条消息最多 4 张图片");
      await expect(composer.getByTestId("subagent-hint")).toBeInViewport({ ratio: 1 });

      const send = composer.getByRole("button", { name: "发送" });
      await expect(send).toBeInViewport({ ratio: 1 });
      await expect(send).toBeEnabled();
      const header = await page.getByRole("heading", { level: 1 }).locator("..").boundingBox();
      const sendBox = (await send.boundingBox())!;
      expect(header!.y).toBe(18);
      expect(header!.x).toBe(34);
      expect(header!.x + header!.width).toBe(740 - 24);
      expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(300 - 12);
      for (const button of [send, composer.getByRole("button", { name: "移除图片" }).first()]) {
        const box = (await button.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.width).toBeGreaterThanOrEqual(44);
      }
      expect(await input.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
      const panel = await openDrawer(page);
      const close = (await panel.getByRole("button", { name: "关闭项目列表" }).boundingBox())!;
      expect(close.y).toBe(18);
      // aria-hidden flips before the 200 ms slide-in animation completes.
      await expect.poll(async () => Math.round((await panel.boundingBox())!.x)).toBe(34);
      expect(await page.evaluate(() => document.scrollingElement!.scrollTop)).toBe(0);
    } finally {
      const status = await page.evaluate(async (sessionId) => (await fetch(`/api/sessions/${sessionId}`, { method: "DELETE" })).status, id);
      expect([204, 404]).toContain(status);
    }
  });

  test("空库从抽屉浏览目录、添加项目、新建会话并发送消息", async ({ page }) => {
    const server = fork(fileURLToPath(new URL("./server.ts", import.meta.url)), ["--isolated"], {
      execArgv: ["--import", "tsx"], stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const exited = once(server, "exit");
    try {
      const { origin, projectPath } = await Promise.race([
        once(server, "message").then(([message]) => message as { origin: string; projectPath: string }),
        exited.then(([code]) => { throw new Error(`Isolated e2e server exited (${code})`); }),
      ]);
      await page.goto(origin);
      const password = page.getByLabel("口令");
      await expect(password).toBeVisible();
      await expect(password).not.toBeFocused();
      await password.fill("correct horse battery");
      await page.getByRole("button", { name: "登录" }).tap();
      const panel = await openDrawer(page);
      await expect(panel.getByText("还没有项目")).toBeVisible();
      await panel.getByRole("button", { name: "添加项目" }).tap();
      const sheet = page.getByRole("dialog", { name: "添加项目" });
      const path = sheet.getByLabel("项目路径");
      await path.fill(projectPath.slice(0, projectPath.lastIndexOf("/")));
      await sheet.getByRole("button", { name: PROJECT_NAME, exact: true }).tap();
      await expect(path).toHaveValue(projectPath);
      await sheet.getByRole("button", { name: "添加项目" }).tap();
      await expect(sheet).toHaveCount(0);
      await panel.getByRole("button", { name: "新建会话" }).tap();
      await page.getByRole("dialog", { name: "在哪个项目里新建？" }).getByRole("button", { name: new RegExp(`^${PROJECT_NAME}`) }).tap();
      await expect(panel).toHaveAttribute("aria-hidden", "true");
      const input = page.getByLabel("输入消息");
      await input.fill("你好");
      await input.press("Enter");
      await expect(input).toHaveValue("你好\n");
      await expect(page.getByTestId("mobile-chat-feed").getByText("开始新的对话")).toBeVisible();
      await input.fill("你好");
      await page.getByRole("button", { name: "发送" }).tap();
      await expect(page.getByTestId("mobile-chat-feed").getByText("流式回复")).toBeVisible();
    } finally {
      server.kill();
      await exited;
    }
  });

  test("模型选择器在 740×260 下标题、chips、搜索框、模型列表与 footer 都能滚到", async ({ page }) => {
    // 空会话在首次 prompt 前只存在内存里，重载后列表里没有它；先发一轮让它落库。
    await prepareOnDesktop(page);
    await newSession(page);
    await page.getByLabel("输入消息").fill("执行过程样例");
    await page.getByTestId("composer").getByRole("button", { name: "发送" }).click();
    await expect(page.getByTestId("chat-scroll").getByText("修复完成。"))
      .toBeVisible({ timeout: 15_000 });
    await reloadInMobile(page, { width: 740, height: 260 });

    const chip = page.getByTestId("composer-model");
    await expect(chip).toBeVisible();
    await chip.tap();
    const sheet = page.getByTestId("model-sheet");
    await expect(sheet).toBeVisible();
    const options = sheet.getByRole("option");
    await expect(options).toHaveCount(3);

    // 矮视口下 sheet 顶在 85% 限高里，自身可滚动，内容不被裁成不可达。
    const sheetBox = (await sheet.boundingBox())!;
    expect(sheetBox.y).toBeGreaterThanOrEqual(0);
    expect(sheetBox.y + sheetBox.height).toBeLessThanOrEqual(260);
    const metrics = await sheet.evaluate((element) => ({
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    }));
    expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight);

    // 顶部固定区：标题、思考强度 chips、搜索框。
    await sheet.evaluate((element) => { element.scrollTop = 0; });
    await expectInsideSheet(sheet, sheet.getByRole("heading", { name: "模型与思考强度" }));
    await expectInsideSheet(sheet, sheet.getByRole("group", { name: "思考强度" }));
    await expectInsideSheet(sheet, sheet.getByLabel("搜索模型"));

    // 模型列表：列表顶端对齐 sheet 顶端时，同一屏至少完整露出两行模型。
    const list = sheet.getByRole("listbox", { name: "模型" });
    await list.evaluate((element) => { element.scrollIntoView({ block: "start" }); });
    const visibleOptions = async (): Promise<number> => {
      const box = (await sheet.boundingBox())!;
      let count = 0;
      for (const option of await options.all()) {
        const optionBox = await option.boundingBox();
        if (optionBox === null) continue;
        if (optionBox.y >= box.y - 1 && optionBox.y + optionBox.height <= box.y + box.height + 1) {
          count += 1;
        }
      }
      return count;
    };
    expect(await visibleOptions()).toBeGreaterThanOrEqual(2);

    // footer：滚到底后「设为默认」与「跟随 pi」都完整可见、可点。
    const save = sheet.getByRole("button", { name: "设为默认" });
    await save.scrollIntoViewIfNeeded();
    await expectInsideSheet(sheet, sheet.getByText(/^新会话默认：/));
    await expectInsideSheet(sheet, save);
    await expectInsideSheet(sheet, sheet.getByRole("button", { name: "跟随 pi" }));
    expect((await save.boundingBox())!.height).toBeGreaterThanOrEqual(40);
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
    const userCopy = feed.getByTestId("user-copy");
    const replyCopy = feed.getByRole("button", { name: "复制回复" }).locator("../..");
    await expect(userCopy).toHaveCSS("opacity", "0");
    await expect(replyCopy).toHaveCSS("opacity", "0");
    await userCopy.locator("..").hover();
    await expect(userCopy).toHaveCSS("opacity", "1");
    await replyCopy.getByRole("button", { name: "复制回复" }).focus();
    await expect(replyCopy).toHaveCSS("opacity", "1");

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
