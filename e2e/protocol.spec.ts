import { expect, test, type Page } from "@playwright/test";

const PASSWORD = "correct horse battery";
const PROJECT_PATH = "/tmp/m-pi-e2e-project";
const PROJECT_NAME = "m-pi-e2e-project";

async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByLabel("口令").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  await expect(page.getByRole("navigation", { name: "项目与会话" })).toBeVisible();
}

async function ensureProject(page: Page): Promise<void> {
  const response = await page.request.get("/api/projects");
  const { projects } = (await response.json()) as { projects: Array<{ path: string }> };
  if (!projects.some((project) => project.path === PROJECT_PATH)) {
    const nav = page.getByRole("navigation", { name: "项目与会话" });
    await nav.getByRole("button", { name: /添加项目/ }).click();
    await page.getByLabel("项目路径").fill(PROJECT_PATH);
    const form = page.locator("form").filter({ has: page.getByLabel("项目路径") });
    await form.getByRole("button", { name: "添加项目" }).click();
  }
  await expect(page.getByText(PROJECT_NAME, { exact: true })).toBeVisible();
}

async function newSession(page: Page): Promise<void> {
  await page.getByRole("button", { name: `在 ${PROJECT_NAME} 中新建会话` }).click();
  await expect(page.getByLabel("输入消息")).toBeVisible();
}

test("流式会话在后台更新，切回时无白屏", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);

  await page.getByPlaceholder(/输入消息/).fill("后台流式");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("chat-scroll").getByText(/后台流式0/)).toBeVisible({ timeout: 10_000 });

  // 新建会话 B；A 继续在后台运行，热会话补丁持续更新。
  await newSession(page);
  await page.waitForTimeout(400);

  const started = Date.now();
  await page
    .getByRole("navigation", { name: "项目与会话" })
    .getByRole("button", { name: /后台流式/ })
    .click();
  await expect(page.getByTestId("chat-scroll")).toBeVisible({ timeout: 500 });
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(500);

  // 切回时直接命中缓存视图，正文已可见。
  await expect(page.getByTestId("chat-scroll").getByText(/后台流式0/)).toBeVisible({ timeout: 500 });
  // 后台补丁继续推进，稍后的 delta 也会到达。
  await expect(page.getByTestId("chat-scroll").getByText(/后台流式1[0-9]/)).toBeVisible({ timeout: 10_000 });

  // 清理本用例创建的会话，避免后台完成后的未读泄漏到共享数据库的其它用例。
  // 用页面内 fetch，带上 Origin 与登录 Cookie；DELETE 有 Origin 校验。
  await page.evaluate(async () => {
    const response = await fetch("/api/sessions");
    const { sessions } = (await response.json()) as {
      sessions: Array<{ id: string; title: string }>;
    };
    await Promise.all(
      sessions
        .filter((session) => session.title.includes("后台流式"))
        .map((session) => fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" })),
    );
  });
});
