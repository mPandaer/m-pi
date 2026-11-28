// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { LoginPage } from "../../client/src/components/LoginPage.js";

it("口令错误显示中文提示，成功后回调", async () => {
  const onLogin = vi.fn();
  const submit = vi.fn().mockRejectedValueOnce(new Error("口令错误")).mockResolvedValueOnce(undefined);
  render(<LoginPage onSubmit={submit} onSuccess={onLogin} />);
  await userEvent.type(screen.getByLabelText("口令"), "bad");
  await userEvent.click(screen.getByRole("button", { name: "登录" }));
  expect(await screen.findByText("口令错误")).toBeInTheDocument();
  await userEvent.click(screen.getByRole("button", { name: "登录" }));
  expect(onLogin).toHaveBeenCalled();
});
