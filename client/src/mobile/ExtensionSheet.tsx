import { useEffect, useRef, useState } from "react";
import type { ExtensionRequest } from "@shared/session.js";
import type { ConnectionStatus } from "../core/socket.js";
import { useVisualViewport } from "./useVisualViewport.js";

const DEFAULT_TITLE: Record<ExtensionRequest["kind"], string> = {
  confirm: "需要确认",
  select: "请选择",
  input: "请输入",
  editor: "请编辑",
};

/** 连接未就绪时按钮仍可按（可重试）；这一行说明回答没有发出去。 */
const NOT_SENT_HINT = "未连接，回答未发送，请重试";

const CANCEL_BUTTON =
  "min-h-12 flex-1 rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-canvas)] text-[15px] text-[var(--mpi-strong)] active:bg-[var(--mpi-hover)] disabled:opacity-50";
const PRIMARY_BUTTON =
  "min-h-12 flex-1 rounded-lg bg-[var(--mpi-action)] text-[15px] font-semibold text-white active:bg-[#3c68bf] disabled:bg-[var(--mpi-raised)] disabled:text-[var(--mpi-muted)]";

export interface ExtensionSheetProps {
  requests: ExtensionRequest[];
  /** 返回 false 表示回答没有发出（连接未打开），sheet 保持可重试。 */
  onRespond(requestId: string, response: unknown): boolean | void;
  /** 当前连接状态；重连后若请求仍在，恢复回答按钮。 */
  connection?: ConnectionStatus;
}

/**
 * 扩展请求的底部 sheet：只渲染最早到达的一个，回答后等服务器推送新的队列再显示下一个。
 * 取消统一回 `null`（对应 pi 的 cancelled）。结构自下而上固定：操作区贴 sheet 底部，
 * 正文在自己的区域里滚动，说明文字超过两行也只滚自己。
 */
export function ExtensionSheet({ requests, onRespond, connection }: ExtensionSheetProps) {
  const current = requests[0];
  if (current === undefined) return null;
  // key 保证换到下一个请求时清空输入内容与「已回答」禁用状态。
  return (
    <ExtensionSheetBody
      key={current.requestId}
      request={current}
      onRespond={onRespond}
      connection={connection}
    />
  );
}

