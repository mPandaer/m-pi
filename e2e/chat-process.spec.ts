import { expect, test, type CDPSession, type Locator, type Page } from "@playwright/test";
import { CHAT_PROCESS, CHAT_PROCESS_EXPECTED, STOP_LATE_EVENT_DELAY_MS } from "../tests/fixtures/chat-process.js";
import type { ClientMessage, ServerMessage } from "../src/shared/ws.js";
import { ensureProject, login, newSession, prepareOnDesktop, reloadInMobile } from "./helpers/workspace.js";

/** 一行的位置（相对滚动容器）与是否与容器视口真实相交。 */
interface RowBox {
  id: string;
  parentId: string | null;
  top: number;
  bottom: number;
  intersects: boolean;
}

async function rows(page: Page, feedTestId = "chat-scroll"): Promise<RowBox[]> {
  return page.getByTestId(feedTestId).evaluate((feed) => {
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

async function rowById(page: Page, id: string, feedTestId = "chat-scroll"): Promise<RowBox | null> {
  return (await rows(page, feedTestId)).find((row) => row.id === id) ?? null;
}

/** 首个与视口真实相交的行（挂载了但在视口外的不算）。 */
async function anchorRow(page: Page, feedTestId = "chat-scroll"): Promise<RowBox> {
  const visible = (await rows(page, feedTestId)).find((row) => row.intersects);
  if (visible === undefined) throw new Error("没有可见行");
  return visible;
}

async function rowIdOfText(page: Page, text: string, feedTestId = "chat-scroll"): Promise<string> {
  return page.getByTestId(feedTestId).evaluate((feed, wanted) => {
    const target = Array.from(feed.querySelectorAll<HTMLElement>("[data-chat-row-id]"))
      .find((row) => row.textContent?.includes(wanted));
    return target?.dataset.chatRowId ?? "";
  }, text);
}

async function scrollTo(page: Page, top: number, feedTestId = "chat-scroll"): Promise<void> {
  const feed = page.getByTestId(feedTestId);
  await feed.evaluate((element, value) => {
    element.dispatchEvent(new WheelEvent("wheel"));
    element.scrollTop = value;
  }, top);
  await page.waitForTimeout(60);
}

async function scrollToBottom(page: Page, feedTestId = "chat-scroll"): Promise<void> {
  const feed = page.getByTestId(feedTestId);
  await feed.evaluate((element) => {
    element.dispatchEvent(new WheelEvent("wheel"));
    element.scrollTop = element.scrollHeight;
  });
  await page.waitForTimeout(60);
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel("输入消息").fill(text);
  const composer = page.getByTestId("composer");
  await expect(composer.getByRole("button", { name: "发送" })).toBeEnabled();
  await composer.getByRole("button", { name: "发送" }).click();
}

function captureServerFrames(page: Page): ServerMessage[] {
  const frames: ServerMessage[] = [];
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/ws") return;
    socket.on("framereceived", ({ payload }) => {
      if (typeof payload === "string") frames.push(JSON.parse(payload) as ServerMessage);
    });
  });
  return frames;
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
  await expect(process).toContainText("1 次工具调用");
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
  const frames = captureServerFrames(page);
  await login(page);
  await ensureProject(page);
  const sessionId = await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "执行过程样例");
  await expect(feed.getByText("修复完成。")).toBeVisible({ timeout: 10_000 });
  const firstTurnProcessId = await (await feed.getByRole("button", { name: /执行过程/ }).first())
    .evaluate((button) => button.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "");

  const userIdsBefore = (await rows(page)).filter((row) => row.id.startsWith("user-")).map((row) => row.id);
  expect(userIdsBefore).toHaveLength(1);

  // handled 的用户回显是发送记录，独立运行有自己的执行过程。
  await page.getByLabel("输入消息").fill("/deploy ");
  await page.keyboard.press("Enter");
  await expect(feed.getByText("部署命令已收到")).toBeVisible({ timeout: 10_000 });

  const processButtons = feed.getByRole("button", { name: /执行过程/ });
  await expect(processButtons).toHaveCount(2);
  // 上一轮的摘要不受影响：工具仍只计一次。
  const firstProcess = feed.locator(`[data-chat-row-id="${firstTurnProcessId}"]`);
  await expect(firstProcess).toContainText("1 次工具调用");

  const deployProcessId = (await rows(page)).filter((row) => row.id.startsWith("process-")
    && row.id !== firstTurnProcessId)[0]!.id;
  const deployTextId = await rowIdOfText(page, "部署命令已收到");
  const order = (await rows(page)).map((row) => row.id);
  expect(order.indexOf(deployProcessId)).toBeGreaterThan(order.indexOf(firstTurnProcessId));
  // 正文留在主对话，不作为任何过程的子行。
  expect(order.indexOf(deployTextId)).toBeGreaterThan(order.indexOf(deployProcessId));
  expect((await rowById(page, deployTextId))!.parentId).toBeNull();
  // 检查整份列表，额外气泡即使插在部署正文之前也会失败。
  const deployEcho = feed.getByText("/deploy", { exact: true });
  await expect(deployEcho).toHaveCount(1);
  const echoId = await rowIdOfText(page, "/deploy");
  expect(order.filter((id) => id.startsWith("user-"))).toEqual([...userIdsBefore, echoId]);
  expect(order.indexOf(echoId)).toBeLessThan(order.indexOf(deployProcessId));
  expect((await rowById(page, echoId))?.parentId).toBeNull();
  await expect(feed.locator(`[data-chat-parent-id="${echoId}"]`)).toHaveCount(0);
  // DOM 行顺序无法区分回显是否被误绑到轮次，从同一会话的写入检查 turnId。
  const echoWrites = frames.flatMap((frame) => frame.type === "patch" && frame.sessionId === sessionId
    ? frame.ops.flatMap((op) => "entry" in op && op.entry.id === echoId ? [op.entry] : []) : []);
  expect(echoWrites.length).toBeGreaterThan(0);
  expect(echoWrites.every((entry) => entry.turnId === undefined)).toBe(true);

  // 展开这一轮：工具调用属于自己的过程。
  const deployProcess = feed.locator(`[data-chat-row-id="${deployProcessId}"]`).getByRole("button", { name: /执行过程/ });
  await expect(deployProcess).toContainText("1 次工具调用");
  await expect(deployProcess).not.toContainText("次失败");
  async function expectDeployTool(processId: string): Promise<void> {
    const children = feed.locator(`[data-chat-parent-id="${processId}"]`);
    await expect(children).toHaveCount(2);
    await expect(children.getByText("先检查工作区。")).toBeVisible();
    const deployTools = children.filter({ has: page.locator("details") });
    await expect(deployTools).toHaveCount(1);
    await expect(deployTools).toContainText("git status");
    const details = deployTools.locator("details");
    if (!(await details.evaluate((element) => element.open))) await details.locator("summary").click();
    await expect(details).toHaveJSProperty("open", true);
    await expect(deployTools.getByText("工作区干净")).toBeVisible();
  }
  await deployProcess.click();
  await expectDeployTool(deployProcessId);
  const liveTool = frames.flatMap((frame) => frame.type === "patch" && frame.sessionId === sessionId
    ? frame.ops.flatMap((op) => "entry" in op && op.entry.toolCallId === "deploy-check" ? [op.entry] : [])
    : []).at(-1);
  expect(liveTool?.details).toMatchObject({ isError: false, result: { details: { exitCode: 0 } } });

  await send(page, "等待首字");
  const composer = page.getByTestId("composer");
  await composer.getByRole("button", { name: "停止" }).click();
  await expect(feed.getByText("已停止")).toBeVisible();
  const rebuildMarker = frames.length;
  await send(page, "续发延迟样例");
  await expect.poll(() => frames.slice(rebuildMarker).some((frame) => (
    frame.type === "snapshot" && frame.sessionId === sessionId
  ))).toBe(true);
  const released = await page.evaluate(async (id) => (await fetch(`/api/_e2e/release/${id}/resume`, { method: "POST" })).ok, sessionId);
  expect(released).toBe(true);
  await expect(feed.getByText("流式回复")).toBeVisible();

  const rebuilt = frames.slice(rebuildMarker).find((frame) => frame.type === "snapshot" && frame.sessionId === sessionId);
  if (rebuilt?.type !== "snapshot") throw new Error("缺少本会话的重建快照");
  const echoes = rebuilt.entries.filter((entry) => entry.type === "user" && entry.text.trim() === "/deploy");
  expect(echoes.length).toBeLessThanOrEqual(1);
  expect(echoes.every((entry) => entry.turnId === undefined)).toBe(true);
  const reply = rebuilt.entries.find((entry) => entry.type === "assistant" && entry.text === "部署命令已收到");
  expect(reply?.turnId).toBeDefined();
  const rebuiltProcessId = `process-${reply!.turnId}`;
  const previous = rebuilt.entries.find((entry) => entry.type === "assistant" && entry.text === "修复完成。");
  expect(previous?.turnId).toBeDefined();
  expect(previous?.turnId).not.toBe(reply?.turnId);
  expect(rebuilt.entries.filter((entry) => entry.type === "tool" && entry.toolCallId === "deploy-check"))
    .toEqual([expect.objectContaining({
      turnId: reply!.turnId,
      toolPhase: "finished",
      details: expect.objectContaining({ isError: false, exitCode: 0, arguments: { command: "git status" } }),
    })]);
  await expect(processButtons).toHaveCount(2);
  await expect(deployEcho).toHaveCount(echoes.length);
  for (const echo of echoes) {
    expect((await rowById(page, echo.id))?.parentId).toBeNull();
    await expect(feed.locator(`[data-chat-parent-id="${echo.id}"]`)).toHaveCount(0);
  }
  const rebuiltProcess = feed.locator(`[data-chat-row-id="${rebuiltProcessId}"]`).getByRole("button", { name: /执行过程/ });
  await expect(rebuiltProcess).toContainText("1 次工具调用");
  await expect(rebuiltProcess).not.toContainText("次失败");
  await expect(rebuiltProcess).toHaveAttribute("aria-expanded", "true");
  await expect(feed.locator(`[data-chat-parent-id="${rebuiltProcessId}"] details`)).toHaveJSProperty("open", true);
  await expectDeployTool(rebuiltProcessId);
  await expect(feed.locator(`[data-chat-parent-id="${rebuiltProcessId}"] summary`)).toHaveText(/exit 0/);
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
  // 阅读位置必须明显高于贴底阈值（BOTTOM_THRESHOLD = 24px）：距底不足 24px 会被当成贴底，
  // 展开时按“贴底”重新钉住底部，锚点就会被拉到新的底部而不是保持阅读位置。
  const maxScroll = await feed.evaluate((element) => element.scrollHeight - element.clientHeight);
  const readingTop = Math.round(maxScroll / 2);
  expect(maxScroll - readingTop).toBeGreaterThan(24);
  await scrollTo(page, readingTop);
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

test("虚拟列表：展开视口上方的执行过程后锚点仍在视口内", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "长对话滚动样例");
  await expect(feed.getByTestId("virtual-entries")).toBeAttached({ timeout: 15_000 });
  await expect(feed.getByText("历史消息 205")).toBeVisible({ timeout: 15_000 });

  // 先聚焦摘要，再把它滚出视口上沿。保留焦点可用键盘展开，且不会把摘要滚回视口。
  await scrollTo(page, 0);
  const summaryAtTop = (await rows(page)).find((row) => row.id.startsWith("process-"));
  expect(summaryAtTop).toBeDefined();
  const process = feed.locator(`[data-chat-row-id="${summaryAtTop!.id}"]`).getByRole("button", { name: /执行过程/ });
  await process.focus();
  // 留足可见区域，避免 2px 校正容差把仅擦边的锚点裁出视口。
  await scrollTo(page, Math.round(summaryAtTop!.bottom) + 12);
  const anchor = await anchorRow(page);
  expect(anchor.bottom).toBeGreaterThan(8);
  await page.setViewportSize({ width: 1150, height: 640 });
  await expect.poll(async () => {
    const restored = await rowById(page, anchor.id);
    return restored === null || !restored.intersects ? Infinity : Math.abs(restored.top - anchor.top);
  }).toBeLessThanOrEqual(2);
  const summary = (await rows(page)).find((row) => row.id.startsWith("process-"));
  expect(summary).toBeDefined();
  expect(summary!.top).toBeLessThan(anchor.top);
  expect(summary!.intersects).toBe(false);
  const beforeHeight = await feed.evaluate((element) => element.scrollHeight);

  await expect(process).toBeFocused();
  await page.keyboard.press("Enter");
  // 子行挂进来后内容真实变高（真实测高，不是估算）。
  await expect.poll(async () => feed.evaluate((element) => element.scrollHeight))
    .toBeGreaterThan(beforeHeight);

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

test("虚拟列表：两层展开在虚拟行卸载并重挂后保留", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  await send(page, "长对话滚动样例");
  await expect(feed.getByTestId("virtual-entries")).toBeAttached({ timeout: 15_000 });
  await expect(feed.getByText("历史消息 205")).toBeVisible({ timeout: 15_000 });
  await scrollTo(page, 0);

  const process = feed.getByRole("button", { name: /执行过程/ });
  const tool = feed.locator("details").filter({ hasText: "长会话工具输出" });
  await process.click();
  await tool.locator("summary").click();
  await expect(process).toHaveAttribute("aria-expanded", "true");
  await expect(tool).toHaveJSProperty("open", true);
  await expect(tool.getByText("长会话工具输出")).toBeVisible();

  await scrollToBottom(page);
  await expect(process).toHaveCount(0);
  await expect(tool).toHaveCount(0);
  await scrollTo(page, 0);
  await expect(process).toHaveAttribute("aria-expanded", "true");
  await expect(tool).toHaveJSProperty("open", true);
  await expect(tool.getByText("长会话工具输出")).toBeVisible();
});

