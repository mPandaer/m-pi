import { expect, test, type Page } from "@playwright/test";
import { CHAT_PROCESS, CHAT_PROCESS_EXPECTED } from "../tests/fixtures/chat-process.js";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

/** 一行的位置（相对滚动容器）与是否与容器视口真实相交。 */
interface RowBox {
  id: string;
  parentId: string | null;
  top: number;
  bottom: number;
  intersects: boolean;
}

async function rows(page: Page): Promise<RowBox[]> {
  return page.getByTestId("chat-scroll").evaluate((feed) => {
    const box = feed.getBoundingClientRect();
    return Array.from(feed.querySelectorAll<HTMLElement>("[data-chat-row-id]")).map((row) => {
      const rect = row.getBoundingClientRect();
      return {
        id: row.dataset.chatRowId ?? "",
        parentId: row.dataset.chatParentId ?? null,
        top: Math.round((rect.top - box.top) * 100) / 100,
        bottom: Math.round((rect.bottom - box.top) * 100) / 100,
        intersects: rect.bottom > box.top && rect.top < box.bottom,
      };
    });
  });
}

async function rowById(page: Page, id: string): Promise<RowBox | null> {
  return (await rows(page)).find((row) => row.id === id) ?? null;
}

/** 首个与视口真实相交的行（挂载了但在视口外的不算）。 */
async function anchorRow(page: Page): Promise<RowBox> {
  const visible = (await rows(page)).find((row) => row.intersects);
  if (visible === undefined) throw new Error("没有可见行");
  return visible;
}

async function rowIdOfText(page: Page, text: string): Promise<string> {
  return page.getByTestId("chat-scroll").evaluate((feed, wanted) => {
    const target = Array.from(feed.querySelectorAll<HTMLElement>("[data-chat-row-id]"))
      .find((row) => row.textContent?.includes(wanted));
    return target?.dataset.chatRowId ?? "";
  }, text);
}

async function scrollTo(page: Page, top: number): Promise<void> {
  await page.getByTestId("chat-scroll").evaluate((feed, value) => { feed.scrollTop = value; }, top);
  await page.waitForTimeout(60);
}

async function scrollToBottom(page: Page): Promise<void> {
  await page.getByTestId("chat-scroll").evaluate((feed) => { feed.scrollTop = feed.scrollHeight; });
  await page.waitForTimeout(60);
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel("输入消息").fill(text);
  await page.keyboard.press("Enter");
}

/** 本次用例创建的会话 id：teardown 按 id 删除，不按标题猜测。 */
const createdSessionIds: string[] = [];

/** 新建会话并从 `POST /api/sessions` 的响应里取 id：空会话首次 prompt 前不落库。 */
async function newTrackedSession(page: Page, projectName?: string): Promise<string> {
  const created = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/sessions" && response.request().method() === "POST");
  await newSession(page, projectName);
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
  // 删除失败要失败用例：留下的会话会污染共享数据库里的其它用例。
  for (const status of statuses) expect(status).toBeLessThan(300);
});

test("普通问答：行标识稳定，执行过程子行标出所属摘要", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "执行过程样例");
  await expect(feed.getByText("修复完成。")).toBeVisible({ timeout: 10_000 });

  const process = feed.getByRole("button", { name: /执行过程/ });
  await expect(process).toHaveAttribute("aria-expanded", "false");
  await expect(process).toContainText("2 次工具调用");
  await expect(process).toContainText("1 次失败");
  const processId = await process.evaluate((button) =>
    button.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "",
  );
  expect(processId.startsWith("process-")).toBe(true);

  // 用户气泡排在本轮摘要之前，摘要本身不是任何过程的子行。
  const order = (await rows(page)).map((row) => row.id);
  const userRowId = await rowIdOfText(page, "执行过程样例");
  expect(order.indexOf(userRowId)).toBeGreaterThanOrEqual(0);
  expect(order.indexOf(userRowId)).toBeLessThan(order.indexOf(processId));
  expect((await rowById(page, processId))!.parentId).toBeNull();

  await process.click();
  await expect(process).toHaveAttribute("aria-expanded", "true");
  const children = feed.locator(`[data-chat-parent-id="${processId}"]`);
  await expect(children).toHaveCount(2);
  await expect(feed.getByText("先确认问题。")).toBeVisible();
});