function ExtensionSheetBody({
  request,
  onRespond,
  connection,
}: {
  request: ExtensionRequest;
  onRespond(requestId: string, response: unknown): boolean | void;
  connection?: ConnectionStatus;
}) {
  const viewport = useVisualViewport();
  const [answered, setAnswered] = useState(false);
  const [notSent, setNotSent] = useState(false);
  const [text, setText] = useState(request.prefill ?? "");
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);
  // 回答只发一次：按钮禁用之外再用 ref 挡住同一次渲染内的连点。
  const answering = useRef(false);
  const respondRef = useRef<(response: unknown) => void>(() => undefined);

  const title = request.title ?? DEFAULT_TITLE[request.kind];
  const disconnected = connection !== undefined && connection !== "open";
  const hint = notSent || disconnected ? NOT_SENT_HINT : null;

  // 连接恢复后同一请求仍在，说明回答没有送达：解除禁用允许重试。
  useEffect(() => {
    if (connection !== "open") return;
    answering.current = false;
    setAnswered(false);
    setNotSent(false);
  }, [connection]);

  useEffect(() => {
    restoreFocus.current = document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;

    const sheet = sheetRef.current;
    if (sheet !== null) (initialFocus(sheet, request) ?? sheet).focus({ preventScroll: true });

    function onKeyDown(event: KeyboardEvent): void {
      // 中文输入法组合期间的 Esc 属于输入法。
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key === "Escape") {
        event.preventDefault();
        respondRef.current(null);
        return;
      }
      if (event.key !== "Tab") return;
      const list = focusable(sheetRef.current);
      const first = list[0];
      const last = list[list.length - 1];
      if (first === undefined || last === undefined) {
        // 回答后所有控件禁用，没有可聚焦项：焦点留在 sheet 容器上，Tab 不逃到背景页面。
        event.preventDefault();
        sheetRef.current?.focus({ preventScroll: true });
        return;
      }
      const active = document.activeElement;
      const inside = active instanceof HTMLElement && list.includes(active);
      if (event.shiftKey && (active === first || !inside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (active === last || !inside)) {
        event.preventDefault();
        first.focus();
      }
    }

    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      const target = restoreFocus.current;
      restoreFocus.current = null;
      if (target !== null && target.isConnected) target.focus({ preventScroll: true });
    };
    // 请求换了 key 就整块重挂，聚焦与 Esc 只需在挂载时登记一次。
  }, [request.requestId]);

  function respond(response: unknown): void {
    if (answering.current) return;
    if (onRespond(request.requestId, response) === false) {
      setNotSent(true);
      return;
    }
    answering.current = true;
    setNotSent(false);
    setAnswered(true);
  }

  // 回答后按钮全部禁用，浏览器会把焦点退回 body，Tab 随之逃出 sheet；收到容器上。
  useEffect(() => {
    if (answered) sheetRef.current?.focus({ preventScroll: true });
  }, [answered]);

  useEffect(() => {
    respondRef.current = respond;
  });

  const bodyClass =
    "min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 pb-2";
  const fieldClass =
    "mb-2 w-full rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-3 py-2 text-base text-[var(--mpi-strong)] outline-none placeholder:text-[var(--mpi-muted)] focus:border-[var(--mpi-focus)] disabled:opacity-50";

  return (
    <div
      data-testid="extension-sheet-viewport"
      style={{ top: `${viewport.offsetTop}px`, height: `${viewport.height}px` }}
      className="fixed inset-x-0 z-[60] flex flex-col justify-end"
    >
      <div
        data-testid="extension-sheet-backdrop"
        aria-hidden="true"
        onClick={() => respond(null)}
        className="absolute inset-0 bg-black/60"
      />
      <div
        ref={sheetRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        data-testid="extension-sheet"
        className="relative flex max-h-[85%] flex-col rounded-t-2xl border-t border-[var(--mpi-border)] bg-[var(--mpi-surface)] pb-[env(safe-area-inset-bottom)] outline-none"
      >
        <div aria-hidden="true" className="mx-auto my-2 h-1 w-9 shrink-0 rounded-full bg-[#55585e]" />
        <h2 className="shrink-0 px-4 pb-1 text-sm font-semibold text-[var(--mpi-strong)]">{title}</h2>

        {request.message === undefined || request.message === "" ? null : (
          <p
            data-testid="extension-sheet-message"
            className="max-h-10 shrink-0 overflow-y-auto whitespace-pre-wrap break-words px-4 pb-2 text-[13px] leading-5 text-[var(--mpi-muted)]"
          >
            {request.message}
          </p>
        )}

        <div data-testid="extension-sheet-body" className={bodyClass}>
          {request.kind === "select" ? (
            <div className="flex flex-col gap-2">
              {/* 手机上一击即答（controller 裁定），操作区只留「取消」，这行告诉用户没有二次确认。 */}
              <p className="px-1 text-xs text-[var(--mpi-muted)]">点选项即回答</p>
              {(request.options ?? []).map((option) => (
                <button
                  key={option}
                  type="button"
                  onClick={() => respond({ value: option })}
                  disabled={answered}
                  className="min-h-12 rounded-lg border border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-3 text-left text-[15px] text-[var(--mpi-strong)] active:bg-[var(--mpi-hover)] disabled:opacity-50"
                >
                  {option}
                </button>
              ))}
            </div>
          ) : null}

          {request.kind === "input" ? (
            <input
              aria-label="输入内容"
              value={text}
              placeholder={request.placeholder}
              onChange={(event) => setText(event.target.value)}
              onKeyDown={(event) => {
                // 单行输入回车即提交；组合输入中的回车属于输入法。
                if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
                event.preventDefault();
                respond({ value: text });
              }}
              disabled={answered}
              className={fieldClass}
            />
          ) : null}

          {request.kind === "editor" ? (
            <textarea
              aria-label="编辑内容"
              value={text}
              onChange={(event) => setText(event.target.value)}
              disabled={answered}
              className={`${fieldClass} min-h-40 resize-none font-mono leading-6`}
            />
          ) : null}
        </div>

        {hint === null ? null : (
          <p
            role={notSent ? "alert" : undefined}
            className="shrink-0 px-4 pb-1 text-xs text-[var(--mpi-warn)]"
          >
            {hint}
          </p>
        )}

        <div
          data-testid="extension-sheet-actions"
          className="sticky bottom-0 flex shrink-0 gap-2 border-t border-[var(--mpi-border)] bg-[var(--mpi-surface)] p-3"
        >
          <button type="button" onClick={() => respond(null)} disabled={answered} className={CANCEL_BUTTON}>
            取消
          </button>
          {request.kind === "confirm" ? (
            <button
              type="button"
              onClick={() => respond({ confirmed: true })}
              disabled={answered}
              className={PRIMARY_BUTTON}
            >
              确认
            </button>
          ) : null}
          {request.kind === "input" || request.kind === "editor" ? (
            <button
              type="button"
              onClick={() => respond({ value: text })}
              disabled={answered}
              className={PRIMARY_BUTTON}
            >
              提交
            </button>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function focusable(sheet: HTMLDivElement | null): HTMLElement[] {
  if (sheet === null) return [];
  return Array.from(sheet.querySelectorAll<HTMLElement>("button, input, textarea"))
    .filter((element) => !(element instanceof HTMLButtonElement && element.disabled)
      && !(element instanceof HTMLInputElement && element.disabled)
      && !(element instanceof HTMLTextAreaElement && element.disabled));
}

/**
 * 打开时落在第一个可操作元素上。文本框只在 `input` 自带 prefill 时自动聚焦；
 * 其余情况先落到按钮上，避免一打开就弹软键盘盖住 sheet。
 */
function initialFocus(sheet: HTMLDivElement, request: ExtensionRequest): HTMLElement | null {
  if (request.kind === "input" && request.prefill !== undefined && request.prefill !== "") {
    const input = sheet.querySelector<HTMLElement>("input");
    if (input !== null) return input;
  }
  return sheet.querySelector<HTMLElement>("button");
}
