import { expect, test, type Page } from "@playwright/test";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

/** 视口内首个可见行的 id 与它相对滚动容器顶端的偏移。 */
async function firstVisibleRow(page: Page): Promise<{ id: string; offset: number }> {
  const value = await page.getByTestId("chat-scroll").evaluate((feed) => {
    const top = feed.getBoundingClientRect().top;
    const rows = Array.from(feed.querySelectorAll<HTMLElement>("[data-chat-row-id]"));
    const row = rows.find((candidate) => candidate.getBoundingClientRect().bottom > top + 1);
    if (row === undefined) return null;
    return {
      id: row.dataset.chatRowId ?? "",
      offset: Math.round((row.getBoundingClientRect().top - top) * 100) / 100,
    };
  });
  if (value === null) throw new Error("没有可见行");
  return value;
}

/** 指定行当前相对滚动容器顶端的偏移；行不在视口内时返回 null。 */
async function offsetOfRow(page: Page, id: string): Promise<number | null> {
  return page.getByTestId("chat-scroll").evaluate((feed, rowId) => {
    const row = Array.from(feed.querySelectorAll<HTMLElement>("[data-chat-row-id]"))
      .find((candidate) => candidate.dataset.chatRowId === rowId);
    if (row === undefined) return null;
    return Math.round((row.getBoundingClientRect().top - feed.getBoundingClientRect().top) * 100) / 100;
  }, id);
}

async function send(page: Page, text: string): Promise<void> {
  await page.getByLabel("输入消息").fill(text);
  await page.keyboard.press("Enter");
}

/** 会话标题取自首条消息，用例靠它找回自己创建的会话。 */
const OWN_SESSION_TITLES = ["执行过程样例", "长对话滚动样例", "后台流式", "等待首字"] as const;

/**
 * 用例创建的会话留在共享数据库里，用完要删：左栏行数与其它用例共用同一个库。
 * 用页面内 fetch，带上 Origin 与登录 Cookie；DELETE 有 Origin 校验。
 */
async function deleteOwnSessions(page: Page): Promise<void> {
  const fragments: string[] = [...OWN_SESSION_TITLES];
  await page.evaluate(async (titles) => {
    const response = await fetch("/api/sessions");
    const { sessions } = (await response.json()) as {
      sessions: Array<{ id: string; title: string }>;
    };
    await Promise.all(
      sessions
        .filter((session) => titles.some((title) => session.title.includes(title)))
        .map((session) => fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" })),
    );
  }, fragments);
}

test.afterEach(async ({ page }) => {
  await deleteOwnSessions(page);
});

test("普通问答：行标识稳定，执行过程子行标出所属摘要", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "执行过程样例");
  await expect(feed.getByText("修复完成。")).toBeVisible({ timeout: 10_000 });

  const process = feed.getByRole("button", { name: /执行过程/ });
  await expect(process).toHaveAttribute("aria-expanded", "false");
  const processId = await process.evaluate((button) =>
    button.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "",
  );
  expect(processId.startsWith("process-")).toBe(true);

  // 主对话里的正文与摘要都带稳定行标识，用户消息排在本轮摘要之前。
  const rowIds = await feed.locator("[data-chat-row-id]").evaluateAll((rows) =>
    rows.map((row) => row.getAttribute("data-chat-row-id") ?? ""),
  );
  expect(rowIds.some((id) => id.startsWith("process-"))).toBe(true);
  expect(rowIds.filter((id) => id !== processId).length).toBeGreaterThan(0);
  const userRowIndex = rowIds.indexOf((await feed.getByText("执行过程样例").evaluate((node) =>
    node.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "",
  )));
  expect(userRowIndex).toBeGreaterThanOrEqual(0);
  expect(userRowIndex).toBeLessThan(rowIds.indexOf(processId));

  await process.click();
  await expect(process).toHaveAttribute("aria-expanded", "true");
  const children = feed.locator(`[data-chat-parent-id="${processId}"]`);
  await expect(children).toHaveCount(2);
  await expect(feed.getByText("先确认问题。")).toBeVisible();
});

