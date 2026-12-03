import { afterEach, expect, it, vi } from "vitest";
import { api, ApiError, login } from "../../client/src/core/api.js";

afterEach(() => vi.restoreAllMocks());

it("POST 带 JSON 与 same-origin Cookie，并解析错误", async () => {
  const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ error: { code: "invalid-credentials", message: "口令错误" } }), { status: 401, headers: { "content-type": "application/json" } }));
  await expect(login("bad")).rejects.toMatchObject({ status: 401, code: "invalid-credentials" });
  expect(fetchMock).toHaveBeenCalledWith("/api/login", expect.objectContaining({ method: "POST", credentials: "same-origin" }));
});

it("成功响应返回 JSON", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } }));
  await expect(api<{ ok: boolean }>("GET", "/api/me")).resolves.toEqual({ ok: true });
});