test("扩展独立运行的回答留在主对话，并带自己的执行过程", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "执行过程样例");
  await expect(feed.getByText("修复完成。")).toBeVisible({ timeout: 10_000 });
  const firstTurnProcessId = await (await feed.getByRole("button", { name: /执行过程/ }).first())
    .evaluate((button) => button.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "");

  // 扩展返回 handled 后在同一进程里独立启动运行：没有用户气泡，但要有自己的过程。
  await page.getByLabel("输入消息").fill("/deploy ");
  await page.keyboard.press("Enter");
  await expect(feed.getByText("部署检查完成")).toBeVisible({ timeout: 10_000 });

  const processButtons = feed.getByRole("button", { name: /执行过程/ });
  await expect(processButtons).toHaveCount(2);
  // 上一轮的摘要不受影响：工具仍只计一次。
  const firstProcess = feed.locator(`[data-chat-row-id="${firstTurnProcessId}"]`);
  await expect(firstProcess).toContainText("2 次工具调用");

  const deployProcessId = (await rows(page)).filter((row) => row.id.startsWith("process-")
    && row.id !== firstTurnProcessId)[0]!.id;
  const deployTextId = await rowIdOfText(page, "部署检查完成");
  const order = (await rows(page)).map((row) => row.id);
  expect(order.indexOf(deployProcessId)).toBeGreaterThan(order.indexOf(firstTurnProcessId));
  // 正文留在主对话，不作为任何过程的子行。
  expect(order.indexOf(deployTextId)).toBeGreaterThan(order.indexOf(deployProcessId));
  expect((await rowById(page, deployTextId))!.parentId).toBeNull();
  // 扩展运行没有用户气泡：部署正文之后不应再出现 user 行。
  const afterDeploy = order.slice(order.indexOf(deployTextId) + 1);
  expect(afterDeploy.filter((id) => id.startsWith("user-"))).toEqual([]);

  // 展开这一轮：工具调用属于自己的过程。
  await feed.locator(`[data-chat-row-id="${deployProcessId}"]`).getByRole("button", { name: /执行过程/ }).click();
  const deployTools = feed.locator(`[data-chat-parent-id="${deployProcessId}"]`);
  await expect(deployTools).toHaveCount(1);
  await expect(deployTools).toContainText("git status");
});

test("普通列表：展开视口上方的执行过程后保持阅读位置", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  for (let turn = 0; turn < 8; turn += 1) {
    await expect(page.getByTestId("composer").getByRole("button", { name: "发送" })).toBeVisible();
    await send(page, "执行过程样例");
    await expect(feed.getByText("修复完成。")).toHaveCount(turn + 1, { timeout: 15_000 });
  }
  const before = await feed.evaluate((element) => element.scrollHeight);
  await scrollTo(page, 600);
  const anchor = await anchorRow(page);

  // 展开一个在视口上方的过程：上方行高真实变化。
  const above = feed.locator('[data-chat-row-id^="process-"]').first();
  await above.getByRole("button", { name: /执行过程/ }).click();
  await expect.poll(async () => feed.evaluate((element) => element.scrollHeight)).toBeGreaterThan(before);

  await expect
    .poll(async () => {
      const restored = await rowById(page, anchor.id);
      return restored === null ? Number.POSITIVE_INFINITY : Math.abs(restored.top - anchor.top);
    })
    .toBeLessThanOrEqual(2);
  const restored = await rowById(page, anchor.id);
  expect(restored).not.toBeNull();
  expect(restored!.intersects).toBe(true);
});

test.fixme("虚拟列表：展开上方执行过程后锚点仍在视口内", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "长对话滚动样例");
  await expect(feed.getByTestId("virtual-entries")).toBeAttached({ timeout: 15_000 });
  await expect(feed.getByText("历史消息 205")).toBeVisible({ timeout: 15_000 });

  // 上滚到长列表中间：顶部过程不在窗口里，视口里只有正文行。
  await scrollTo(page, 4000);
  const anchor = await anchorRow(page);
  expect(anchor.id.startsWith("assistant-")).toBe(true);

  // 回到顶部展开过程（真实测高），再回到阅读位置：锚点行必须还在原偏移。
  await scrollTo(page, 0);
  const process = feed.getByRole("button", { name: /执行过程/ });
  await process.click();
  await expect(process).toHaveAttribute("aria-expanded", "true");
  await scrollTo(page, 4000);
  const restored = await rowById(page, anchor.id);
  expect(restored).not.toBeNull();
  expect(restored!.intersects).toBe(true);
  expect(Math.abs(restored!.top - anchor.top)).toBeLessThanOrEqual(2);
});

