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
  const [textBox, copyBox] = await Promise.all([message.boundingBox(), copy.boundingBox()]);
  expect(copyBox!.x).toBeGreaterThanOrEqual(textBox!.x + textBox!.width);
  await copy.press("Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(copy).toBeFocused();
  await expect(copy.locator("..")).toHaveCSS("opacity", "1");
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
