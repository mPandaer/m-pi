import { useState, type FormEvent } from "react";
import { ApiError } from "../core/api.js";
import { DirectoryPicker } from "./DirectoryPicker.js";

export interface ProjectDialogSubmit {
  path: string;
  trustProject: boolean;
  name?: string;
}

export interface ProjectDialogProps {
  initial?: { path: string; name: string; trustProject: boolean };
  onSubmit(input: ProjectDialogSubmit): void | Promise<void>;
  onCancel(): void;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "操作失败，请重试";
}

export function ProjectDialog({ initial, onSubmit, onCancel }: ProjectDialogProps) {
  const editing = initial !== undefined;
  const [path, setPath] = useState(initial?.path ?? "");
  const [name, setName] = useState(initial?.name ?? "");
  const [trustProject, setTrustProject] = useState(initial?.trustProject ?? false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (pending) return;

    const trimmedPath = path.trim();
    const trimmedName = name.trim();
    if (!editing && trimmedPath.length === 0) {
      setError("请输入项目绝对路径");
      return;
    }
    if (editing && trimmedName.length === 0) {
      setError("项目名称不能为空");
      return;
    }

    setPending(true);
    setError(null);
    try {
      await onSubmit(
        editing
          ? { path: trimmedPath, trustProject, name: trimmedName }
          : { path: trimmedPath, trustProject },
      );
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex items-center justify-center bg-black/60 p-4">
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-lg space-y-4 rounded-xl border border-neutral-800 bg-neutral-900 p-6 text-neutral-100 shadow-2xl"
      >
        <h2 className="text-lg font-semibold tracking-tight">
          {editing ? "项目设置" : "添加项目"}
        </h2>

        <div className="space-y-1.5">
          <label htmlFor="project-path" className="block text-sm font-medium">
            项目路径
          </label>
          <input
            id="project-path"
            type="text"
            value={path}
            readOnly={editing}
            onChange={(event) => setPath(event.target.value)}
            placeholder="/home/me/projects/example"
            disabled={pending}
            className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm outline-none focus:border-neutral-500 disabled:opacity-60 read-only:text-neutral-400"
          />
          {editing ? null : (
            <DirectoryPicker path={path} onNavigate={setPath} />
          )}
        </div>

        {editing ? (
          <div className="space-y-1.5">
            <label htmlFor="project-name" className="block text-sm font-medium">
              项目名称
            </label>
            <input
              id="project-name"
              type="text"
              value={name}
              onChange={(event) => setName(event.target.value)}
              disabled={pending}
              className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm outline-none focus:border-neutral-500 disabled:opacity-60"
            />
          </div>
        ) : null}

        <div className="space-y-1">
          <label htmlFor="project-trust" className="flex items-start gap-2 text-sm">
            <input
              id="project-trust"
              type="checkbox"
              checked={trustProject}
              onChange={(event) => setTrustProject(event.target.checked)}
              disabled={pending}
              className="mt-0.5"
            />
            <span>信任并加载该项目的 .pi 配置、技能与扩展</span>
          </label>
          <p className="pl-6 text-xs text-neutral-500">
            默认不信任。项目里的 AGENTS.md、CLAUDE.md 等上下文文件无论是否信任都会加载。
            信任设置只影响之后启动的会话；已在运行的会话保持启动时的信任状态。
          </p>
        </div>

        {error ? (
          <p role="alert" className="text-sm text-red-400">
            {error}
          </p>
        ) : null}

        <div className="flex justify-end gap-2">
          <button
            type="button"
            onClick={onCancel}
            disabled={pending}
            className="rounded-md px-3 py-2 text-sm text-neutral-400 transition hover:bg-neutral-800 hover:text-neutral-100 disabled:opacity-60"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={pending}
            className="rounded-md bg-neutral-100 px-3 py-2 text-sm font-medium text-neutral-950 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-60"
          >
            {editing ? "保存" : "添加项目"}
          </button>
        </div>
      </form>
    </div>
  );
}
