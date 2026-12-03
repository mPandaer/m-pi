import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { runSetPassword } from "../src/server/cli/index.js";
import { FAKE_MAGPIE_PAGE_KEY, startFakeMagpie } from "../e2e/helpers/fake-magpie.js";
import { defaultConfig, saveConfig } from "../src/server/config.js";
import { hashPassword } from "../src/server/password.js";
import { startServer } from "../src/server/start.js";

it("真实监听：根路径 200，登录后可访问 /api/projects", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-start-"));
  const configPath = join(dir, "config.json");
  await runSetPassword({ configPath, password: "correct horse", env: { HOME: dir }, stdout: { write() {} } as never });

  const server = await startServer({ configPath, env: { HOME: dir }, host: "127.0.0.1", port: 0 });
  try {
    const root = await fetch(`${server.url}/`);
    expect(root.status).toBe(200);
    expect(await root.text()).toContain("m-pi");

    expect((await fetch(`${server.url}/api/me`)).status).toBe(401);

    const login = await server.app.inject({
      method: "POST",
      url: "/api/login",
      headers: { origin: server.url, host: new URL(server.url).host },
      payload: { password: "correct horse" },
    });
    expect(login.statusCode).toBe(200);
    const cookie = login.cookies[0]!.value;

    const list = await server.app.inject({ method: "GET", url: "/api/projects", headers: { cookie: `m_pi_session=${cookie}` } });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toEqual({ projects: [] });
  } finally {
    await server.close();
    await expect(server.close()).resolves.toBeUndefined();
  }
});

it("配置缺失时启动失败且错误信息包含 set-password", async () => {
  await expect(startServer({ configPath: "/nonexistent/m-pi-config.json" })).rejects.toThrow(/set-password/);
});

it("反代端口已被占用时主站仍能启动并为新会话提供模型", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-start-magpie-"));
  const configPath = join(dir, "config.json");
  const env = { HOME: dir };
  const upstream = await startFakeMagpie();
  try {
    // 假上游同时占用预定的反代端口，触发真实的监听失败。
    const piPath = join(dir, "pi");
    const fixture = fileURLToPath(new URL("./fixtures/fake-pi.mjs", import.meta.url));
    const scenarioPath = join(dir, "scenario.json");
    const model = { provider: "fake", id: "test", name: "测试模型" };
    writeFileSync(scenarioPath, JSON.stringify({
      persistHistory: true,
      historyDir: dir,
      steps: [{ match: "get_available_models", repeat: true, response: { models: [model] } }],
    }));
    writeFileSync(piPath, `#!/bin/sh\nexec "${process.execPath}" "${fixture}" "${scenarioPath}" "$@"\n`, { mode: 0o700 });
    saveConfig(configPath, {
      ...defaultConfig(env), piPath, password: hashPassword("correct horse"),
      magpie: {
        pageUrl: upstream.url, gatewayUrl: upstream.url, pageKey: FAKE_MAGPIE_PAGE_KEY, proxyPort: upstream.port,
      },
    });
    const server = await startServer({ configPath, env, port: 0 });
    try {
      const root = await fetch(server.url);
      expect(root.status).toBe(200);
      expect(root.headers.get("content-security-policy")).not.toContain("frame-src");
      await root.text();
      const login = await server.app.inject({
        method: "POST", url: "/api/login", headers: { origin: server.url, host: new URL(server.url).host },
        payload: { password: "correct horse" },
      });
      expect(login.statusCode).toBe(200);
      const headers = { cookie: `m_pi_session=${login.cookies[0]!.value}`, origin: server.url, host: new URL(server.url).host };
      const status = await server.app.inject({ url: "/api/magpie", headers });
      expect(status.statusCode).toBe(200);
      expect(status.json()).toMatchObject({ configured: true, proxyListening: false, pageReachable: true, notice: expect.stringContaining("magpie 反代未监听") });
      expect(status.json()).not.toHaveProperty("embedUrl");
      const project = await server.app.inject({ method: "POST", url: "/api/projects", headers, payload: { path: dir } });
      expect(project.statusCode).toBe(201);
      const session = await server.app.inject({ method: "POST", url: "/api/sessions", headers, payload: { projectPath: project.json().project.path } });
      expect(session.statusCode).toBe(201);
      const state = await server.app.inject({ url: `/api/sessions/${session.json().session.id}/model-state`, headers });
      expect(state.statusCode).toBe(200);
      expect(state.json().models).toEqual([{ provider: model.provider, modelId: model.id, label: model.name }]);
    } finally {
      await server.close();
    }
  } finally {
    await upstream.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