test("扩展独立运行的回答留在主对话，不并入上一轮执行过程", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "执行过程样例");
  await expect(feed.getByText("修复完成。")).toBeVisible({ timeout: 10_000 });

  await page.getByLabel("输入消息").fill("/deploy ");
  await page.keyboard.press("Enter");
  await expect(feed.getByText("部署命令已收到")).toBeVisible({ timeout: 10_000 });

  const deploy = feed.getByText("部署命令已收到");
  const deployRow = deploy.locator("xpath=ancestor::*[@data-chat-row-id][1]");
  await expect(deployRow).not.toHaveAttribute("data-chat-parent-id");
  const [order, deployId] = await Promise.all([
    feed.locator("[data-chat-row-id]").evaluateAll((rows) =>
      rows.map((row) => row.getAttribute("data-chat-row-id") ?? ""),
    ),
    deployRow.getAttribute("data-chat-row-id"),
  ]);
  const finalIndex = order.indexOf(
    (await feed.getByText("修复完成。").evaluate((node) =>
      node.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "",
    )),
  );
  expect(finalIndex).toBeGreaterThanOrEqual(0);
  expect(order.indexOf(deployId ?? "")).toBeGreaterThan(finalIndex);
});

test("普通列表：展开视口上方的执行过程后保持阅读位置", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const feed = page.getByTestId("chat-scroll");

  const composer = page.getByTestId("composer");
  for (let turn = 0; turn < 8; turn += 1) {
    await expect(composer.getByRole("button", { name: "发送" })).toBeVisible();
    await send(page, "执行过程样例");
    await expect(feed.getByText("修复完成。")).toHaveCount(turn + 1, { timeout: 15_000 });
  }
  await feed.evaluate((element) => { element.scrollTop = 600; });
  await page.waitForTimeout(100);
  const anchor = await firstVisibleRow(page);

  // 展开一个在视口上方的过程：上方行高变化后锚点不能跟着跳。
  const above = feed.locator('[data-chat-row-id^="process-"]').first();
  await above.getByRole("button", { name: /执行过程/ }).evaluate((button) => (button as HTMLElement).click());
  await expect
    .poll(async () => {
      const offset = await offsetOfRow(page, anchor.id);
      return offset === null ? Number.POSITIVE_INFINITY : Math.abs(offset - anchor.offset);
    })
    .toBeLessThanOrEqual(2);
  const offset = await offsetOfRow(page, anchor.id);
  expect(offset).not.toBeNull();
  expect(offset!).toBeGreaterThan(-60);
  expect(offset!).toBeLessThan(800);
});

test("虚拟列表：锚点保持、视口变化不跳动，重挂后两层展开仍在", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "长对话滚动样例");
  await expect(feed.getByTestId("virtual-entries")).toBeAttached({ timeout: 15_000 });
  await expect(feed.getByText("历史消息 205")).toBeVisible({ timeout: 15_000 });

  // 顶部的过程与工具：两层展开。
  await feed.evaluate((element) => { element.scrollTop = 0; });
  const process = feed.getByRole("button", { name: /执行过程/ });
  await expect(process).toBeVisible();
  const processId = await process.evaluate((button) =>
    button.closest("[data-chat-row-id]")?.getAttribute("data-chat-row-id") ?? "",
  );
  await process.click();
  const toolRow = feed.locator(`[data-chat-parent-id="${processId}"]`).filter({ hasText: "bash" });
  await expect(toolRow).toHaveCount(1);

  // 两层展开必须由外层保存：滚出视口让行重挂，再滚回来都还在才算数，
  // 只断言原生 open 会漏掉「事件在重挂窗口里丢掉」的情况，故整段可重试。
  await expect(async () => {
    await page.waitForTimeout(100);
    await toolRow.locator("summary").click();
    await feed.evaluate((element) => { element.scrollTop = 6000; });
    await expect(feed.locator(`[data-chat-row-id="${processId}"]`)).toHaveCount(0);
    await feed.evaluate((element) => { element.scrollTop = 0; });
    await expect(feed.locator(`[data-chat-row-id="${processId}"]`)).toHaveCount(1);
    await expect(feed.getByRole("button", { name: /执行过程/ })).toHaveAttribute("aria-expanded", "true");
    await expect(toolRow.locator("details")).toHaveAttribute("open", "");
  }).toPass({ timeout: 30_000 });

  // 阅读锚点：视口高度变化不改变首个可见行的位置。
  await feed.evaluate((element) => { element.scrollTop = 6000; });
  await expect.poll(async () => (await offsetOfRow(page, processId)) === null).toBe(true);
  const anchor = await firstVisibleRow(page);
  await page.setViewportSize({ width: 1280, height: 600 });
  await expect
    .poll(async () => {
      const offset = await offsetOfRow(page, anchor.id);
      return offset === null ? Number.POSITIVE_INFINITY : Math.abs(offset - anchor.offset);
    })
    .toBeLessThanOrEqual(2);
});

