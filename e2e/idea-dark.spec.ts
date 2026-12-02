import { realpathSync } from "node:fs";
import type { SessionSummary } from "../src/shared/types.js";
import { expect, test } from "@playwright/test";
import { ensureProject, login, newSession, PROJECT_NAME, PROJECT_PATH } from "./helpers/workspace.js";

test.use({ launchOptions: { ignoreDefaultArgs: ["--hide-scrollbars"] } });

test("窄屏内容块各自横滚且支持键盘操作", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await login(page);
  await page.getByRole("button", { name: "打开项目列表" }).click();
  await ensureProject(page);
  await newSession(page);
  await page.getByLabel("输入消息").fill("滚动样式样例");
  await page.keyboard.press("Enter");
  const feed = page.getByTestId("chat-scroll");
  const longCode = feed.locator("pre").filter({ hasText: "long code" });
  const shortCode = feed.locator("pre").filter({ hasText: "short code" });
  await expect(longCode).toHaveClass(/\bmpi-scroll-x\b/);
  await expect(longCode).toHaveAttribute("tabindex", "0");
  await expect(page.getByRole("region", { name: "表格" })).toBeVisible();
  // 工具进入默认收起的执行过程：先展开过程，再展开具体工具。
  await feed.getByRole("button", { name: /执行过程/ }).click();
  await feed.locator("summary").filter({ hasText: "输出样例" }).click();
  await feed.locator("summary").filter({ hasText: "wide.ts" }).click();
  for (const block of [longCode, ...["表格", "命令输出", "代码差异"].map(name => feed.getByRole("region", { name, exact: true }))]) {
    expect(await block.evaluate(el => el.scrollWidth)).toBeGreaterThan(await block.evaluate(el => el.clientWidth));
  }
  expect(await shortCode.evaluate(el => el.scrollWidth === el.clientWidth)).toBe(true);
  await longCode.focus();
  const before = await feed.evaluate(el => el.scrollTop);
  await longCode.press("ArrowRight");
  await expect.poll(() => longCode.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);
  expect(await feed.evaluate(el => el.scrollTop)).toBe(before);
  expect(await feed.evaluate(el => el.scrollWidth === el.clientWidth)).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  if (browserName === "chromium") {
    await longCode.evaluate(el => { el.scrollLeft = 0; });
    await longCode.scrollIntoViewIfNeeded();
    const { x, y, gutter } = await longCode.evaluate(el => {
      const box = el.getBoundingClientRect();
      const gutter = el.offsetHeight - el.clientHeight;
      return { x: box.left + 24, y: box.bottom - gutter / 2, gutter };
    });
    expect(gutter).toBeGreaterThan(0);
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + 60, y, { steps: 8 });
    await page.mouse.up();
    await expect.poll(() => longCode.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);

    await page.emulateMedia({ forcedColors: "active" });
    for (const region of [feed, longCode]) {
      await expect(region).toHaveCSS("scrollbar-color", "auto");
      await expect(region).toHaveCSS("scrollbar-width", "auto");
    }
    await longCode.press("ArrowRight");
    await expect(longCode).toHaveCSS("outline-style", "solid");
  }
});

