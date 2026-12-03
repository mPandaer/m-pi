import { expect, test, type Page } from "@playwright/test";
import {
  ensureProject,
  ensureProjectOnMobile,
  login,
  newSession,
  newSessionOnMobile,
} from "./helpers/workspace.js";

async function setRoster(page: Page, roster: "start" | "reset" | "complete" | "wide"): Promise<void> {
  expect(await page.evaluate(async (roster) => (await fetch(`/api/_e2e/subagents/${roster}`, { method: "POST" })).ok, roster)).toBe(true);
}

test.afterEach(async ({ page }) => { await setRoster(page, "reset"); });

test("子代理运行时输入区上方显示数量与名字，完成后消失", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await setRoster(page, "start");
  await newSession(page);

  const activity = page.getByTestId("composer-column").getByTestId("subagent-activity");
  await expect(activity).toContainText("2 个运行中", { timeout: 15_000 });
  await expect(activity).toContainText("explorer");
  await expect(activity).toContainText("reviewer");
  await setRoster(page, "complete");
  await expect(activity).toHaveCount(0);
});

test("330px 下子代理提示行显示数量，点开展开全部名字，再收成一行", async ({ page }) => {
  await page.setViewportSize({ width: 330, height: 700 });
  await login(page);
  await ensureProjectOnMobile(page);
  await setRoster(page, "start");
  await newSessionOnMobile(page);
  await setRoster(page, "wide");

  const composer = page.getByTestId("composer");
  const hint = composer.getByTestId("subagent-hint");
  await expect(hint).toContainText("5 个运行中", { timeout: 15_000 });
  await expect(hint).toBeInViewport({ ratio: 1 });
  // 收起时单行截断：名字文本比可见宽度长，行高只占一行。
  const names = hint.getByText("explorer、reviewer、implementation-builder、regression-checker、documentation-writer");
  const truncated = () => names.evaluate((el) => el.scrollWidth > el.clientWidth);
  await expect.poll(truncated).toBe(true);
  await expect(hint).toHaveAttribute("aria-expanded", "false");
  const collapsedHeight = (await hint.boundingBox())!.height;

  await hint.click();
  await expect(hint).toHaveAttribute("aria-expanded", "true");
  // 展开后全部名字换行显示，不再被截断。
  await expect.poll(truncated).toBe(false);
  const expandedHeight = (await hint.boundingBox())!.height;
  expect(expandedHeight).toBeGreaterThan(collapsedHeight);

  await hint.click();
  await expect(hint).toHaveAttribute("aria-expanded", "false");
  await expect.poll(truncated).toBe(true);
  expect((await hint.boundingBox())!.height).toBeLessThanOrEqual(collapsedHeight + 1);
});