test("虚拟列表：上下行等量测高变化后保持阅读位置", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  await send(page, "长对话滚动样例");
  const list = feed.getByTestId("virtual-entries");
  await expect(list).toBeAttached({ timeout: 15_000 });
  await expect(feed.getByText("历史消息 205")).toBeVisible({ timeout: 15_000 });
  await scrollTo(page, 2000);
  const beforeWheel = await feed.evaluate((element) => element.scrollTop);
  await feed.hover();
  await page.mouse.wheel(0, -120);
  await expect.poll(() => feed.evaluate((element) => element.scrollTop)).toBeLessThan(beforeWheel);

  const anchor = await anchorRow(page);
  const batch = await list.evaluate((element, anchorId) => {
    const items = Array.from(element.querySelectorAll<HTMLElement>("[data-chat-row-id]"));
    const index = items.findIndex((item) => item.dataset.chatRowId === anchorId);
    const above = items[index - 1]!;
    const below = items[index + 2]!;
    const aboveHeight = above.offsetHeight;
    const belowHeight = below.offsetHeight;
    const total = element.style.height;
    const before = items[index]!.style.transform;
    const delta = 20;
    above.style.height = `${aboveHeight + delta}px`;
    below.style.height = `${belowHeight - delta}px`;
    return { total, before, aboveId: above.dataset.chatRowId, aboveHeight, belowId: below.dataset.chatRowId, belowHeight, delta };
  }, anchor.id);
  const measured = (id: string | undefined) => list.locator(`[data-chat-row-id="${id}"]`)
    .evaluate((element) => element.getBoundingClientRect().height);
  await expect.poll(() => measured(batch.aboveId)).toBe(batch.aboveHeight + batch.delta);
  await expect.poll(() => measured(batch.belowId)).toBe(batch.belowHeight - batch.delta);
  // 锚点的 transform 改变证明 TanStack 已提交测高结果。
  await expect.poll(() => list.locator(`[data-chat-row-id="${anchor.id}"]`)
    .evaluate((element) => (element as HTMLElement).style.transform)).not.toBe(batch.before);
  await expect.poll(async () => {
    const restored = await rowById(page, anchor.id);
    return restored === null || !restored.intersects ? Infinity : Math.abs(restored.top - anchor.top);
  }).toBeLessThanOrEqual(2);
  expect(await list.evaluate((element) => element.style.height)).toBe(batch.total);
});