test("桌面两栏独立按需显示滑块，长对话可回到底部", async ({ page, browserName }) => {
  const projectName = "很长的项目名称".repeat(12);
  await page.setViewportSize({ width: 1280, height: 760 });
  await login(page);
  await ensureProject(page);
  const projectPath = realpathSync(PROJECT_PATH);
  await page.route("**/api/projects", async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    for (const project of body.projects) if (project.name === PROJECT_NAME) project.name = projectName;
    await route.fulfill({ response, json: body });
  });
  await page.route("**/api/sessions", async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    const samples = Array.from({ length: 35 }, (_, i): SessionSummary => ({
      id: `sample-${i}`, projectPath, sessionFile: null, title: `示例会话 ${i}`,
      createdAt: "2026-01-01T00:00:00.000Z", lastActivityAt: "2026-01-01T00:00:00.000Z",
      running: false, lastCompletedAt: null, lastReadAt: null, lastError: null, titleSyncPending: false,
    }));
    body.sessions.push(...samples);
    await route.fulfill({ response, json: body });
  });
  await page.reload();
  await newSession(page, projectName);
  await page.getByLabel("输入消息").fill("长对话滚动样例");
  await page.keyboard.press("Enter");
  const feed = page.getByTestId("chat-scroll");
  const nav = page.getByTestId("sidebar-scroll");
  await expect(page.getByTestId("virtual-entries")).toBeAttached();
  await expect(nav).toBeAttached();
  await expect.poll(() => nav.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await expect.poll(() => feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(24);
  const before = await feed.evaluate(el => el.scrollTop);
  const width = await nav.evaluate(el => el.clientWidth);
  await nav.evaluate(el => { el.scrollTop = 120; });
  await expect(nav).toHaveAttribute("data-scroll-active", "");
  expect(await feed.evaluate(el => el.scrollTop)).toBe(before);
  const navTop = await nav.evaluate(el => el.scrollTop);
  await feed.evaluate(el => { el.scrollTop -= 200; });
  await expect(feed).toHaveAttribute("data-scroll-active", "");
  expect(await nav.evaluate(el => el.scrollTop)).toBe(navTop);
  await page.getByRole("button", { name: "回到底部" }).click();
  await expect.poll(() => feed.evaluate(el => el.scrollHeight - el.scrollTop - el.clientHeight)).toBeLessThan(24);
  await page.getByLabel("输入消息").focus();
  await page.mouse.move(1270, 10);
  await expect(nav).not.toHaveAttribute("data-scroll-active");
  await expect(feed).not.toHaveAttribute("data-scroll-active");
  const thumb = () => nav.evaluate((el, browser) => browser === "firefox"
    ? getComputedStyle(el).scrollbarColor.split(" transparent")[0]
    : getComputedStyle(el, "::-webkit-scrollbar-thumb").backgroundColor, browserName);
  await expect.poll(thumb).toMatch(/^rgba\(0, 0, 0, 0\)/);
  await nav.hover();
  await expect.poll(thumb).not.toMatch(/^rgba\(0, 0, 0, 0\)/);
  expect(await nav.evaluate(el => el.clientWidth)).toBe(width);
  await page.mouse.move(1270, 10);
  await nav.press("Tab");
  await expect.poll(thumb).not.toMatch(/^rgba\(0, 0, 0, 0\)/);
  await nav.evaluate(el => { el.scrollTop = 0; });
  const toggle = nav.getByRole("button", { name: projectName, exact: true });
  const icon = toggle.locator("svg.mpi-disclosure");
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(icon).toHaveCSS("transform", "none");
  await toggle.press("Enter");
  await expect(icon).toHaveCSS("transform", "matrix(0, 1, -1, 0, 0, 0)");
  const resize = page.getByRole("separator", { name: "调整侧栏宽度" });
  for (let i = 0; i < 4; i++) await resize.press("ArrowLeft");
  const plus = nav.getByRole("button", { name: `在 ${projectName} 中新建会话` });
  const sidebar = page.getByTestId("sidebar");
  await expect(sidebar).toHaveCSS("width", "200px");
  const [addBox, sidebarBox] = await Promise.all([plus.boundingBox(), sidebar.boundingBox()]);
  expect(addBox!.x + addBox!.width).toBeLessThanOrEqual(sidebarBox!.x + sidebarBox!.width);
  await expect(nav.locator('[aria-current="true"]')).toHaveCSS("background-color", "rgb(46, 67, 110)");
});


test("窄屏侧栏关闭后焦点回到入口，隐藏内容退出 Tab 顺序", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 760 });
  await login(page);
  const opener = page.getByRole("button", { name: "打开项目列表" });
  await opener.press("Enter");
  await page.getByRole("button", { name: "关闭项目列表" }).press("Enter");
  await expect(opener).toBeFocused();
  await expect(page.getByTestId("sidebar")).toHaveAttribute("inert", "");
});

