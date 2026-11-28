// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { ProjectDialog } from "../../client/src/components/ProjectDialog.js";

afterEach(() => vi.restoreAllMocks());

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

it("输入绝对路径、勾选信任并提交", async () => {
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    json({ path: "/", parent: null, directories: [] }),
  );
  const onSubmit = vi.fn().mockResolvedValue(undefined);
  render(<ProjectDialog onSubmit={onSubmit} onCancel={() => {}} />);
  await userEvent.type(screen.getByLabelText("项目路径"), "/p/a");
  await userEvent.click(screen.getByLabelText(/信任并加载/));
  await userEvent.click(screen.getByRole("button", { name: "添加项目" }));
  expect(onSubmit).toHaveBeenCalledWith({ path: "/p/a", trustProject: true });
});

it("目录浏览器列出子目录并可逐级选择", async () => {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input);
    if (url.includes(encodeURIComponent("/p/a"))) {
      return json({ path: "/p/a", parent: "/p", directories: [] });
    }
    if (url.includes(encodeURIComponent("/p"))) {
      return json({ path: "/p", parent: "/", directories: [{ name: "a", path: "/p/a" }] });
    }
    return json({ path: "/", parent: null, directories: [{ name: "p", path: "/p" }] });
  });

  const onSubmit = vi.fn().mockResolvedValue(undefined);
  render(<ProjectDialog onSubmit={onSubmit} onCancel={() => {}} />);

  await userEvent.click(await screen.findByRole("button", { name: "p" }));
  await userEvent.click(await screen.findByRole("button", { name: "a" }));

  expect(screen.getByLabelText("项目路径")).toHaveValue("/p/a");
  await userEvent.click(screen.getByRole("button", { name: "添加项目" }));
  expect(onSubmit).toHaveBeenCalledWith({ path: "/p/a", trustProject: false });
});