test.fixme("虚拟列表：折叠后回落到所属摘要，并把摘要挂载到视口内", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "长对话滚动样例");
  await expect(feed.getByTestId("virtual-entries")).toBeAttached({ timeout: 15_000 });
  await expect(feed.getByText("历史消息 205")).toBeVisible({ timeout: 15_000 });

  const process = feed.getByRole("button", { name: /执行过程/ });
  const processId = await process.evaluate((button) =>
    button.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "",
  );
  await process.click();
  const child = feed.locator(`[data-chat-parent-id="${processId}"]`).first();
  await expect(child).toHaveCount(1);

  // 视口从子行开始：折叠后子行消失，摘要要接住锚点。
  const childId = (await child.evaluate((node) => node.getAttribute("data-chat-row-id")))!;
  await child.scrollIntoViewIfNeeded();
  await feed.evaluate((element) => {
    const target = element.querySelector<HTMLElement>('[data-chat-row-id^="process-"]:has([aria-expanded])');
    if (target === null) return;
    element.scrollTop += target.getBoundingClientRect().top - element.getBoundingClientRect().top;
  });
  await page.waitForTimeout(60);
  const anchor = await anchorRow(page);
  expect(anchor.id === childId || anchor.id === processId).toBe(true);

  await process.click();
  await expect(feed.locator(`[data-chat-parent-id="${processId}"]`)).toHaveCount(0);
  await expect
    .poll(async () => {
      const summary = await rowById(page, processId);
      return summary === null ? Number.POSITIVE_INFINITY : Math.abs(summary.top);
    })
    .toBeLessThanOrEqual(2);
  expect((await rowById(page, processId))!.intersects).toBe(true);
});

test("虚拟列表：贴底时展开执行过程，末尾正文仍在视口内", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "长对话滚动样例");
  await expect(feed.getByTestId("virtual-entries")).toBeAttached({ timeout: 15_000 });
  await expect(feed.getByText("历史消息 205")).toBeVisible({ timeout: 15_000 });
  // 追加一轮带过程的消息，让末尾出现可展开的摘要。
  await send(page, "执行过程样例");
  await expect(feed.getByText("修复完成。")).toBeVisible({ timeout: 15_000 });

  await scrollToBottom(page);
  const lastText = "修复完成。";
  const lastRowId = await rowIdOfText(page, lastText);
  expect((await rowById(page, lastRowId))!.intersects).toBe(true);

  // 展开末尾这一轮的过程：内容变高，末尾正文不能被推出视口。
  const lastProcess = feed.getByRole("button", { name: /执行过程/ }).last();
  await lastProcess.click();
  await expect(lastProcess).toHaveAttribute("aria-expanded", "true");
  await expect
    .poll(async () => (await rowById(page, lastRowId))?.intersects ?? false)
    .toBe(true);
});

test.fixme("连接中断后重连：同一页恢复流式，内容不重复", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "后台流式");
  await expect(feed.getByText(/后台流式0 /)).toBeVisible({ timeout: 15_000 });

  // 同页断网：不重新载入页面，重连后由服务端快照重建视图。
  await page.context().setOffline(true);
  await expect(feed.getByRole("button", { name: "重新连接" })).toBeVisible({ timeout: 15_000 });
  const beforeReconnect = (await feed.getByText(/后台流式0 /).count());
  await page.context().setOffline(false);
  await expect(feed.getByRole("button", { name: "重新连接" })).toHaveCount(0, { timeout: 15_000 });

  // 重建后同一轮只有一份正文，后续增量继续到达。
  await expect(feed.getByText(/后台流式7[0-9] /)).toBeVisible({ timeout: 20_000 });
  expect(await feed.getByText(/后台流式0 /).count()).toBe(beforeReconnect);
  const rowIds = (await rows(page)).map((row) => row.id);
  expect(new Set(rowIds).size).toBe(rowIds.length);
});

