import { expect, test, type Page } from "@playwright/test";
import { ensureProject, login, newSession, prepareOnDesktop, PROJECT_NAME, reloadInMobile } from "./helpers/workspace.js";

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
  for (const status of statuses) expect(status).toBeLessThan(300);
});

async function sendIdle(page: Page, text: string): Promise<void> {
  await page.getByLabel("输入消息").fill(text);
  const composer = page.getByTestId("composer");
  await expect(composer.getByRole("button", { name: "发送" })).toBeEnabled();
  await composer.getByRole("button", { name: "发送" }).click();
}

async function sendQueued(page: Page, text: string): Promise<void> {
  await page.getByLabel("输入消息").fill(text);
  const composer = page.getByTestId("composer");
  await expect(composer.getByRole("button", { name: "排队发送" })).toBeEnabled();
  await composer.getByRole("button", { name: "排队发送" }).click();
}

async function release(page: Page, sessionId: string, gate: string): Promise<void> {
  const ok = await page.evaluate(async ({ id, gate }) => (
    await fetch(`/api/_e2e/release/${id}/${gate}`, { method: "POST" })
  ).ok, { id: sessionId, gate });
  expect(ok).toBe(true);
}

test("运行中发送进入排队，本轮收尾后自动发出", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  const sessionId = await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  await sendIdle(page, "排队主任务");
  await expect(composer.getByRole("button", { name: "停止" })).toBeVisible();

  await sendQueued(page, "排队消息-自动");
  await expect(feed.getByText("排队中")).toBeVisible();
  await expect(feed.getByRole("button", { name: "立即发" })).toBeVisible();
  await expect(feed.getByRole("button", { name: "撤回排队消息" })).toBeVisible();

  await release(page, sessionId, "queue-settle");
  await expect(feed.getByText("排队消息已发送")).toBeVisible({ timeout: 20_000 });
  await expect(feed.getByText("排队中")).toHaveCount(0);
  await expect(feed.getByRole("button", { name: "立即发" })).toHaveCount(0);
  await expect(feed.getByRole("button", { name: "撤回排队消息" })).toHaveCount(0);
  await expect(feed.getByText("排队消息-自动")).toBeVisible();
});

test("立即发会停止当前轮并先发出这条", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  await sendIdle(page, "排队主任务");
  await expect(composer.getByRole("button", { name: "停止" })).toBeVisible();

  await sendQueued(page, "排队消息-立即");
  await expect(feed.getByText("排队中")).toBeVisible();

  await feed.getByRole("button", { name: "立即发" }).click();
  // 不放行 queue-settle：只有停掉当前轮并让队列出队，这条才可能发出。
  await expect(feed.getByText("排队消息已发送")).toBeVisible({ timeout: 25_000 });
  await expect(feed.getByText("排队中")).toHaveCount(0);
  await expect(feed.getByText("排队消息-立即")).toBeVisible();
});

test("撤回排队消息回填输入框并移除气泡", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  await sendIdle(page, "排队主任务");
  await expect(composer.getByRole("button", { name: "停止" })).toBeVisible();

  await sendQueued(page, "排队消息-撤回");
  await expect(feed.getByText("排队中")).toBeVisible();

  await feed.getByRole("button", { name: "撤回排队消息" }).click();
  await expect(feed.getByText("排队消息-撤回")).toHaveCount(0);
  await expect(page.getByLabel("输入消息")).toHaveValue("排队消息-撤回");
  await expect(feed.getByText("排队中")).toHaveCount(0);
});

test("排队后点停止，下一条自动发出", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  await sendIdle(page, "排队主任务");
  await expect(composer.getByRole("button", { name: "停止" })).toBeVisible();

  await sendQueued(page, "排队消息-停止");
  await expect(feed.getByText("排队中")).toBeVisible();

  await composer.getByRole("button", { name: "停止" }).click();
  await expect(feed.getByText("排队消息已发送")).toBeVisible({ timeout: 25_000 });
  await expect(feed.getByText("排队中")).toHaveCount(0);
});

test.describe("手机壳排队气泡", () => {
  const viewport = { width: 390, height: 760 };
  test.use({ viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("排队气泡可撤回回填，也可立即发", async ({ page }) => {
    await prepareOnDesktop(page);
    await newTrackedSession(page);
    await sendIdle(page, "排队主任务");
    await expect(page.getByTestId("composer").getByRole("button", { name: "停止" })).toBeVisible();
    await reloadInMobile(page, viewport);

    const feed = page.getByTestId("mobile-chat-feed");
    const composer = page.getByTestId("composer");
    const input = page.getByLabel("输入消息");
    // 运行中手机端是排队 + 停止两个按钮；停止键带可见文字。
    await expect(composer.getByRole("button", { name: "排队发送" })).toBeVisible();
    await expect(composer.getByRole("button", { name: "停止" })).toContainText("停止 ■");

    await input.fill("排队消息-手机");
    await composer.getByRole("button", { name: "排队发送" }).click();
    await expect(feed.getByText("排队中")).toBeVisible();
    await expect(feed.getByRole("button", { name: "立即发" })).toBeVisible();
    await expect(feed.getByRole("button", { name: "撤回排队消息" })).toBeVisible();

    // 撤回：气泡消失，文字回填并把焦点与光标放到末尾。
    await feed.getByRole("button", { name: "撤回排队消息" }).click();
    await expect(feed.getByText("排队中")).toHaveCount(0);
    await expect(input).toHaveValue("排队消息-手机");
    await expect(input).toBeFocused();
    expect(await input.evaluate((element) => element.selectionStart === element.value.length)).toBe(true);

    // 立即发：停掉当前轮，这条先发出。
    await composer.getByRole("button", { name: "排队发送" }).click();
    await expect(feed.getByText("排队中")).toBeVisible();
    await feed.getByRole("button", { name: "立即发" }).click();
    await expect(feed.getByText("排队消息已发送")).toBeVisible({ timeout: 25_000 });
    await expect(feed.getByText("排队中")).toHaveCount(0);
    await expect(feed.getByText("排队消息-手机")).toBeVisible();
  });
});