test("虚拟列表：折叠后锚点回落到摘要，摘要挂在视口内", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "长过程折叠样例");
  await expect(feed.getByTestId("virtual-entries")).toBeAttached({ timeout: 15_000 });
  await expect(feed.getByText("历史消息 205")).toBeVisible({ timeout: 15_000 });

  await scrollTo(page, 0);
  const process = feed.getByRole("button", { name: /执行过程/ });
  const processId = await process.evaluate((button) =>
    button.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "",
  );
  await process.click();
  await process.evaluate((button) => {
    // 保留 React 已挂载按钮的 click 回调，使测试能在摘要卸载后触发同一折叠操作。
    const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"))!;
    const { onClick } = (button as unknown as Record<string, { onClick: () => void }>)[propsKey]!;
    (window as Window & { collapseProcess?: () => void }).collapseProcess = onClick;
  });
  await expect(process).toHaveAttribute("aria-expanded", "true");
  const child = feed.locator(`[data-chat-parent-id="${processId}"]`).filter({ hasText: "过程步骤 24" });
  // 逐屏滚到第 24 个子行，确认摘要已从虚拟窗口卸载。
  await feed.hover();
  while (await child.count() === 0) {
    const scrollTop = await feed.evaluate((element) => element.scrollTop);
    await page.mouse.wheel(0, 350);
    await expect.poll(() => feed.evaluate((element) => element.scrollTop)).toBeGreaterThan(scrollTop);
    expect(scrollTop).toBeLessThan(3500);
  }
  const childId = (await child.getAttribute("data-chat-row-id"))!;
  const childBox = (await rowById(page, childId))!;
  await page.mouse.wheel(0, childBox.top + 8);
  await expect.poll(async () => (await rows(page)).find((row) => row.intersects))
    .toMatchObject({ id: childId, parentId: processId });
  await expect(process).toHaveCount(0);

  // 摘要卸载时仍能触发折叠，同时保持视口和虚拟窗口原样。
  await page.evaluate(() => (window as Window & { collapseProcess: () => void }).collapseProcess());
  // 折叠后子行消失，所属摘要必须挂在视口顶端。
  await expect(process).toHaveAttribute("aria-expanded", "false");
  await expect(feed.locator(`[data-chat-parent-id="${processId}"]`)).toHaveCount(0);
  await expect
    .poll(async () => {
      const summary = await rowById(page, processId);
      return summary === null ? Number.POSITIVE_INFINITY : Math.abs(summary.top);
    })
    .toBeLessThanOrEqual(2);
  const summary = await rowById(page, processId);
  expect(summary).not.toBeNull();
  expect(summary!.intersects).toBe(true);
});

