import { expect, test, type Page } from "@playwright/test";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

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

test("330px 下子代理名单可以展开全部名字，再收成一行", async ({ page }) => {
  await page.setViewportSize({ width: 330, height: 700 });
  await login(page);
  await page.getByRole("button", { name: "打开项目列表" }).click();
  await ensureProject(page);
  await setRoster(page, "start");
  await newSession(page);
  await setRoster(page, "wide");

  const column = page.getByTestId("composer-column");
  const activity = column.getByTestId("subagent-activity");
  const count = activity.getByText("5 个运行中", { exact: true });
  const more = activity.getByRole("button", { name: /^\+\d+$/ });
  await expect(count).toBeInViewport({ ratio: 1 });
  await expect(more).toBeInViewport({ ratio: 1 });
  const height = (await column.boundingBox())!.height;
  await more.click();
  for (const name of ["explorer", "reviewer", "implementation-builder", "regression-checker", "documentation-writer"]) {
    await expect(activity.getByText(name, { exact: true })).toBeInViewport({ ratio: 1 });
  }
  const collapse = activity.getByRole("button", { name: "收起" });
  await expect(collapse).toHaveAttribute("aria-expanded", "true");
  await collapse.click();
  await expect(more).toHaveAttribute("aria-expanded", "false");
  await expect(activity.getByText("documentation-writer", { exact: true })).toHaveCount(0);
  await expect.poll(async () => (await column.boundingBox())?.height).toBe(height);
});