test("取消前后：首字前与工具执行中停止都记录在本轮", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  await send(page, "等待首字");
  await expect(composer.getByRole("button", { name: "停止" })).toBeVisible({ timeout: 10_000 });
  await composer.getByRole("button", { name: "停止" }).click();
  await expect(feed.getByText("已停止")).toHaveCount(1, { timeout: 30_000 });
  await expect(feed.getByText("迟到的回复")).toHaveCount(0);
  await expect(composer.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 10_000 });

  // 状态行属于这一轮：id 由本轮 turnId 派生，且没有产生任何正文。
  const firstStopId = (await rows(page)).filter((row) => row.id.startsWith("interruption-"))[0]!.id;
  const firstTurnId = firstStopId.slice("interruption-".length);
  const firstOrder = (await rows(page)).map((row) => row.id);
  expect(firstOrder.indexOf(firstStopId)).toBeGreaterThan(firstOrder.indexOf(await rowIdOfText(page, "等待首字")));

  await send(page, "工具挂起");
  await expect(feed.getByRole("button", { name: /执行过程/ })).toBeVisible({ timeout: 10_000 });
  await composer.getByRole("button", { name: "停止" }).click();
  await expect(composer.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 30_000 });
  await expect(feed.getByText("挂起结束")).toHaveCount(0);

  // 工具被取消：工具停在无结果状态，状态行挂着本轮自己的 turnId。
  const interrupted = (await rows(page)).filter((row) => row.id.startsWith("interruption-"));
  expect(interrupted).toHaveLength(1);
  const turnId = interrupted[0]!.id.slice("interruption-".length);
  expect(turnId).not.toBe(firstTurnId);
  const order = (await rows(page)).map((row) => row.id);
  expect(order).toContain(`process-${turnId}`);
  expect(order.indexOf(interrupted[0]!.id)).toBeGreaterThan(order.indexOf(`process-${turnId}`));
});

test.fixme("停止后继续发送：按 pi 记录重建历史，重建先于新回复", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  // 第一轮用同源夹具：实时事件与 pi 落盘条目来自同一份定义。
  await send(page, "同源对话样例");
  await expect(feed.getByText(CHAT_PROCESS_EXPECTED.text)).toBeVisible({ timeout: 15_000 });
  await expect(feed.getByText(CHAT_PROCESS.finalText)).toBeVisible({ timeout: 15_000 });
  const liveProcess = feed.getByRole("button", { name: /执行过程/ }).first();
  await expect(liveProcess).toContainText("2 次工具调用");

  // 停止一轮，让 RPC 进程关闭。
  await send(page, "等待首字");
  await expect(composer.getByRole("button", { name: "停止" })).toBeVisible({ timeout: 10_000 });
  await composer.getByRole("button", { name: "停止" }).click();
  await expect(feed.getByText("已停止")).toHaveCount(1, { timeout: 30_000 });
  await expect(composer.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 10_000 });

  // 记录时间线：重建（「已停止」消失）必须早于新回复出现。
  await page.evaluate(() => {
    const feedElement = document.querySelector<HTMLElement>('[data-testid="chat-scroll"]')!;
    const timeline: Array<{ at: number; stopped: boolean; reply: boolean }> = [];
    const observer = new MutationObserver(() => {
      timeline.push({
        at: performance.now(),
        stopped: (feedElement.textContent ?? "").includes("已停止"),
        reply: (feedElement.textContent ?? "").includes("流式回复"),
      });
    });
    observer.observe(feedElement, { childList: true, subtree: true, characterData: true });
    (window as unknown as { __timeline: typeof timeline; __observer: MutationObserver }).__timeline = timeline;
    (window as unknown as { __observer: MutationObserver }).__observer = observer;
  });

  await send(page, "你好");
  await expect(feed.getByText("流式回复")).toBeVisible({ timeout: 15_000 });
  await expect(feed.getByText("已停止")).toHaveCount(0);
  // 重建的历史里保留 pi 已落盘的用户消息，且只保留一份。
  await expect(feed.getByText("等待首字", { exact: true })).toHaveCount(1);
  // 同源夹具的内容在重建后仍然成立。
  await expect(feed.getByText(CHAT_PROCESS_EXPECTED.text)).toHaveCount(1);
  await expect(feed.getByText(CHAT_PROCESS.finalText)).toHaveCount(1);
  const rebuiltProcess = feed.getByRole("button", { name: /执行过程/ }).first();
  await expect(rebuiltProcess).toContainText("2 次工具调用");
  await expect(rebuiltProcess).toContainText("1 次失败");

  const timeline = await page.evaluate(() => {
    const state = window as unknown as { __timeline: Array<{ stopped: boolean; reply: boolean }>; __observer: MutationObserver };
    state.__observer.disconnect();
    return state.__timeline;
  });
  const firstReply = timeline.findIndex((sample) => sample.reply);
  const firstCleared = timeline.findIndex((sample) => !sample.stopped);
  expect(firstCleared).toBeGreaterThanOrEqual(0);
  expect(firstReply).toBeGreaterThanOrEqual(0);
  // 先看到重建后的视图（「已停止」消失），才看到新回复。
  expect(firstCleared).toBeLessThan(firstReply);
});