test("短消息正文不被复制按钮覆盖，键盘聚焦可见", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const input = page.getByLabel("输入消息");
  await input.fill("你好");
  await input.press("Enter");
  const message = page.getByTestId("chat-scroll").getByText("你好", { exact: true });
  await expect(message).toBeVisible();
  const copy = page.getByRole("button", { name: "复制消息" }).first();
  const copySlot = page.getByTestId("user-copy").first();
  // 以气泡本体（article）为基准：按钮整体在气泡左侧，不侵入气泡内边距，也不覆盖正文。
  const bubble = message.locator("xpath=ancestor::article");
  const [bubbleBox, copyBox] = await Promise.all([bubble.boundingBox(), copySlot.boundingBox()]);
  expect(copyBox!.x + copyBox!.width).toBeLessThanOrEqual(bubbleBox!.x);
  await copy.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(copy).toBeFocused();
  await expect(copySlot).toHaveCSS("opacity", "1");
});

test("窄屏复制失败标签完整落在视口内且不撑宽气泡", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    });
    Document.prototype.execCommand = () => false;
  });
  await login(page);
  await page.getByRole("button", { name: "打开项目列表" }).click();
  await ensureProject(page);
  await newSession(page);
  const text = "这是一条会占满气泡宽度的用户消息".repeat(4);
  const secondText = "第二条用户消息";
  const input = page.getByLabel("输入消息");
  const feed = page.getByTestId("chat-scroll");
  await input.fill(text);
  await input.press("Enter");
  await expect(feed.getByText("流式回复", { exact: true })).toBeVisible();
  await expect(input).toBeEditable();
  await input.fill(secondText);
  await input.press("Enter");
  const article = feed.locator("article").filter({ hasText: text });
  const secondArticle = feed.locator("article").filter({ hasText: secondText });
  await expect(secondArticle).toBeVisible();
  const bubbleBefore = (await article.boundingBox())!;
  await article.getByRole("button", { name: "复制消息" }).click();
  const failure = feed.getByTestId("copy-failure");
  await expect(failure).toBeVisible();
  const box = (await failure.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  const bubbleAfter = (await article.boundingBox())!;
  expect(Math.abs(bubbleAfter.width - bubbleBefore.width)).toBeLessThan(1);
  expect(bubbleAfter.height).toBe(bubbleBefore.height);
  expect(box.x).toBeGreaterThanOrEqual(bubbleAfter.x);
  expect(box.y).toBeGreaterThanOrEqual(bubbleAfter.y);
  expect(box.x + box.width).toBeLessThanOrEqual(bubbleAfter.x + bubbleAfter.width);
  expect(box.y + box.height).toBeLessThanOrEqual(bubbleAfter.y + bubbleAfter.height);
  expect(box.y + box.height).toBeLessThan((await secondArticle.boundingBox())!.y);
  // 假 pi 会在两条用户消息之间回复，也检查紧邻第一条气泡的行。
  const nextRow = article.locator("xpath=ancestor::*[@data-chat-row-id][1]/following-sibling::*[1]");
  expect(box.y + box.height).toBeLessThan((await nextRow.boundingBox())!.y);
});

test("窄屏单字消息的复制失败标签不会露出气泡", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 780 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: () => Promise.reject(new Error("denied")) },
    });
    Document.prototype.execCommand = () => false;
  });
  await login(page);
  await page.getByRole("button", { name: "打开项目列表" }).click();
  await ensureProject(page);
  await newSession(page);
  const input = page.getByLabel("输入消息");
  await input.fill("好");
  await input.press("Enter");
  const article = page.getByTestId("chat-scroll").locator("article").filter({
    has: page.getByText("好", { exact: true }),
  });
  await expect(article).toBeVisible();
  const bubbleBefore = (await article.boundingBox())!;
  await article.getByRole("button", { name: "复制消息" }).click();
  const failure = article.getByTestId("copy-failure");
  await expect(failure).toBeVisible();
  const chip = (await failure.boundingBox())!;
  const bubble = (await article.boundingBox())!;
  expect(chip.x).toBeGreaterThanOrEqual(bubble.x);
  expect(chip.x + chip.width).toBeLessThanOrEqual(bubble.x + bubble.width);
  expect(bubble.width).toBe(bubbleBefore.width);
});

