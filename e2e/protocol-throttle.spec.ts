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

test("25Mbps 限速下流式中切会话仍然很快", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);

  await page.getByPlaceholder(/输入消息/).fill("限速流式");
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("chat-scroll").getByText(/限速流式0/)).toBeVisible({ timeout: 10_000 });

  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: 20,
    downloadThroughput: (25 * 1024 * 1024) / 8,
    uploadThroughput: (5 * 1024 * 1024) / 8,
  });

  await page.waitForTimeout(1500);
  await newSession(page);
  await page.waitForTimeout(1000);

  const started = Date.now();
  await page
    .getByRole("navigation", { name: "项目与会话" })
    .getByRole("button", { name: /限速流式/ })
    .click();
  await expect(page.getByTestId("chat-scroll")).toBeVisible({ timeout: 5000 });
  const elapsed = Date.now() - started;
  expect(elapsed).toBeLessThan(2000);

  // 后台补丁在限速链路下继续推进。
  await expect(page.getByTestId("chat-scroll").getByText(/限速流式1[0-9]/)).toBeVisible({ timeout: 10_000 });

  await cdp.send("Network.emulateNetworkConditions", {
    offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1,
  });
  await page.evaluate(async () => {
    const response = await fetch("/api/sessions");
    const { sessions } = (await response.json()) as {
      sessions: Array<{ id: string; title: string }>;
    };
    await Promise.all(
      sessions
        .filter((session) => session.title.includes("限速流式"))
        .map((session) => fetch(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" })),
    );
  });
});
