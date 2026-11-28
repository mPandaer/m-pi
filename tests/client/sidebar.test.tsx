// @vitest-environment jsdom
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { Sidebar } from "../../client/src/components/Sidebar.js";

const projects = [{ path: "/p/a", name: "a", trustProject: false, addedAt: "2026-01-01T00:00:00.000Z" }];
const sessions = [
  { id: "s1", sessionFile: "/s.jsonl", projectPath: "/p/a", title: "未读任务", createdAt: "", lastActivityAt: "2026-01-02T00:00:00.000Z", lastCompletedAt: "2026-01-02T00:00:00.000Z", lastReadAt: null, running: false, lastError: null, titleSyncPending: false },
  { id: "s2", sessionFile: "/t.jsonl", projectPath: "/p/a", title: "已读任务", createdAt: "", lastActivityAt: "2026-01-01T00:00:00.000Z", lastCompletedAt: "2026-01-02T00:00:00.000Z", lastReadAt: "2026-01-02T00:00:00.000Z", running: false, lastError: null, titleSyncPending: false },
];

it("按项目分组、未读加粗、显示项目未读数，点击选中会话", async () => {
  const onSelect = vi.fn();
  render(<Sidebar projects={projects} sessions={sessions} selectedId={null} collapsed={new Set()} onSelect={onSelect} onToggleProject={() => {}} onAddProject={() => {}} onNewSession={() => {}} />);
  expect(screen.getByText("a")).toBeInTheDocument();
  expect(screen.getByText("未读任务").className).toContain("font-semibold");
  expect(screen.getByLabelText("1 个未读")).toBeInTheDocument();
  await userEvent.click(screen.getByText("未读任务"));
  expect(onSelect).toHaveBeenCalledWith("s1");
});