test("强制色模式下输入框可见键盘焦点", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "仅 Chromium 支持强制色媒体模拟");
  await login(page);
  await ensureProject(page);
  await newSession(page);
  await page.emulateMedia({ forcedColors: "active" });
  const input = page.getByLabel("输入消息");
  await input.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(input).toBeFocused();
  await expect(input).toHaveCSS("outline-style", "solid");
});

test("执行过程默认收起，展开后显示参数、输出与失败计数", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await ensureProject(page);
  await newSession(page);
  await page.getByLabel("输入消息").fill("执行过程样例");
  await page.keyboard.press("Enter");
  const feed = page.getByTestId("chat-scroll");
  // 用户气泡留在主对话，过程摘要只收起工具与思考。
  await expect(feed.getByText("执行过程样例")).toBeVisible();
  const process = feed.getByRole("button", { name: /执行过程/ });
  await expect(process).toHaveAttribute("aria-expanded", "false");
  await expect(process).toContainText("1 次工具调用");
  await expect(process).toContainText("1 次失败");
  // 折叠时最终正文可见，过程里的进度文字与工具不渲染。
  await expect(feed.getByText("修复完成。")).toBeVisible({ timeout: 10_000 });
  await expect(feed.getByText("先读。")).toHaveCount(0);
  await expect(feed.getByText("tests failed")).toHaveCount(0);

  await process.click();
  await expect(process).toHaveAttribute("aria-expanded", "true");
  await expect(feed.getByText("先确认问题。")).toBeVisible();
  await expect(feed.getByText("先读。")).toBeVisible();
  // 二级工具卡默认收起；展开后显示命令与输出。
  await expect(feed.getByText("tests failed")).not.toBeVisible();
  await feed.locator("summary").filter({ hasText: "npm test" }).click();
  await expect(feed.getByText("tests failed")).toBeVisible();
  await expect(feed.getByRole("region", { name: "命令输出" })).toHaveText(/tests failed/);
});

test("桌面 1440px：聊天内容列 840px 居中，输入区同宽同轴", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await login(page);
  await ensureProject(page);
  await newSession(page);
  await page.getByLabel("输入消息").fill("你好");
  await page.keyboard.press("Enter");
  const feed = page.getByTestId("chat-scroll");
  await expect(feed.getByText("流式回复")).toBeVisible({ timeout: 10_000 });

  const [column, composer] = await Promise.all([
    page.getByTestId("chat-column").boundingBox(),
    page.getByTestId("composer-column").boundingBox(),
  ]);
  expect(column!.width).toBe(840);
  expect(composer!.width).toBe(840);
  expect(Math.abs(composer!.x - column!.x)).toBeLessThanOrEqual(1);

  // 以右侧会话区为基准居中：滚动条槽两侧对称预留，左右留白相同。
  const gaps = await feed.evaluate((el) => {
    const content = el.querySelector('[data-testid="chat-column"]')!;
    const box = el.getBoundingClientRect();
    const inner = content.getBoundingClientRect();
    return {
      left: inner.left - box.left,
      right: box.right - inner.right,
      gutter: el.offsetWidth - el.clientWidth,
    };
  });
  expect(gaps.gutter).toBeGreaterThan(0);
  expect(Math.abs(gaps.left - gaps.right)).toBeLessThanOrEqual(1);
});

test("发送与停止在同一位置切换图标，停止确认后记录已中断", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const composer = page.getByTestId("composer");
  await expect(composer.getByRole("button", { name: "发送" }).locator("svg")).toBeVisible();

  await page.getByLabel("输入消息").fill("等待强制中断");
  await expect(composer.getByRole("button", { name: "发送" })).toBeEnabled();
  await page.keyboard.press("Enter");
  const stop = composer.getByRole("button", { name: "停止" });
  await expect(stop.locator("svg")).toBeVisible({ timeout: 10_000 });
  await stop.click();
  // 停止待确认时改回文字状态，不能重复点击。
  await expect(composer.getByRole("button", { name: "正在停止" })).toBeDisabled();
  // 服务端确认强制结束后，聊天里留下「已中断」的状态记录。
  await expect(page.getByTestId("chat-scroll").getByText("已中断")).toBeVisible({ timeout: 30_000 });
  await expect(composer.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 10_000 });
});