test("虚拟列表：折叠回落、迟到测高与底部夹位后继续跟随正文", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  const sessionId = await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");
  await send(page, "底部夹位样例");
  await expect(feed.getByText("夹位前末行")).toBeVisible();
  const process = feed.getByRole("button", { name: /执行过程/ });
  const processId = await process.evaluate((button) => button.closest("[data-chat-row-id]")!.getAttribute("data-chat-row-id")!);
  // 追加子行前先进入阅读态，避免贴底跟随立即卸载摘要。
  const summaryTop = Math.round((await rowById(page, processId))!.top);
  await feed.hover();
  await page.mouse.wheel(0, -Math.max(40, 40 - summaryTop));
  await expect(page.getByRole("button", { name: "回到底部" })).toBeVisible();
  await process.dispatchEvent("click");
  await expect(process).toHaveAttribute("aria-expanded", "true");
  const child = feed.locator(`[data-chat-parent-id="${processId}"]`).nth(2);
  const childId = (await child.getAttribute("data-chat-row-id"))!;
  await page.mouse.wheel(0, Math.round((await rowById(page, childId))!.top) + 4);
  const children = feed.locator(`[data-chat-parent-id="${processId}"]`);
  await expect.poll(async () => (await rows(page)).find((row) => row.intersects)?.parentId).toBe(processId);
  await expect(page.getByRole("button", { name: "回到底部" })).toBeVisible();
  // 暂挂复核帧，等正文真实抵达后再恢复，避免测试受机器和链路速度影响。
  await page.evaluate(() => {
    const request = window.requestAnimationFrame;
    const cancel = window.cancelAnimationFrame;
    const queued = new Map<number, FrameRequestCallback>();
    let nextId = -1;
    window.requestAnimationFrame = (callback) => {
      const id = nextId--;
      queued.set(id, callback);
      return id;
    };
    window.cancelAnimationFrame = (id) => { if (id < 0) queued.delete(id); else cancel.call(window, id); };
    window.addEventListener("resume-scroll-frames", () => {
      window.requestAnimationFrame = request;
      window.cancelAnimationFrame = cancel;
      for (const callback of queued.values()) request.call(window, callback);
    }, { once: true });
  });
  const distance = () => feed.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop);
  try {
    // 点击已挂载的摘要，避免 Playwright 先把按钮滚进视口。
    await process.dispatchEvent("click");
    await expect(process).toHaveAttribute("aria-expanded", "false");
    await expect(children).toHaveCount(0);
    expect((await rowById(page, processId))?.intersects).toBe(true);
    const summary = feed.locator(`[data-chat-row-id="${processId}"]`);
    const before = await summary.evaluate((element) => element.getBoundingClientRect().height);
    await summary.evaluate((element, height) => { element.style.height = `${height + 45}px`; }, before);
    await expect.poll(() => summary.evaluate((element) => element.getBoundingClientRect().height)).toBe(before + 45);
    await expect.poll(distance).toBeLessThanOrEqual(2);
    const released = await page.evaluate(async (id) => (await fetch(`/api/_e2e/release/${id}/scroll`, { method: "POST" })).ok, sessionId);
    expect(released).toBe(true);
    await expect(feed.getByText("夹位后新增末行")).toBeVisible();
    await expect.poll(distance).toBeLessThanOrEqual(2);
    expect((await rowById(page, await rowIdOfText(page, "夹位后新增末行")))?.intersects).toBe(true);
    await expect(page.getByRole("button", { name: "回到底部" })).toHaveCount(0);
  } finally {
    await page.evaluate(() => window.dispatchEvent(new Event("resume-scroll-frames")));
  }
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

test("连接中断后重连：同一页恢复流式，内容不重复", async ({ page }) => {
  await page.clock.install();
  const frames = captureServerFrames(page);
  await login(page);
  await ensureProject(page);
  const sessionId = await newTrackedSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "重连流式样例");
  await expect(feed.getByText("后台流式0")).toBeVisible({ timeout: 15_000 });
  const beforeRows = await rows(page);
  const assistantRowId = beforeRows.filter((row) => row.id.startsWith("assistant-"))[0]?.id;
  expect(assistantRowId).toBeDefined();

  // 由浏览器时钟控制重连退避，确保断线状态可以独立断言。
  await page.clock.pauseAt(await page.evaluate(() => Date.now() + 100));
  const reconnectMarker = frames.length;
  // 服务端断开连接：不重新载入页面，客户端自行重连并重新订阅。
  const closed = await page.evaluate(async () => {
    const response = await fetch("/api/_e2e/drop-sockets");
    return ((await response.json()) as { closed: number }).closed;
  });
  expect(closed).toBeGreaterThan(0);
  // 同一轮仍在流式生成，断线时禁用当前显示的停止按钮。
  await expect(page.getByText("连接断开，正在重连…")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("composer").getByRole("button", { name: "停止" })).toBeDisabled();
  await page.clock.resume();
  await expect(page.getByText("连接断开，正在重连…")).toHaveCount(0, { timeout: 20_000 });
  await expect.poll(() => frames.slice(reconnectMarker).some((frame) => frame.type === "snapshot"
    && frame.sessionId === sessionId && frame.entries.some((entry) => (
      entry.id === assistantRowId && entry.pending && entry.text === "后台流式0 "
    )))).toBe(true);
  const release = (gate: string) => page.evaluate(async ({ id, gate }) => (
    await fetch(`/api/_e2e/release/${id}/${gate}`, { method: "POST" })
  ).ok, { id: sessionId, gate });
  const tailMarker = frames.length;
  expect(await release("reconnect")).toBe(true);
  const row = feed.locator(`[data-chat-row-id="${assistantRowId}"]`);
  await expect.poll(() => frames.slice(tailMarker).some((frame) => (
    frame.type === "patch" && frame.sessionId === sessionId && frame.ops.some((op) => (
      op.op === "entry.append" && op.id === assistantRowId && op.field === "text"
      && op.offset === "后台流式0 ".length && op.text === "后台流式79 "
    ))
  )), { message: "同一 pending 行应收到重连后的正文增量" }).toBe(true);
  await expect(row).toHaveText("后台流式0 后台流式79");
  expect(frames.slice(tailMarker).flatMap((frame) => (
    frame.type === "patch" && frame.sessionId === sessionId ? frame.ops : []
  )).some((op) => op.op === "entry.finalize" && op.entry.id === assistantRowId)).toBe(false);
  expect(await release("reconnect-final")).toBe(true);

  // 最终消息收束到原有行，正文仍只有一份。
  const finalText = "后台流式0 后台流式79 完成";
  await expect(row).toHaveText(finalText, { timeout: 20_000 });
  await expect.poll(() => frames.slice(tailMarker).some((frame) => (
    frame.type === "patch" && frame.sessionId === sessionId && frame.ops.some((op) => (
      op.op === "entry.finalize" && op.entry.id === assistantRowId && op.entry.text === finalText && !op.entry.pending
    ))
  ))).toBe(true);
  await expect(row).toHaveCount(1);
  const afterRows = await rows(page);
  const ids = afterRows.map((entry) => entry.id);
  expect(new Set(ids).size).toBe(ids.length);
  expect(ids).toEqual(beforeRows.map((entry) => entry.id));
  await expect(feed.getByText(finalText, { exact: true })).toHaveCount(1);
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
  await page.waitForTimeout(STOP_LATE_EVENT_DELAY_MS);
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
  await page.waitForTimeout(STOP_LATE_EVENT_DELAY_MS);
  await expect(feed.getByText("挂起结束")).toHaveCount(0);

  // 工具被取消：工具停在无结果状态，状态行挂着本轮自己的 turnId。
  const interrupted = (await rows(page)).filter((row) => row.id.startsWith("interruption-"));
  expect(interrupted).toHaveLength(1);
  const turnId = interrupted[0]!.id.slice("interruption-".length);
  expect(turnId).not.toBe(firstTurnId);
  await expect(feed.locator(`[data-chat-row-id="${interrupted[0]!.id}"]`)).toHaveText("已停止");
  const order = (await rows(page)).map((row) => row.id);
  expect(order).toContain(`process-${turnId}`);
  expect(order.indexOf(interrupted[0]!.id)).toBeGreaterThan(order.indexOf(`process-${turnId}`));
});

