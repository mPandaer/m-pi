// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { ChatEntryView } from "../../client/src/components/ChatEntryView.js";

it("助手 Markdown 渲染表格与代码高亮，思考默认折叠", async () => {
  render(<ChatEntryView entry={{ id: "a", type: "assistant", text: "|a|b|\n|-|-|\n|1|2|", thinking: "先想" }} />);
  expect(await screen.findByRole("table")).toBeInTheDocument();
  expect(screen.queryByText("先想")).not.toBeVisible();
});

it("工具卡片按 toolCallId 显示名称与摘要，edit 用 diff 卡片", () => {
  render(<ChatEntryView entry={{ id: "t", type: "tool", text: "", toolCallId: "t1", toolName: "edit", details: { diff: "--- a\n+++ b\n-old\n+new" } }} />);
  expect(screen.getByText("edit")).toBeInTheDocument();
  expect(screen.getByText("-old")).toBeInTheDocument();
  expect(screen.getByText("+new")).toBeInTheDocument();
});

it("Markdown 不渲染原始 HTML，javascript: 链接被拒绝", () => {
  render(<ChatEntryView entry={{ id: "h", type: "assistant", text: '<script>alert(1)</script>[x](javascript:alert(1))' }} />);
  expect(screen.queryByText("alert(1)")).not.toBeInTheDocument();
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});
