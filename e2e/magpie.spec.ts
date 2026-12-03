import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { THEME_PATH } from "../src/server/magpie/theme.js";
import { FAKE_MAGPIE_PAGE_KEY } from "./helpers/fake-magpie.js";
import { ensureProject, login, newSession } from "./helpers/workspace.js";

async function proxyUrl(request: APIRequestContext): Promise<string> {
  const response = await request.get("/__e2e/magpie-proxy");
  await expect(response).toBeOK();
  const { proxyPort } = await response.json() as { proxyPort: number };
  return `http://127.0.0.1:${proxyPort}`;
}

async function openSettings(page: Page): Promise<void> {
  await page.getByTestId("sidebar").getByRole("button", { name: "设置", exact: true }).click();
  await expect(page.getByTestId("settings-shell")).toBeVisible();
}

function magpieFrame(page: Page) {
  return page.locator('iframe[title="magpie 供应商与模型"]').contentFrame();
}

test("登录后设置页嵌入 magpie，反代为 iframe 请求注入上游 cookie", async ({ page, request, baseURL }) => {
  const proxy = await proxyUrl(request);
  const failures: string[] = [];
  const isMagpie = (url: string): boolean => {
    const { origin, pathname } = new URL(url);
    return origin === proxy || (origin === baseURL && pathname === "/api/magpie");
  };
  page.on("response", (response) => {
    if (isMagpie(response.url()) && response.status() >= 400) {
      failures.push(`${response.status()} ${response.url()}`);
    }
  });
  page.on("requestfailed", (req) => {
    if (isMagpie(req.url())) failures.push(`${req.failure()?.errorText} ${req.url()}`);
  });
  page.on("console", (message) => {
    const { url } = message.location();
    if (message.type() === "error" && url && isMagpie(url)) failures.push(message.text());
  });

  await login(page);
  const [status, state, theme] = await Promise.all([
    page.waitForResponse(`${baseURL}/api/magpie`),
    page.waitForResponse(`${proxy}/api/state`),
    page.waitForResponse(`${proxy}${THEME_PATH}`),
    openSettings(page),
  ]);
  expect(failures).toEqual([]);
  for (const response of [status, state, theme]) expect(response.status()).toBe(200);
  await expect(magpieFrame(page).getByRole("heading", { name: "fake magpie providers" })).toBeVisible();

  const recorded = await page.request.get("/api/_e2e/magpie/hits");
  await expect(recorded).toBeOK();
  const { port, hits } = await recorded.json() as { port: number; hits: Array<{ cookie?: string; host?: string }> };
  const upstream = hits.at(-1);
  expect(upstream?.host).toBe(`127.0.0.1:${port}`);
  const cookies = upstream?.cookie?.split(";").map((part) => part.trim());
  expect(cookies).toContain(`magpie_web_${port}=${FAKE_MAGPIE_PAGE_KEY}`);
  expect(cookies?.some((cookie) => cookie.startsWith("m_pi_session="))).toBe(false);
  expect(failures).toEqual([]);
});

test("不带登录 cookie 直接访问 magpie 反代返回 401", async ({ request }) => {
  const proxy = await proxyUrl(request);
  const response = await request.get(`${proxy}/`, { maxRedirects: 0 });
  expect(response.status()).toBe(401);
});

test("配置的 pageKey 与上游不符时明确提示密钥被拒绝", async ({ page, request }) => {
  const proxy = await proxyUrl(request);
  await login(page);
  const headers = { origin: new URL(page.url()).origin };
  try {
    // 上游轮换密钥，m-pi 启动时配置的密钥继续用于探测和反代。
    await expect(await page.request.post("/api/_e2e/magpie/start", { headers, data: { rotateKey: true } })).toBeOK();
    const [frame] = await Promise.all([
      page.waitForResponse(`${proxy}/?theme=dark`),
      openSettings(page),
    ]);
    expect(frame.status()).toBe(401);
    await expect(magpieFrame(page).getByRole("heading", { name: "假 magpie 拒绝了页面密钥" })).toBeVisible();
    const notice = page.getByRole("status").filter({ hasText: "magpie 页面拒绝了反代使用的密钥" });
    await expect(notice).toHaveText("magpie 页面拒绝了反代使用的密钥；MAGPIE_WEB_KEY 可能已变更，请与 magpie 的启动参数核对。");
    await expect(page.getByText("magpie 未运行", { exact: false })).toHaveCount(0);
  } finally {
    await expect(await page.request.post("/api/_e2e/magpie/start", { headers })).toBeOK();
  }
});