for (const snapshotContainsReply of [false, true]) {
  const mode = snapshotContainsReply ? "即时" : "延迟";
  test(`停止后继续发送（${mode}）：按 pi 记录重建历史`, async ({ page }) => {
    const frames = captureServerFrames(page);
    if (snapshotContainsReply) {
      await page.addInitScript(() => {
        const send = WebSocket.prototype.send;
        const control = { sessionId: "", pending: [] as Array<() => void> };
        Object.assign(window, { __resumeResync: control });
        WebSocket.prototype.send = function (data) {
          const frame = typeof data === "string" ? JSON.parse(data) as ClientMessage : null;
          if (frame?.type === "resync" && frame.token !== undefined && frame.sessionId === control.sessionId) {
            control.pending.push(() => send.call(this, data));
          } else {
            send.call(this, data);
          }
        };
      });
    }
    await login(page);
    await ensureProject(page);
    const sessionId = await newTrackedSession(page);
    const feed = page.getByTestId("chat-scroll");
    const composer = page.getByTestId("composer");

    // 断言一轮同源对话的完整内容：最终正文在主对话，过程里是思考、进度文字与两张工具卡。
    async function expectChatProcess(rebuilt = false): Promise<string> {
      const process = feed.getByRole("button", { name: /执行过程/ }).first();
      await expect(process).toContainText("2 次工具调用");
      await expect(process).toContainText("1 次失败");
      if (!rebuilt) await process.click();
      await expect(process).toHaveAttribute("aria-expanded", "true");
      const processId = await process.evaluate((button) => button.closest("[data-chat-row-id]")!.getAttribute("data-chat-row-id")!);
      const children = feed.locator(`[data-chat-parent-id="${processId}"]`);
      await expect(children.first()).toBeVisible({ timeout: 10_000 });
      const childText = await children.allInnerTexts();
      expect(childText.join("\n")).toContain(CHAT_PROCESS_EXPECTED.text);
      expect(childText.join("\n")).toContain(CHAT_PROCESS_EXPECTED.thinking);
      expect(childText.join("\n")).toContain("npm test");
      expect(childText.join("\n")).toContain("src/login.ts");
      const bash = children.locator("details").filter({ hasText: "npm test" });
      if (!rebuilt) await bash.locator("summary").click();
      await expect(bash).toHaveJSProperty("open", true);
      await expect(bash.getByText("tests failed")).toBeVisible();
      return processId;
    }

    // 第一轮用同源夹具：实时事件与 pi 落盘条目来自同一份定义。
    await send(page, "同源对话样例");
    await expect(feed.getByText(CHAT_PROCESS.finalText)).toBeVisible({ timeout: 15_000 });
    const liveProcessId = await expectChatProcess();

    // 停止一轮，让 RPC 进程关闭。
    await send(page, "等待首字");
    await expect(composer.getByRole("button", { name: "停止" })).toBeVisible({ timeout: 10_000 });
    await composer.getByRole("button", { name: "停止" }).click();
    await expect(feed.getByText("已停止")).toHaveCount(1, { timeout: 30_000 });
    await expect(composer.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 10_000 });

    const marker = frames.length;
    if (snapshotContainsReply) {
      await page.evaluate((id) => {
        (window as Window & { __resumeResync?: { sessionId: string } }).__resumeResync!.sessionId = id;
      }, sessionId);
    }
    await send(page, `续发${mode}样例`);
    await expect.poll(() => frames.slice(marker).some((frame) => (
      "sessionId" in frame && frame.sessionId === sessionId && (snapshotContainsReply
        ? frame.type === "sessionUpdate" && frame.status === "running"
        : frame.type === "snapshot")
    ))).toBe(true);
    const released = await page.evaluate(async (id) => (await fetch(`/api/_e2e/release/${id}/resume`, { method: "POST" })).ok, sessionId);
    expect(released).toBe(true);
    if (snapshotContainsReply) {
      // 等续发完成再放行 resync，让权威快照确定包含新回复。
      await expect.poll(() => {
        const updates = frames.slice(marker).filter((frame) => frame.type === "sessionUpdate"
          && frame.sessionId === sessionId);
        const running = updates.findIndex((frame) => frame.status === "running");
        return running >= 0 && updates.slice(running + 1).some((frame) => frame.status.startsWith("completed"));
      }).toBe(true);
      await page.evaluate(() => {
        const control = (window as Window & { __resumeResync?: { sessionId: string; pending: Array<() => void> } }).__resumeResync!;
        if (control.pending.length === 0) throw new Error("没有捕获目标会话的 resync");
        control.sessionId = "";
        for (const resume of control.pending.splice(0)) resume();
      });
    }
    await expect(feed.getByText("流式回复")).toBeVisible({ timeout: 15_000 });
    await expect(feed.getByText("已停止")).toHaveCount(0);
    // 重建的历史里保留 pi 已落盘的用户消息，且只保留一份。
    await expect(feed.getByText("等待首字", { exact: true })).toHaveCount(1);
    // 同源夹具的内容在重建后仍然成立。
    await expect(feed.getByText(CHAT_PROCESS.finalText)).toHaveCount(1);
    expect(await expectChatProcess(true)).not.toBe(liveProcessId);

    const replyId = await rowIdOfText(page, "流式回复");
    expect(replyId).not.toBe("");
    const after = frames.slice(marker).filter((frame) => "sessionId" in frame && frame.sessionId === sessionId);
    const invalidated = after.findIndex((frame) => frame.type === "session.invalidate" && frame.reason === "view-rebuilt");
    const firstSnapshot = after.findIndex((frame) => frame.type === "snapshot");
    expect(invalidated).toBeGreaterThanOrEqual(0);
    expect(firstSnapshot).toBeGreaterThan(invalidated);
    const snapshot = after[firstSnapshot];
    expect(snapshot?.type).toBe("snapshot");
    if (snapshot?.type !== "snapshot") throw new Error("缺少本会话的重建快照");
    expect(snapshot.entries.some((entry) => entry.turnState === "stopped")).toBe(false);

    expect(snapshot.entries.some((entry) => entry.text === CHAT_PROCESS.finalText)).toBe(true);

    const entryPatchesBeforeSnapshot = after.slice(0, firstSnapshot).flatMap((frame) =>
      frame.type === "patch" ? frame.ops.filter((op) => op.op.startsWith("entry.")) : []);
    expect(entryPatchesBeforeSnapshot).toEqual([]);
    await expect(feed.getByText("流式回复", { exact: true })).toHaveCount(1);
    // 显式屏障分别验证回复由整份快照或增量交付。两种交付共用上面的顺序和唯一性断言。
    expect(snapshot.entries.some((entry) => entry.id === replyId)).toBe(snapshotContainsReply);
    if (!snapshotContainsReply) {
      const firstReplyFrame = after.findIndex((frame) => frame.type === "patch" && frame.ops.some((op) =>
        ("entry" in op && op.entry.id === replyId) || ("id" in op && op.id === replyId),
      ));
      expect(firstReplyFrame).toBeGreaterThan(firstSnapshot);
    }
  });
}

