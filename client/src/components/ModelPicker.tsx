import { useEffect, useState } from "react";
import type { ModelOption, ModelState } from "@shared/session.js";
import { ApiError, fetchModelState } from "../lib/api.js";
import { useSessionStore } from "../store/session.js";

export interface ModelPickerProps {
  sessionId: string;
  onClose?(): void;
  /** 测试注入：读取 `GET /api/sessions/:id/model-state`。 */
  loadModelState?(sessionId: string): Promise<ModelState>;
  /** 写操作只走 WebSocket；缺省使用会话 store。 */
  onSetModel?(provider: string, modelId: string): void | Promise<void>;
  onSetThinkingLevel?(level: string): void | Promise<void>;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "模型状态操作失败";
}

function modelLabel(model: ModelOption): string {
  return model.label ?? `${model.provider}/${model.modelId}`;
}

function currentModelIndex(state: ModelState | null): string {
  if (state === null || state.current === null) return "";
  const index = state.models.findIndex(
    (model) => model.provider === state.current?.provider && model.modelId === state.current.modelId,
  );
  return index < 0 ? "" : String(index);
}

export function ModelPicker({
  sessionId,
  onClose,
  loadModelState,
  onSetModel,
  onSetThinkingLevel,
}: ModelPickerProps) {
  const [state, setState] = useState<ModelState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setState(null);
    setError(null);
    const load = loadModelState ?? fetchModelState;
    let request: Promise<ModelState>;
    try {
      request = Promise.resolve(load(sessionId));
    } catch (err) {
      setError(errorMessage(err));
      return;
    }
    request.then(
      (value) => {
        if (!cancelled) setState(value);
      },
      (err: unknown) => {
        if (!cancelled) setError(errorMessage(err));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [sessionId, loadModelState]);

  async function applyChange(work: () => void | Promise<void>): Promise<void> {
    setPending(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  function changeModel(value: string): void {
    const model = state?.models[Number(value)];
    if (model === undefined) return;
    void applyChange(async () => {
      if (onSetModel !== undefined) await onSetModel(model.provider, model.modelId);
      else useSessionStore.getState().setModel(sessionId, model.provider, model.modelId);
      // 成功后本地推进当前值，避免受控下拉框回弹到旧选择。
      setState((previous) => previous === null ? previous : { ...previous, current: model });
    });
  }

  function changeThinkingLevel(value: string): void {
    if (value === "") return;
    void applyChange(async () => {
      if (onSetThinkingLevel !== undefined) await onSetThinkingLevel(value);
      else useSessionStore.getState().setThinkingLevel(sessionId, value);
      setState((previous) => previous === null ? previous : { ...previous, currentThinkingLevel: value });
    });
  }

  const selectedModel = currentModelIndex(state);
  const selectedThinkingLevel = state?.currentThinkingLevel ?? "";
  const thinkingLevelMissing = state !== null
    && selectedThinkingLevel !== ""
    && !state.thinkingLevels.includes(selectedThinkingLevel);

  return (
    <div
      role="dialog"
      aria-label="模型与思考级别"
      className="w-full max-w-sm space-y-4 rounded-xl border border-neutral-800 bg-neutral-900 p-5 text-neutral-100 shadow-2xl"
    >
      <div className="flex items-start justify-between gap-3">
        <div>
          <h2 className="text-base font-semibold tracking-tight">模型与思考级别</h2>
          <p className="text-xs text-neutral-500">切换后下一轮对话生效，选择由 pi 保存在会话中。</p>
        </div>
        {onClose === undefined ? null : (
          <button
            type="button"
            aria-label="关闭模型选择器"
            onClick={onClose}
            className="rounded px-2 py-0.5 text-sm text-neutral-400 transition hover:bg-neutral-800 hover:text-neutral-100"
          >
            ×
          </button>
        )}
      </div>

      {error !== null ? (
        <p role="alert" className="text-sm text-red-400">
          {error}
        </p>
      ) : null}

      {state === null ? (
        error === null ? <p className="text-sm text-neutral-500">正在加载模型状态…</p> : null
      ) : (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <label htmlFor="model-picker-model" className="block text-sm font-medium">
              模型
            </label>
            <select
              id="model-picker-model"
              value={selectedModel}
              disabled={pending}
              onChange={(event) => changeModel(event.target.value)}
              className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm outline-none focus:border-neutral-500 disabled:opacity-60"
            >
              {selectedModel === "" ? <option value="">选择模型</option> : null}
              {state.models.map((model, index) => (
                <option key={`${model.provider}/${model.modelId}`} value={String(index)}>
                  {modelLabel(model)}
                </option>
              ))}
            </select>
            {state.models.length === 0 ? (
              <p className="text-xs text-neutral-500">没有可用模型</p>
            ) : null}
          </div>

          <div className="space-y-1.5">
            <label htmlFor="model-picker-thinking" className="block text-sm font-medium">
              思考级别
            </label>
            <select
              id="model-picker-thinking"
              value={selectedThinkingLevel}
              disabled={pending}
              onChange={(event) => changeThinkingLevel(event.target.value)}
              className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm outline-none focus:border-neutral-500 disabled:opacity-60"
            >
              {selectedThinkingLevel === "" || thinkingLevelMissing
                ? <option value="">选择思考级别</option>
                : null}
              {state.thinkingLevels.map((level) => (
                <option key={level} value={level}>
                  {level}
                </option>
              ))}
            </select>
            {state.thinkingLevels.length === 0 ? (
              <p className="text-xs text-neutral-500">没有可用思考级别</p>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}
