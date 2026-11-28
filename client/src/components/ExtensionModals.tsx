import { useState } from "react";
import type { ExtensionRequest } from "@shared/session.js";

const DEFAULT_TITLE: Record<ExtensionRequest["kind"], string> = {
  confirm: "需要确认",
  select: "请选择",
  input: "请输入",
  editor: "请编辑",
};

export interface ExtensionModalsProps {
  requests: ExtensionRequest[];
  onRespond(requestId: string, response: unknown): void;
}

/**
 * 扩展弹窗队列：只渲染最早到达的一个，回答后等服务器推送新的队列再显示下一个。
 * 取消统一回 `null`（对应 pi 的 cancelled）。
 */
export function ExtensionModals({ requests, onRespond }: ExtensionModalsProps) {
  const current = requests[0];
  if (current === undefined) return null;
  // key 保证换到下一个请求时清空输入内容与“已回答”禁用状态。
  return <ExtensionDialog key={current.requestId} request={current} onRespond={onRespond} />;
}

function ExtensionDialog({
  request,
  onRespond,
}: {
  request: ExtensionRequest;
  onRespond(requestId: string, response: unknown): void;
}) {
  const [answered, setAnswered] = useState(false);
  const [text, setText] = useState("");
  const title = request.title ?? DEFAULT_TITLE[request.kind];

  function respond(response: unknown): void {
    if (answered) return;
    setAnswered(true);
    onRespond(request.requestId, response);
  }

  const cancelButton = (
    <button
      type="button"
      onClick={() => respond(null)}
      disabled={answered}
      className="rounded-md px-3 py-2 text-sm text-neutral-400 transition hover:bg-neutral-800 hover:text-neutral-100 disabled:cursor-not-allowed disabled:opacity-50"
    >
      取消
    </button>
  );

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4">
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className="w-full max-w-md space-y-4 rounded-xl border border-neutral-800 bg-neutral-900 p-5 text-neutral-100 shadow-2xl"
      >
        <div className="space-y-1">
          <h2 className="text-base font-semibold tracking-tight">{title}</h2>
          {request.message ? (
            <p className="whitespace-pre-wrap break-words text-sm text-neutral-400">{request.message}</p>
          ) : null}
        </div>

        {request.kind === "confirm" ? (
          <div className="flex justify-end gap-2">
            {cancelButton}
            <button
              type="button"
              onClick={() => respond({ confirmed: true })}
              disabled={answered}
              className="rounded-md bg-neutral-100 px-3 py-2 text-sm font-medium text-neutral-950 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-50"
            >
              确认
            </button>
          </div>
        ) : null}

        {request.kind === "select" ? (
          <div className="space-y-2">
            <div className="flex flex-col gap-1">
              {(request.options ?? []).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => respond({ value: option })}
                  disabled={answered}
                  className="rounded-md border border-neutral-700 px-3 py-2 text-left text-sm text-neutral-200 transition hover:bg-neutral-800 disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {option}
                </button>
              ))}
            </div>
            <div className="flex justify-end">{cancelButton}</div>
          </div>
        ) : null}

        {request.kind === "input" ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              respond({ value: text });
            }}
            className="space-y-3"
          >
            <input
              aria-label="输入内容"
              value={text}
              onChange={(event) => setText(event.target.value)}
              disabled={answered}
              className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-neutral-500 disabled:opacity-50"
            />
            <div className="flex justify-end gap-2">
              {cancelButton}
              <button
                type="submit"
                disabled={answered}
                className="rounded-md bg-neutral-100 px-3 py-2 text-sm font-medium text-neutral-950 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                提交
              </button>
            </div>
          </form>
        ) : null}

        {request.kind === "editor" ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              respond({ value: text });
            }}
            className="space-y-3"
          >
            <textarea
              aria-label="编辑内容"
              value={text}
              onChange={(event) => setText(event.target.value)}
              disabled={answered}
              rows={8}
              className="w-full resize-y rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 font-mono text-sm text-neutral-100 outline-none focus:border-neutral-500 disabled:opacity-50"
            />
            <div className="flex justify-end gap-2">
              {cancelButton}
              <button
                type="submit"
                disabled={answered}
                className="rounded-md bg-neutral-100 px-3 py-2 text-sm font-medium text-neutral-950 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-50"
              >
                提交
              </button>
            </div>
          </form>
        ) : null}
      </div>
    </div>
  );
}
