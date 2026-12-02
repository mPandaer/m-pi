import { expect, test, type Page } from "@playwright/test";
import type { SessionSummary } from "../src/shared/types.js";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

/** 页面可能已有选中的会话；不能只等旧输入框可见就开始输入。 */
async function openNewSession(page: Page): Promise<string> {
  const [created] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === "/api/sessions"
      && response.request().method() === "POST"),
    newSession(page),
  ]);
  expect(created.ok()).toBe(true);
  const { session } = await created.json() as { session: SessionSummary };
  await expect.poll(() => page.evaluate(() => localStorage.getItem("m-pi.selectedSessionId"))).toBe(session.id);
  await expect(page.getByTestId("chat-scroll").getByText("开始新的对话", { exact: true })).toBeVisible();
  return session.id;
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
  await openNewSession(page);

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
  await openNewSession(page);
  await page.getByPlaceholder(/输入消息/).fill("长时间任务");
  await page.keyboard.press("Enter");
  await expect(page.getByLabel("停止")).toBeVisible({ timeout: 10_000 });

  // 切到会话 B 时 A 仍在后台运行。
  await openNewSession(page);

  await expect(page).toHaveTitle("(1) m-pi", { timeout: 10_000 });
  const unreadRow = page.getByRole("button", { name: /长时间任务/ }).first();
  await expect(unreadRow).toBeVisible();
  await expect(unreadRow.locator("span.truncate")).toHaveCSS("font-weight", "600");

  await unreadRow.click();
  await expect(page).toHaveTitle("m-pi", { timeout: 5_000 });
  await expect(unreadRow.locator("span.truncate")).toHaveCSS("font-weight", "400");
});

test("后台会话跑完不会抹掉尚未落库的新建会话与草稿", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  const backgroundId = await openNewSession(page);
  const composer = page.getByLabel("输入消息");
  const feed = page.getByTestId("chat-scroll");
  await composer.fill("长时间任务");
  await page.keyboard.press("Enter");
  await expect(feed.getByText("后台运行", { exact: true })).toBeVisible();

  const sessions = page.getByRole("navigation", { name: "项目与会话" });
  // 同名旧会话可能仍未读；本次会话是最新的「长时间任务」。
  const backgroundRow = sessions.getByRole("button")
    .filter({ has: page.getByText("长时间任务", { exact: true }) }).first();
  // 状态点也可能先被 sessionUpdate 更新，另等完成触发的 sessionsChanged 列表读回。
  const refreshed = page.waitForResponse(async (response) => {
    if (new URL(response.url()).pathname !== "/api/sessions"
      || response.request().method() !== "GET" || !response.ok()) return false;
    const { sessions } = await response.json() as { sessions: SessionSummary[] };
    return sessions.some((session) => session.id === backgroundId && session.lastCompletedAt !== null);
  }, { timeout: 15_000 });

  const draftId = await openNewSession(page);
  await composer.fill("还没发的草稿");
  await expect(backgroundRow.getByLabel("运行中")).toBeVisible();

  const [list] = await Promise.all([
    refreshed,
    expect(backgroundRow.getByLabel("已完成未读")).toBeVisible({ timeout: 15_000 }),
  ]);
  const { sessions: persisted } = await list.json() as { sessions: SessionSummary[] };
  expect(persisted.some((session) => session.id === draftId)).toBe(false);
  await expect(sessions.locator('button[aria-current="true"]')).toContainText("新会话");
  await expect(composer).toHaveValue("还没发的草稿");
  await expect(page.getByText("添加项目或新建会话")).toHaveCount(0);
});

test("清掉本地选择后重开页面落在最近活动的会话上", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  const id = await openNewSession(page);
  await page.getByLabel("输入消息").fill("最近活动样例");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("chat-scroll").getByText("流式回复")).toBeVisible({ timeout: 10_000 });

  const response = await page.request.get("/api/sessions");
  await expect(response).toBeOK();
  const { sessions } = await response.json() as { sessions: SessionSummary[] };
  const latest = sessions[0]!;
  expect(latest).toMatchObject({ id, title: "最近活动样例" });
  await page.evaluate(() => localStorage.removeItem("m-pi.selectedSessionId"));
  await page.reload();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(latest.title);
  await expect(page.getByTestId("chat-scroll")).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("m-pi.selectedSessionId"))).toBe(latest.id);
});