/** 观察 scrollTop 和 scrollTo 写入并原样转发。原生触滚只产生 scroll 事件。 */
async function observeTouchScroll(feed: Locator) {
  return feed.evaluateHandle((element) => {
    const native = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
    const scrollTo = element.scrollTo;
    let initial = element.scrollTop;
    const positions: number[] = [];
    const writes: Array<{ method: "scrollTop" | "scrollTo"; args: unknown[] }> = [];
    let lastScroll = performance.now();
    let releasedAt = 0;
    let releasedTop = initial;
    let target: EventTarget | null = null;
    const onScroll = () => {
      if (target === null) return;
      positions.push(element.scrollTop);
      lastScroll = performance.now();
    };
    const onRelease = () => {
      releasedAt = performance.now();
      releasedTop = element.scrollTop;
    };
    const onContact = (event: TouchEvent) => {
      target = event.target;
      initial = element.scrollTop;
      positions.push(initial);
      target?.addEventListener("touchend", onRelease, { once: true });
    };
    element.addEventListener("scroll", onScroll);
    element.addEventListener("touchstart", onContact, { capture: true, once: true });
    Object.defineProperty(element, "scrollTop", {
      configurable: true,
      get: () => native.get!.call(element),
      set: (value: number) => {
        if (target !== null) writes.push({ method: "scrollTop", args: [value] });
        native.set!.call(element, value);
      },
    });
    Object.defineProperty(element, "scrollTo", {
      configurable: true,
      value(this: HTMLElement, ...args: [options?: ScrollToOptions] | [x: number, y: number]) {
        if (target !== null) writes.push({ method: "scrollTo", args });
        Reflect.apply(scrollTo, this, args);
      },
    });
    return {
      get initial() { return initial; },
      positions,
      writes,
      get releasedTop() { return releasedTop; },
      get quietFor() { return releasedAt ? performance.now() - Math.max(lastScroll, releasedAt) : 0; },
      stop() {
        Reflect.deleteProperty(element, "scrollTop");
        Reflect.deleteProperty(element, "scrollTo");
        element.removeEventListener("scroll", onScroll);
        element.removeEventListener("touchstart", onContact, true);
        target?.removeEventListener("touchend", onRelease);
      },
    };
  });
}

async function beginDrag(feed: Locator, cdp: CDPSession, direction: 1 | -1) {
  const box = (await feed.boundingBox())!;
  const x = Math.round(box.x + box.width / 2);
  const step = Math.min(15, Math.floor((box.height - 60) / 22));
  const start = Math.round(box.y + box.height / 2 + 11 * step * direction);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: start }] });
  return async () => {
    // 给 Chromium 输入采样时间，避免 CI 的 CDP 往返延迟改变最后几帧的甩动速度。
    let timestamp = Date.now() / 1000;
    for (let i = 1; i <= 22; i++) {
      timestamp += 0.016;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        timestamp,
        touchPoints: [{ x, y: start - i * step * direction }],
      });
    }
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", timestamp: timestamp + 0.008, touchPoints: [] });
  };
}

/** 手机壳在 390 下还没有输入区：先在桌面宽度发出多轮提问，撑出手机要滚动的历史。 */
async function seedTurns(page: Page, turns: number): Promise<void> {
  const desktop = page.getByTestId("chat-scroll");
  for (let turn = 0; turn < turns; turn += 1) {
    await send(page, "执行过程样例");
    await expect(desktop.getByText("修复完成。")).toHaveCount(turn + 1, { timeout: 15_000 });
  }
}