test("连接中断后重连：同一轮内容不重复，流式继续", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const feed = page.getByTestId("chat-scroll");

  await send(page, "后台流式");
  await expect(feed.getByText(/后台流式0/)).toBeVisible({ timeout: 15_000 });

  // 重新载入页面：新连接重新订阅同一会话，服务端按当前视图发快照。
  await page.reload();
  await expect(page.getByTestId("chat-scroll")).toBeVisible({ timeout: 15_000 });
  await expect(feed.getByText(/后台流式[0-9]/)).toBeVisible({ timeout: 15_000 });
  // 后续增量继续到达，且同一轮只渲染一份。
  await expect(feed.getByText(/后台流式7[0-9]/)).toBeVisible({ timeout: 20_000 });
  await expect(feed.locator("[data-chat-row-id]")).toHaveCount(2);
});

test("取消前后：首字前与工具执行中停止都记录已中断", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  await send(page, "等待首字");
  await expect(composer.getByRole("button", { name: "停止" })).toBeVisible({ timeout: 10_000 });
  await composer.getByRole("button", { name: "停止" }).click();
  // 假 pi 收到 abort 就确认中止：轮次以「已停止」收束，不会等超时。
  await expect(feed.getByText("已停止")).toHaveCount(1, { timeout: 30_000 });
  await expect(feed.getByText("迟到的回复")).toHaveCount(0);
  await expect(composer.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 10_000 });

  await send(page, "工具挂起");
  await expect(feed.getByRole("button", { name: /执行过程/ })).toBeVisible({ timeout: 10_000 });
  await composer.getByRole("button", { name: "停止" }).click();
  // 上一轮停止后进程已重开，视图按 pi 记录重建，只剩本轮的状态记录。
  await expect(feed.getByText("已停止")).toHaveCount(1, { timeout: 30_000 });
  await expect(feed.getByText("挂起结束")).toHaveCount(0);
  await expect(composer.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 10_000 });
});

test("停止后继续发送：历史按 pi 记录重建，新回复正常", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const feed = page.getByTestId("chat-scroll");
  const composer = page.getByTestId("composer");

  await send(page, "等待首字");
  await expect(composer.getByRole("button", { name: "停止" })).toBeVisible({ timeout: 10_000 });
  await composer.getByRole("button", { name: "停止" }).click();
  await expect(feed.getByText("已停止")).toBeVisible({ timeout: 30_000 });
  await expect(composer.getByRole("button", { name: "发送" })).toBeVisible({ timeout: 10_000 });

  // 停止会关闭 RPC 进程；下一条消息重新打开会话，客户端先收到按 pi 记录重建的快照。
  await send(page, "你好");
  await expect(feed.getByText("流式回复")).toBeVisible({ timeout: 15_000 });
  // 重建的历史里保留 pi 已落盘的用户消息，实时视图的「已停止」不再出现。
  await expect(feed.getByText("等待首字", { exact: true })).toBeVisible();
  await expect(feed.getByText("已停止")).toHaveCount(0);
});
