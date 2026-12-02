// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { SubagentActivity } from "../../client/src/components/SubagentActivity.js";

const subagents = [
  { id: "a", agent: "explorer" },
  { id: "b", agent: "reviewer" },
];

it("空名单不渲染", () => {
  const { container } = render(<SubagentActivity subagents={[]} />);
  expect(container).toBeEmptyDOMElement();
});

it("渲染计数与两个名字", () => {
  render(<SubagentActivity subagents={subagents} />);
  expect(screen.getByTestId("subagent-activity")).toBeVisible();
  expect(screen.getByText("2 个运行中")).toBeVisible();
  expect(screen.getByText("explorer")).toHaveAttribute("title", "explorer");
  expect(screen.getByText("reviewer")).toHaveAttribute("title", "reviewer");
  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("有 aria 信息且 +N 可展开收起", async () => {
  const user = userEvent.setup();
  const roster = [...subagents, { id: "c", agent: "builder" }];
  const measureWidths = () => [40, 40, 40];
  const measureRect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      const width = this.dataset.testid === "subagent-activity" ? 125 : this.dataset.text ? 30 : 0;
      return new DOMRect(0, 0, width, 0);
    });

  try {
    render(<SubagentActivity subagents={roster} measureWidths={measureWidths} />);
    expect(screen.getByRole("status")).toHaveAccessibleName("3 个子代理运行中：explorer、reviewer、builder");
    // 两个名字能放下，但留出 +N 的空间后只剩一个。
    expect(screen.getByText("explorer")).toBeVisible();
    expect(screen.queryByText("reviewer")).not.toBeInTheDocument();
    expect(screen.queryByText("builder")).not.toBeInTheDocument();
    const expand = screen.getByRole("button", { name: "+2", expanded: false });

    await user.tab();
    expect(expand).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(screen.getByText("explorer")).toBeVisible();
    expect(screen.getByText("reviewer")).toBeVisible();
    expect(screen.getByText("builder")).toBeVisible();
    const collapse = screen.getByRole("button", { name: "收起", expanded: true });
    expect(collapse).toHaveFocus();

    await user.click(collapse);
    expect(screen.queryByText("reviewer")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "+2", expanded: false })).toHaveFocus();
  } finally {
    measureRect.mockRestore();
  }
});