/** 手机对话流是多轮提问撑出的长列表：输入区属于后续任务，先在桌面宽度发好再重载。 */
test.describe("手机触屏滚动", () => {
  test.use({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test.beforeEach(async ({ page }) => {
    await prepareOnDesktop(page);
    await newTrackedSession(page);
    await seedTurns(page, 12);
    await reloadInMobile(page);
    await expect(page.getByTestId("mobile-chat-feed").getByTestId("chat-entries")).toBeVisible();
  });

  for (const direction of [1, -1] as const) {
    test(`从历史${direction === 1 ? "中部向后" : "靠底部向前"}拖动、抬手惯性与停止`, async ({ page }) => {
      const feed = page.getByTestId("mobile-chat-feed");
      const maxScroll = await feed.evaluate((element) => element.scrollHeight - element.clientHeight);
      expect(maxScroll).toBeGreaterThan(900);
      const startTop = Math.round(maxScroll * (direction === 1 ? 0.3 : 0.8));
      await scrollTo(page, startTop, "mobile-chat-feed");
      const back = page.getByRole("button", { name: "回到底部" });
      await expect(back).toBeVisible();
      const cdp = await page.context().newCDPSession(page);
      const trace = await observeTouchScroll(feed);
      try {
        const moveAndRelease = await beginDrag(feed, cdp, direction);
        await moveAndRelease();
        await expect.poll(() => trace.evaluate((log) => log.quietFor)).toBeGreaterThan(200);
        const { initial, releasedTop, positions, writes } = await trace.evaluate((log) => ({
          initial: log.initial, releasedTop: log.releasedTop, positions: log.positions, writes: log.writes,
        }));
        const reversals = positions.filter((top, i) => i > 0 && (top - positions[i - 1]!) * direction < -2);
        const stopped = positions.at(-1)!;
        expect.soft((releasedTop - initial) * direction, "拖动期间发生明显位移").toBeGreaterThan(140);
        expect.soft(reversals, "没有大于 2px 的反向跳动").toEqual([]);
        expect.soft(writes, "拖动和惯性期间没有程序写入").toEqual([]);
        expect.soft((stopped - releasedTop) * direction, "抬手后仍有同向惯性位移").toBeGreaterThan(12);
        const reading = await anchorRow(page, "mobile-chat-feed");
        // 再观察一个安静期，检查采样停止后同一行及其偏移没有回弹。
        const checkAt = await page.evaluate(() => performance.now() + 200);
        await expect.poll(() => page.evaluate((until) => performance.now() >= until, checkAt)).toBe(true);
        const restored = await rowById(page, reading.id, "mobile-chat-feed");
        expect(restored?.intersects).toBe(true);
        expect(Math.abs(restored!.top - reading.top)).toBeLessThanOrEqual(2);
        expect(Math.abs(await feed.evaluate((el) => el.scrollTop) - stopped)).toBeLessThanOrEqual(2);
        await expect(back).toBeVisible();
      } finally {
        await trace.evaluate((log) => log.stop());
        await trace.dispose();
        await cdp.detach();
      }
    });
  }
});

/**
 * 手机对话流的阅读锚点：上滚后流式追加不把视图拽走，回到底部后继续跟随。
 * 流式请求只能从桌面输入区发出；重载不中断会话，手机壳接在仍在生成的那一轮上。
 */
test.describe("手机流式追加", () => {
  test.use({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("上滚后流式正文继续到达，阅读锚点保持，回到底部后继续跟随", async ({ page }) => {
    await prepareOnDesktop(page);
    await newTrackedSession(page);
    await seedTurns(page, 12);
    await send(page, "限速流式");
    await expect(page.getByTestId("chat-scroll").getByText(/限速流式0/)).toBeVisible({ timeout: 15_000 });
    await reloadInMobile(page);

    const feed = page.getByTestId("mobile-chat-feed");
    const back = page.getByRole("button", { name: "回到底部" });
    const distance = () => feed.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    // 重载后仍在生成：先贴在底部。
    await expect.poll(distance).toBeLessThanOrEqual(2);

    const cdp = await page.context().newCDPSession(page);
    const trace = await observeTouchScroll(feed);
    try {
      const moveAndRelease = await beginDrag(feed, cdp, -1);
      await moveAndRelease();
      await expect.poll(() => trace.evaluate((log) => log.quietFor)).toBeGreaterThan(200);
      expect.soft(await trace.evaluate((log) => log.writes), "接触、拖动和惯性期间没有程序写入").toEqual([]);
      await expect(back).toBeVisible();
      expect(await distance()).toBeGreaterThan(140);
      const reading = await anchorRow(page, "mobile-chat-feed");
      const height = await feed.evaluate((el) => el.scrollHeight);
      // 停下之后仍有流式正文到达：内容变高，视图留在原处而不是被拽回底部。
      await expect.poll(() => feed.evaluate((el) => el.scrollHeight)).toBeGreaterThan(height);
      const restored = await rowById(page, reading.id, "mobile-chat-feed");
      expect(restored?.intersects).toBe(true);
      expect(Math.abs(restored!.top - reading.top)).toBeLessThanOrEqual(2);
      await expect(back).toBeVisible();

      await back.tap();
      await expect.poll(distance).toBeLessThanOrEqual(2);
      // 回到底部后继续跟随直到本轮结束。
      await expect(feed.getByText(/限速流式199/)).toBeVisible({ timeout: 15_000 });
      await expect.poll(distance).toBeLessThanOrEqual(2);
    } finally {
      await trace.evaluate((log) => log.stop());
      await trace.dispose();
      await cdp.detach();
    }
  });
});

/**
 * 触摸滚动跨过虚拟化门槛：追加第 201 条时先在接触期保留普通列表，
 * 取消触点后按实测交接虚拟列表，两种布局下可见行与偏移都不变。
 */
test.describe("手机触屏跨门槛", () => {
  test.use({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("触摸中追加跨过 200 条门槛，切到虚拟列表后仍在同一行和偏移", async ({ page }) => {
    await prepareOnDesktop(page);
    const sessionId = await newTrackedSession(page);
    await send(page, "触屏虚拟化门槛样例");
    await expect(page.getByTestId("chat-scroll").getByText("门槛历史 198", { exact: true }))
      .toBeVisible({ timeout: 15_000 });
    await reloadInMobile(page);

    const feed = page.getByTestId("mobile-chat-feed");
    const ordinary = feed.getByTestId("chat-entries");
    const distance = () => feed.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    // 原始条目数正好到门槛、尚未越线：仍是普通列表。
    await expect(ordinary).toBeVisible();
    expect(await feed.getByTestId("virtual-entries").count()).toBe(0);

    // 一次提问一张卡：展开后整段历史都在卡里，滚到卡的后段才有可保持的锚点。
    const card = feed.getByRole("button", { name: /执行中/ });
    await card.tap();
    await expect(card).toHaveAttribute("aria-expanded", "true");
    await scrollTo(page, await feed.evaluate((el) => el.scrollHeight - el.clientHeight - 120), "mobile-chat-feed");
    const back = page.getByRole("button", { name: "回到底部" });
    await expect(back).toBeVisible();

    const startTop = await feed.evaluate((el) => el.scrollTop);
    const cdp = await page.context().newCDPSession(page);
    const trace = await observeTouchScroll(feed);
    try {
      const box = (await feed.boundingBox())!;
      const x = Math.round(box.x + box.width / 2);
      const y = Math.round(box.y + box.height / 2);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
      for (const moved of [30, 60, 90, 120]) {
        // 手指向下拖即向上翻到历史：留下仍在阅读的位置。
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x, y: y + moved }] });
      }
      await expect.poll(() => feed.evaluate((el) => el.scrollTop)).toBeLessThan(startTop - 60);
      // 最后一次触摸位移可能晚于 CDP 调用落地：先等滚动停稳，再取锚点作基线。
      await expect.poll(async () => {
        const settled = await feed.evaluate((el) => el.scrollTop);
        await feed.evaluate(() => new Promise<void>((resolve) => setTimeout(resolve, 100)));
        return (await feed.evaluate((el) => el.scrollTop)) === settled;
      }, "触摸位移停稳").toBe(true);
      expect(await distance()).toBeGreaterThan(24);
      const touching = await anchorRow(page, "mobile-chat-feed");

      const released = await page.evaluate(async ({ id, gate }) => (
        await fetch(`/api/_e2e/release/${id}/${gate}`, { method: "POST" })
      ).ok, { id: sessionId, gate: "threshold" });
      expect(released).toBe(true);
      // 第 201 条落地：接触期间保留普通列表，位置不因追加而跳动。
      await expect(feed.getByText("门槛新增末行", { exact: true })).toBeAttached();
      expect(await feed.getByTestId("virtual-entries").count()).toBe(0);
      expect.soft(await trace.evaluate((log) => log.writes), "接触期间没有程序写入").toEqual([]);
      const during = await anchorRow(page, "mobile-chat-feed");
      expect.soft(during.id, "追加时保留可见行").toBe(touching.id);
      expect.soft(Math.abs(during.top - touching.top), "追加时保留行偏移").toBeLessThanOrEqual(2);
      expect(await distance()).toBeGreaterThan(24);

      // 取消触点后不发起甩动，切换前读到的行就是应当保留的行。
      await cdp.send("Input.dispatchTouchEvent", { type: "touchCancel", touchPoints: [] });
      await expect(feed.getByTestId("virtual-entries")).toBeAttached();
      await expect(async () => {
        const after = await anchorRow(page, "mobile-chat-feed");
        expect(after.id).toBe(touching.id);
        expect(Math.abs(after.top - touching.top)).toBeLessThanOrEqual(2);
      }, "虚拟化后保留可见行与偏移").toPass({ timeout: 1500 });
      expect(await distance()).toBeGreaterThan(24);
      await expect(back).toBeVisible();
    } finally {
      await trace.evaluate((log) => log.stop());
      await trace.dispose();
      await cdp.detach();
    }
  });

  test("跨过虚拟化门槛后接近底部，二次追加仍贴底", async ({ page }) => {
    await prepareOnDesktop(page);
    const sessionId = await newTrackedSession(page);
    await send(page, "触屏虚拟化门槛尾部样例");
    await expect(page.getByTestId("chat-scroll").getByText(/门槛历史 198/)).toBeVisible();
    await reloadInMobile(page);
    const feed = page.getByTestId("mobile-chat-feed");
    const release = (gate: string) => page.evaluate(async ({ id, gate }) => (
      await fetch(`/api/_e2e/release/${id}/${gate}`, { method: "POST" })
    ).ok, { id: sessionId, gate });
    const distance = () => feed.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
    await expect(feed.getByTestId("chat-entries")).toBeVisible();
    await feed.getByRole("button", { name: /执行中/ }).tap();
    await scrollToBottom(page, "mobile-chat-feed");
    expect(await release("threshold")).toBe(true);
    await expect(feed.getByTestId("virtual-entries")).toBeAttached();
    await expect(feed.getByText("门槛新增末行", { exact: true })).toBeInViewport();
    await expect.poll(distance).toBeLessThanOrEqual(2);
    await scrollTo(page, await feed.evaluate((el) => el.scrollHeight - el.clientHeight - 12), "mobile-chat-feed");
    expect(await distance()).toBeGreaterThan(2);
    expect(await distance()).toBeLessThan(24);
    expect(await release("threshold-next")).toBe(true);
    await expect(feed.getByText("门槛再次追加末行", { exact: true })).toBeInViewport();
    await expect.poll(distance).toBeLessThanOrEqual(2);
  });
});

/**
 * 手机壳只在加载时按宽度选一次，且输入区属于后续任务：先在桌面宽度发消息，
 * 再切到手机视口重载，验证手机对话流对同一份权威条目的渲染。
 */
test.describe("手机执行过程卡", () => {
  test.use({ viewport: { width: 390, height: 760 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });

  test("运行中只有一行概括，点开后出现步骤，完成后收成一行", async ({ page }) => {
    await prepareOnDesktop(page);
    await newTrackedSession(page);
    await send(page, "工具挂起");
    // 先在桌面视图确认工具已在运行，再切手机壳；假 pi 在 8 秒后收尾。
    await expect(page.getByTestId("chat-scroll").getByRole("button", { name: /执行过程/ }))
      .toBeVisible({ timeout: 10_000 });
    await reloadInMobile(page);

    const feed = page.getByTestId("mobile-chat-feed");
    // 页面上只有这一张执行过程卡；完成后应在同一个行元素里原地换状态。
    const cardRows = feed.locator("[data-chat-row-id^='process-prompt-']");
    const card = feed.getByRole("button", { name: /执行中/ });
    await expect(card).toBeVisible();
    await expect(cardRows).toHaveCount(1);
    const cardRowId = await card.evaluate((button) =>
      button.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "");
    expect(cardRowId).not.toBe("");
    await expect(card).toContainText("正在运行 sleep 60");
    await expect(card).toHaveAttribute("aria-expanded", "false");
    await expect(feed.locator("details")).toHaveCount(0);

    await card.click();
    await expect(card).toHaveAttribute("aria-expanded", "true");
    await expect(feed.locator("details").filter({ hasText: "sleep 60" })).toBeVisible();

    await card.click();
    await expect(card).toHaveAttribute("aria-expanded", "false");
    await expect(feed.locator("details")).toHaveCount(0);

    const done = feed.getByRole("button", { name: /执行完成/ });
    await expect(done).toBeVisible({ timeout: 15_000 });
    // 同一张卡从执行中变成执行完成：卡的数量不变，行元素也没换。
    await expect(cardRows).toHaveCount(1);
    await expect(feed.locator(`[data-chat-row-id="${cardRowId}"]`)).toHaveCount(1);
    await expect(feed.locator(`[data-chat-row-id="${cardRowId}"]`).getByRole("button", { name: /执行完成/ }))
      .toBeVisible();
    await expect(done).not.toContainText(/次工具调用|次失败|正在运行/);
    await expect(feed.locator("details")).toHaveCount(0);
    await expect(feed.getByText("挂起结束")).toBeVisible();
  });

  test("已完成的一次提问收成一行，点开回看步骤", async ({ page }) => {
    await prepareOnDesktop(page);
    await newTrackedSession(page);
    await send(page, "执行过程样例");
    await expect(page.getByTestId("chat-scroll").getByText("修复完成。")).toBeVisible({ timeout: 10_000 });
    await reloadInMobile(page);

    const feed = page.getByTestId("mobile-chat-feed");
    const card = feed.getByRole("button", { name: /执行完成/ });
    await expect(card).toBeVisible();
    await expect(card).toHaveAttribute("aria-expanded", "false");
    // 手机端不显示步骤计数，收起时也不该出现任何步骤内容。
    await expect(card).not.toContainText(/次工具调用|次失败|正在运行/);
    await expect(feed.locator("details")).toHaveCount(0);

    await card.click();
    await expect(card).toHaveAttribute("aria-expanded", "true");
    await expect(feed.getByText("先确认问题。")).toBeVisible();
    await expect(feed.locator("details").filter({ hasText: "npm test" })).toBeVisible();
  });
});
