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

it("项目箭头不进入可访问名称，且新建按钮不触发折叠", async () => {
  const project = { ...projects[0]!, name: "很长的项目名称".repeat(8) };
  const session = { ...sessions[0]!, title: "很长的会话标题".repeat(8) };
  const onToggleProject = vi.fn();
  const onNewSession = vi.fn();
  const user = userEvent.setup();
  render(<Sidebar projects={[project]} sessions={[session]} selectedId={session.id} collapsed={new Set()} onSelect={() => {}} onToggleProject={onToggleProject} onAddProject={() => {}} onNewSession={onNewSession} />);
  const toggle = screen.getByRole("button", { name: new RegExp(`^${project.name}`) });
  expect(toggle).toHaveAttribute("aria-expanded", "true");
  expect(toggle.querySelector("svg.mpi-disclosure")).toHaveAttribute("aria-hidden", "true");
  expect(screen.getByRole("button", { name: new RegExp(session.title) })).toHaveAttribute("aria-current", "true");
  await user.tab();
  expect(screen.getByRole("region", { name: "会话列表" })).toHaveFocus();
  await user.tab();
  expect(toggle).toHaveFocus();
  await user.keyboard("{Enter}");
  await user.click(screen.getByRole("button", { name: `在 ${project.name} 中新建会话` }));
  expect(onToggleProject).toHaveBeenCalledExactlyOnceWith(project.path);
  expect(onNewSession).toHaveBeenCalledExactlyOnceWith(project.path);
});
