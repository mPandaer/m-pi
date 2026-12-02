import { expect, test } from "@playwright/test";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

test("子代理运行时输入区上方显示数量与名字", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);

  const activity = page.getByTestId("composer-column").getByTestId("subagent-activity");
  await expect(activity).toContainText("2 个运行中", { timeout: 15_000 });
  await expect(activity).toContainText("explorer");
  await expect(activity).toContainText("reviewer");
});