test("magpie 停止后设置页显示离线，仍可新建会话", async ({ page, request }) => {
  const proxy = await proxyUrl(request);
  await login(page);
  const headers = { origin: new URL(page.url()).origin };
  try {
    await expect(await page.request.post("/api/_e2e/magpie/stop", { headers })).toBeOK();
    const [status, frame] = await Promise.all([
      page.waitForResponse(`${headers.origin}/api/magpie`),
      page.waitForResponse(`${proxy}/?theme=dark`),
      openSettings(page),
    ]);
    expect(status.status()).toBe(200);
    expect(frame.status()).toBe(502);
    await expect(page.getByRole("status").filter({ hasText: "magpie 未运行" })).toBeVisible();
    await page.getByRole("button", { name: "← 返回会话", exact: true }).click();
    await ensureProject(page);
    await newSession(page);
    await page.getByTestId("composer-model").click();
    const picker = page.getByRole("dialog", { name: "模型与思考级别" });
    await picker.getByRole("button", { name: /^模型 / }).click();
    const models = picker.getByRole("listbox", { name: "模型" });
    await expect(models.getByRole("option", { name: /anthropic\/claude-sonnet-4/ })).toBeVisible();
    await expect(models.getByRole("option")).toHaveCount(3);
  } finally {
    // 用例失败时同样恢复上游，让后续用例可以独立运行。
    await expect(await page.request.post("/api/_e2e/magpie/start", { headers })).toBeOK();
  }
});

test("从设置返回时刷新所选会话的模型状态", async ({ page }) => {
  await login(page);
  await ensureProject(page);
  await newSession(page);
  const id = await page.evaluate(() => localStorage.getItem("m-pi.selectedSessionId"));
  expect(id).not.toBeNull();
  await openSettings(page);
  await expect(page.getByText(/新模型会在新会话或重连后出现在模型选择器中/)).toBeVisible();
  const [state] = await Promise.all([
    page.waitForResponse((response) => new URL(response.url()).pathname === `/api/sessions/${id}/model-state`),
    page.getByRole("button", { name: "← 返回会话", exact: true }).click(),
  ]);
  expect(state.status()).toBe(200);
});

test("390×844 手机壳能从抽屉进入设置与 magpie 并逐级返回会话，页面无横向溢出", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page);
  await page.getByTestId("mobile-shell").getByRole("button", { name: "打开项目列表" }).click();
  const drawer = page.getByTestId("mobile-drawer");
  await expect(drawer).toHaveAttribute("aria-hidden", "false");
  await drawer.getByRole("button", { name: "设置", exact: true }).click();

  // 设置页整屏替换会话屏，抽屉随之卸载。
  await expect(page.getByRole("heading", { name: "设置", exact: true })).toBeVisible();
  await expect(drawer).toHaveCount(0);
  await page.getByRole("button", { name: /^模型与供应商/ }).click();
  await expect(magpieFrame(page).getByRole("heading", { name: "fake magpie providers" })).toBeVisible();

  // 主屏不铺说明：关着 ⓘ 时页面上没有说明文案。
  await expect(page.getByText(/Callback URL/)).toHaveCount(0);
  await expect(page.getByText("MAGPIE_WEB_KEY")).toHaveCount(0);
  await expect(page.getByRole("dialog", { name: "关于这个页面" })).toHaveCount(0);

  // 打开 ⓘ 后这些文字只在弹层内出现。
  await page.getByRole("button", { name: "关于这个页面" }).click();
  const info = page.getByRole("dialog", { name: "关于这个页面" });
  await expect(info.getByText(/Callback URL/)).toBeVisible();
  await expect(page.getByText(/Callback URL/)).toHaveCount(1);
  await expect(page.getByText("MAGPIE_WEB_KEY")).toHaveCount(0);
  await page.getByRole("button", { name: "知道了", exact: true }).click();
  await expect(page.getByRole("dialog", { name: "关于这个页面" })).toHaveCount(0);
  await expect(page.getByText(/Callback URL/)).toHaveCount(0);

  const { scrollWidth, clientWidth } = await page.evaluate(() => {
    const root = document.scrollingElement!;
    return { scrollWidth: root.scrollWidth, clientWidth: root.clientWidth };
  });
  expect(scrollWidth).toBeLessThanOrEqual(clientWidth);

  await page.getByRole("button", { name: "← 设置", exact: true }).click();
  const back = page.getByRole("button", { name: "← 会话", exact: true });
  await expect(page.getByRole("heading", { name: "设置", exact: true })).toBeVisible();
  await expect(back).toBeInViewport();
  await back.click();
  await expect(page.getByRole("heading", { name: "设置", exact: true })).toHaveCount(0);
  await expect(page.getByTestId("mobile-shell").getByRole("button", { name: "打开项目列表" })).toBeVisible();
});

test("承载设置页的 HTML 仅在 frame-src 放行当前 magpie 反代", async ({ page, request, baseURL }) => {
  const proxy = await proxyUrl(request);
  // 设置是 SPA 里的视图，CSP 来自登录和设置共用的主文档。
  const [document] = await Promise.all([
    page.waitForResponse((response) => response.url() === `${baseURL}/`
      && response.request().resourceType() === "document"),
    login(page),
  ]);
  await openSettings(page);
  const csp = await document.headerValue("content-security-policy");
  expect(csp?.split(";").map((part) => part.trim()).filter((part) => part.startsWith("frame-src ")))
    .toEqual([`frame-src ${proxy}`]);
  expect(csp).not.toContain("http:*");
});