test("复制回复用图标按钮，成功时显示对勾、读屏提示并写入剪贴板", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: "http://127.0.0.1:4173" });
  await login(page);
  await ensureProject(page);
  await newSession(page);
  await page.getByLabel("输入消息").fill("你好");
  await page.keyboard.press("Enter");
  const feed = page.getByTestId("chat-scroll");
  const body = feed.getByText("流式回复");
  await expect(body).toBeVisible({ timeout: 10_000 });

  await body.hover();
  const copy = feed.getByRole("button", { name: "复制回复" });
  await copy.click();
  await expect(copy.locator('svg[data-icon="check"]')).toBeVisible();
  await expect(feed.locator('span[role="status"]').filter({ hasText: "已复制" })).toHaveCount(1);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("流式回复");
});

test("中等桌面：拖动侧栏后普通与虚拟聊天列的左右边缘对齐", async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 820 });
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const feed = page.getByTestId("chat-scroll");
  const resize = page.getByRole("separator", { name: "调整侧栏宽度" });
  async function drag(delta: number) {
    const box = (await resize.boundingBox())!;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2 + delta, box.y + box.height / 2, { steps: 6 });
    await page.mouse.up();
  }
  async function checkEdges() {
    expect(await feed.evaluate((el) => el.offsetWidth - el.clientWidth)).toBeGreaterThan(0);
    await expect.poll(async () => {
      const a = (await page.getByTestId("chat-column").boundingBox())!;
      const b = (await page.getByTestId("composer-column").boundingBox())!;
      expect(a.width).toBeLessThan(840);
      return Math.max(Math.abs(a.x - b.x), Math.abs(a.x + a.width - b.x - b.width));
    }).toBeLessThanOrEqual(1);
  }
  async function send(text: string) {
    await page.getByLabel("输入消息").fill(text);
    const sendButton = page.getByTestId("composer").getByRole("button", { name: "发送" });
    await expect(sendButton).toBeEnabled();
    await sendButton.click();
  }
  await send("你好");
  await expect(feed.getByTestId("chat-entries")).toBeVisible();
  await expect(feed.getByText("流式回复")).toBeVisible();
  await drag(115);
  await checkEdges();
  await send("长对话滚动样例");
  await expect(feed.getByTestId("virtual-entries")).toBeAttached();
  await drag(-55);
  await checkEdges();
});

for (const viewport of [{ width: 1280, height: 820 }, { width: 390, height: 780 }]) {
  test(`上下文环 tooltip 在 ${viewport.width}px 下落在输入区上方且在视口内`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await login(page);
    // 窄屏的项目与会话在抽屉里，先打开才能添加项目、新建会话。
    const drawerOpener = page.getByRole("button", { name: "打开项目列表" });
    if (await drawerOpener.count() > 0) await drawerOpener.click();
    await ensureProject(page);
    await newSession(page);
    const ring = page.getByTestId("context-ring");
    await expect(ring).toBeVisible({ timeout: 10_000 });
    await ring.click();
    const tooltip = page.getByRole("tooltip");
    await expect(tooltip).toBeVisible();
    const box = (await tooltip.boundingBox())!;
    // 该行用 items-center 对齐，行内容顶部取行内控件 y 的最小值（发送按钮 32px 最高）。
    const rowControls = await Promise.all([
      page.getByRole("button", { name: "发送" }).boundingBox(),
      page.getByTestId("composer-model").boundingBox(),
      ring.boundingBox(),
    ]);
    const rowTop = Math.min(...rowControls.map((control) => control!.y));
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(rowTop);
  });
}
