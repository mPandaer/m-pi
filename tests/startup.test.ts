import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { runSetPassword } from "../src/server/cli/index.js";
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
