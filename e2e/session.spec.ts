import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import type { Project, SessionSummary } from "../src/shared/types.js";
import type { ServerMessage } from "../src/shared/ws.js";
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

async function removeRefreshProject(request: APIRequestContext, path: string, headers: { origin: string }): Promise<void> {
  const url = `/api/projects/${encodeURIComponent(path)}`;
  for (let attempt = 1; ; attempt++) {
    const removed = await request.delete(url, { headers, timeout: 3_000 }).catch((error: unknown) => {
      if (attempt === 3) throw error;
      return undefined;
    });
    if (removed !== undefined) {
      const status = removed.status();
      // POST 或前一次 DELETE 的响应丢失时，项目可能已经不存在。
      if (removed.ok() || status === 404) return;
      if (attempt === 3 || (status < 500 && status !== 408 && status !== 429)) {
        await expect(removed, `清理临时项目 ${path}`).toBeOK();
        return;
      }
    }
    await delay(100 * attempt);
  }
}

test("后台会话跑完不会抹掉尚未落库的新建会话与草稿", async ({ page, context }) => {
  let backgroundId: string | undefined;
  await page.routeWebSocket((url) => url.pathname === "/ws", (socket) => {
    socket.connectToServer().onMessage((payload) => {
      if (typeof payload === "string") {
        const message = JSON.parse(payload) as ServerMessage;
        // 让这个会话的「已完成未读」只能来自真实列表刷新。
        if (message.type === "sessionUpdate" && message.sessionId === backgroundId
          && message.lastCompletedAt !== null) return;
      }
      socket.send(payload);
    });
  });
  await login(page);
  await ensureProject(page);
  backgroundId = await openNewSession(page);
  const headers = { origin: new URL(page.url()).origin };
  const resumeUrl = `/api/_e2e/release/${backgroundId}/resume`;
  const releaseBackground = () => context.request.post(resumeUrl, { headers, timeout: 3_000, maxRetries: 2 });
  let resumeReleased = false;
  const refreshDir = mkdtempSync(join(tmpdir(), "m-pi-draft-refresh-"));
  let refreshProjectToRemove: string | undefined;
  const errors: unknown[] = [];
  try {
    const refreshProjectPath = realpathSync(refreshDir);
    const composer = page.getByLabel("输入消息");
    // 复用会等待 resume 放行的假 pi 场景，不依赖固定的运行时长。
    const backgroundPrompt = "续发延迟样例";
    await composer.fill(backgroundPrompt);
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("停止")).toBeVisible();

    const sidebar = page.getByRole("navigation", { name: "项目与会话" });
    const backgroundRow = sidebar.getByRole("button")
      .filter({ has: page.getByText(backgroundPrompt, { exact: true }) }).first();
    const draftId = await openNewSession(page);
    await composer.fill("还没发的草稿");
    await expect(backgroundRow.getByLabel("运行中")).toBeVisible();

    const projectsResponse = await context.request.get("/api/projects");
    await expect(projectsResponse).toBeOK();
    const { projects } = await projectsResponse.json() as { projects: Project[] };
    expect(projects.some((project) => project.path === refreshProjectPath),
      `临时项目路径 ${refreshProjectPath} 不应已在列表中`).toBe(false);

    // POST 响应丢失时仍需清理；明确的 409 表示这个项目不是本次创建的。
    refreshProjectToRemove = refreshProjectPath;
    const created = await context.request.post("/api/projects", { data: { path: refreshProjectPath, trustProject: false }, headers });
    if (created.status() === 409) refreshProjectToRemove = undefined;
    await expect(created).toBeOK();
    const { project: refreshProject } = await created.json() as { project: Project };

    await expect(await releaseBackground()).toBeOK();
    resumeReleased = true;
    // 独有项目名证明列表已应用，未读状态确保应用的不是更早的刷新。
    await expect(sidebar.getByText(refreshProject.name, { exact: true })).toBeVisible({ timeout: 15_000 });
    await expect(backgroundRow.getByLabel("已完成未读")).toBeVisible({ timeout: 15_000 });

    expect(await page.evaluate(() => localStorage.getItem("m-pi.selectedSessionId")),
      "列表刷新后仍选中尚未落库的草稿会话").toBe(draftId);
    await expect(sidebar.locator('button[aria-current="true"]')).toHaveText("新会话");
    await expect(composer).toHaveValue("还没发的草稿");
    await expect(page.getByText("添加项目或新建会话")).toHaveCount(0);

    const list = await context.request.get("/api/sessions");
    await expect(list).toBeOK();
    const { sessions: persisted } = await list.json() as { sessions: SessionSummary[] };
    expect(persisted.some((session) => session.id === draftId)).toBe(false);
  } catch (error) {
    errors.push(error);
  } finally {
    // 先关页再删除项目，避免清理触发的 sessionsChanged 影响页面。
    for (const cleanup of [
      async () => {
        if (!resumeReleased) await expect(await releaseBackground(), "兜底放行后台会话").toBeOK();
      },
      () => page.close(),
      async () => {
        if (refreshProjectToRemove !== undefined) {
          await removeRefreshProject(context.request, refreshProjectToRemove, headers);
        }
      },
      () => rmSync(refreshDir, { recursive: true, force: true }),
    ]) {
      try {
        await cleanup();
      } catch (error) {
        errors.push(error);
      }
    }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "草稿回归用例及清理中的多处失败");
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
