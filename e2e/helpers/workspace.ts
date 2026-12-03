import { realpathSync } from "node:fs";
import { expect, type Page } from "@playwright/test";

const PASSWORD = "correct horse battery";
export const PROJECT_PATH = "/tmp/m-pi-e2e-project";
export const PROJECT_NAME = "m-pi-e2e-project";

export async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.getByLabel("口令").fill(PASSWORD);
  await page.getByRole("button", { name: "登录" }).click();
  // 桌面壳有 sidebar，手机壳有 mobile-shell；两套壳共用这一条登录等待。
  await expect(page.getByTestId("sidebar").or(page.getByTestId("mobile-shell"))).toBeVisible();
}

/** 项目在多次测试间共享，已存在时只等待它出现在左栏。 */
export async function ensureProject(page: Page): Promise<void> {
  // 服务端把 /tmp 解析成 /private/tmp（macOS），用真实路径判断项目是否已存在。
  const projectRealPath = realpathSync(PROJECT_PATH);
  const response = await page.request.get("/api/projects");
  expect(response.ok()).toBe(true);
  const { projects } = (await response.json()) as { projects: Array<{ path: string }> };
  if (!projects.some((project) => project.path === projectRealPath)) {
    const nav = page.getByRole("navigation", { name: "项目与会话" });
    await nav.getByRole("button", { name: /添加项目/ }).click();
    await page.getByLabel("项目路径").fill(PROJECT_PATH);
    const form = page.locator("form").filter({ has: page.getByLabel("项目路径") });
    await form.getByRole("button", { name: "添加项目" }).click();
  }
  await expect(page.getByRole("navigation", { name: "项目与会话" })
    .getByText(PROJECT_NAME, { exact: true })).toBeVisible();
}

export async function newSession(page: Page, projectName = PROJECT_NAME): Promise<void> {
  const createButton = page.getByRole("button", { name: `在 ${projectName} 中新建会话` });
  await expect(createButton).toBeVisible();
  const selectedSessionId = () => page.evaluate(() => localStorage.getItem("m-pi.selectedSessionId"));
  const previousId = await selectedSessionId();
  await createButton.click();
  await expect.poll(async () => {
    const id = await selectedSessionId();
    return id !== null && id !== previousId;
  }).toBe(true);
  await expect(page.getByTestId("chat-scroll").getByText("开始新的对话", { exact: true })).toBeVisible();
  await expect(page.getByLabel("输入消息")).toBeVisible();
}

/** 手机壳按窗口宽度一次性选壳：先在桌面宽度准备会话与消息。 */
export async function prepareOnDesktop(page: Page): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 800 });
  await login(page);
  await ensureProject(page);
}

/** 切到手机视口并重载：同一次加载内不换壳，重载才会选出手机壳。 */
export async function reloadInMobile(
  page: Page,
  viewport: { width: number; height: number } = { width: 390, height: 760 },
): Promise<void> {
  await page.setViewportSize(viewport);
  await page.reload();
  await expect(page.getByTestId("mobile-shell")).toBeVisible();
}
