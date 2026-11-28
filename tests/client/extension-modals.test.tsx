// @vitest-environment jsdom
import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { ExtensionRequest } from "../../src/shared/session.js";
import { ExtensionModals } from "../../client/src/components/ExtensionModals.js";

const CONFIRM: ExtensionRequest = {
  requestId: "r1",
  kind: "confirm",
  title: "确认写入",
  message: "允许修改文件吗？",
};

const SELECT: ExtensionRequest = {
  requestId: "r2",
  kind: "select",
  title: "选择颜色",
  options: ["红色", "蓝色"],
};

it("按到达顺序排队，回答第一个后才显示第二个", () => {
  const onRespond = vi.fn();
  const requests = [CONFIRM, SELECT];
  const { rerender } = render(<ExtensionModals requests={requests} onRespond={onRespond} />);

  expect(screen.getByRole("dialog", { name: "确认写入" })).toBeInTheDocument();
  expect(screen.queryByRole("dialog", { name: "选择颜色" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "确认" }));
  expect(onRespond).toHaveBeenCalledWith("r1", { confirmed: true });

  rerender(<ExtensionModals requests={requests.slice(1)} onRespond={onRespond} />);
  expect(screen.getByRole("dialog", { name: "选择颜色" })).toBeInTheDocument();
});

it("confirm 回 { confirmed: true }，取消回 null", () => {
  const onRespond = vi.fn();
  const { unmount } = render(<ExtensionModals requests={[CONFIRM]} onRespond={onRespond} />);

  fireEvent.click(screen.getByRole("button", { name: "确认" }));
  expect(onRespond).toHaveBeenCalledWith("r1", { confirmed: true });
  unmount();

  const onCancel = vi.fn();
  render(<ExtensionModals requests={[CONFIRM]} onRespond={onCancel} />);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(onCancel).toHaveBeenCalledWith("r1", null);
});

it("select 选项回 { value }，取消回 null", () => {
  const onRespond = vi.fn();
  const { unmount } = render(<ExtensionModals requests={[SELECT]} onRespond={onRespond} />);

  fireEvent.click(screen.getByRole("button", { name: "蓝色" }));
  expect(onRespond).toHaveBeenCalledWith("r2", { value: "蓝色" });
  unmount();

  const onCancel = vi.fn();
  render(<ExtensionModals requests={[SELECT]} onRespond={onCancel} />);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(onCancel).toHaveBeenCalledWith("r2", null);
});

it("input 提交 { value }，取消回 null", () => {
  const request: ExtensionRequest = { requestId: "r3", kind: "input", title: "输入名称", message: "新名称" };
  const onRespond = vi.fn();
  const { unmount } = render(<ExtensionModals requests={[request]} onRespond={onRespond} />);

  fireEvent.change(screen.getByLabelText("输入内容"), { target: { value: "模块重构" } });
  fireEvent.click(screen.getByRole("button", { name: "提交" }));
  expect(onRespond).toHaveBeenCalledWith("r3", { value: "模块重构" });
  unmount();

  const onCancel = vi.fn();
  render(<ExtensionModals requests={[request]} onRespond={onCancel} />);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(onCancel).toHaveBeenCalledWith("r3", null);
});

it("editor 提交多行 { value }，取消回 null", () => {
  const request: ExtensionRequest = { requestId: "r4", kind: "editor", title: "编辑说明" };
  const onRespond = vi.fn();
  const { unmount } = render(<ExtensionModals requests={[request]} onRespond={onRespond} />);

  fireEvent.change(screen.getByLabelText("编辑内容"), { target: { value: "第一行\n第二行" } });
  fireEvent.click(screen.getByRole("button", { name: "提交" }));
  expect(onRespond).toHaveBeenCalledWith("r4", { value: "第一行\n第二行" });
  unmount();

  const onCancel = vi.fn();
  render(<ExtensionModals requests={[request]} onRespond={onCancel} />);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  expect(onCancel).toHaveBeenCalledWith("r4", null);
});

it("回答后禁用，队列更新前不会重复回传", () => {
  const onRespond = vi.fn();
  render(<ExtensionModals requests={[CONFIRM]} onRespond={onRespond} />);

  const confirm = screen.getByRole("button", { name: "确认" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);

  expect(onRespond).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("button", { name: "确认" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "取消" })).toBeDisabled();
});

it("队列为空时不渲染", () => {
  const { container } = render(<ExtensionModals requests={[]} onRespond={() => {}} />);
  expect(container).toBeEmptyDOMElement();
});

it("回答未被接受时保持可重试并提示未发送", () => {
  const onRespond = vi.fn(() => false);
  render(<ExtensionModals requests={[CONFIRM]} onRespond={onRespond} />);

  const confirm = screen.getByRole("button", { name: "确认" });
  fireEvent.click(confirm);

  expect(onRespond).toHaveBeenCalledWith("r1", { confirmed: true });
  expect(confirm).not.toBeDisabled();
  expect(screen.getByText(/未连接，回答未发送/)).toBeInTheDocument();

  fireEvent.click(confirm);
  expect(onRespond).toHaveBeenCalledTimes(2);
});

it("重连后同一请求仍在时恢复可回答", () => {
  const onRespond = vi.fn(() => true);
  const { rerender } = render(
    <ExtensionModals requests={[CONFIRM]} onRespond={onRespond} connection="open" />,
  );

  fireEvent.click(screen.getByRole("button", { name: "确认" }));
  expect(screen.getByRole("button", { name: "确认" })).toBeDisabled();

  rerender(<ExtensionModals requests={[CONFIRM]} onRespond={onRespond} connection="reconnecting" />);
  rerender(<ExtensionModals requests={[CONFIRM]} onRespond={onRespond} connection="open" />);

  expect(screen.getByRole("button", { name: "确认" })).not.toBeDisabled();
});
