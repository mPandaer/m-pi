import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import type { SessionStatus } from "@shared/session.js";

const DRAFT_PREFIX = "m-pi:draft:";
const MAX_TEXTAREA_HEIGHT = 208;

function draftKey(sessionId: string): string {
  return `${DRAFT_PREFIX}${sessionId}`;
}

function readDraft(sessionId: string): string {
  if (typeof localStorage === "undefined") return "";
  return localStorage.getItem(draftKey(sessionId)) ?? "";
}

function writeDraft(sessionId: string, value: string): void {
  if (typeof localStorage === "undefined") return;
  const key = draftKey(sessionId);
  if (value === "") localStorage.removeItem(key);
  else localStorage.setItem(key, value);
}

export interface ComposerProps {
  sessionId: string;
  status: SessionStatus;
  onSend(text: string): void;
  onStop(): void;
}

export function Composer({ sessionId, status, onSend, onStop }: ComposerProps) {
  const [text, setText] = useState(() => readDraft(sessionId));
  const composingRef = useRef(false);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const running = status === "running";

  // 切换会话时恢复该会话的草稿，并丢弃上一个会话的组合状态。
  useEffect(() => {
    composingRef.current = false;
    setText(readDraft(sessionId));
  }, [sessionId]);

  // auto-grow：先归零再按内容高度撑开，超过上限后由 overflow-y 滚动。
  useLayoutEffect(() => {
    const element = textareaRef.current;
    if (element === null) return;
    element.style.height = "auto";
    element.style.height = `${Math.min(element.scrollHeight, MAX_TEXTAREA_HEIGHT)}px`;
  }, [text]);

  function updateText(value: string): void {
    setText(value);
    writeDraft(sessionId, value);
  }

  function send(): void {
    if (running) return;
    if (text.trim() === "") return;
    const value = text;
    onSend(value);
    updateText("");
    textareaRef.current?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (composingRef.current || event.nativeEvent.isComposing) return;
    event.preventDefault();
    if (running) return;
    send();
  }

  return (
    <div className="border-t border-neutral-800 bg-neutral-950/80 p-3">
      <div className="rounded-lg border border-neutral-700 bg-neutral-900 transition focus-within:border-neutral-500">
        <textarea
          ref={textareaRef}
          value={text}
          rows={1}
          readOnly={running}
          aria-label="输入消息"
          placeholder="输入消息…（Enter 发送，Shift+Enter 换行）"
          onChange={(event) => updateText(event.target.value)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={() => {
            composingRef.current = false;
          }}
          onKeyDown={handleKeyDown}
          className="block max-h-52 w-full resize-none overflow-y-auto bg-transparent px-3 py-2 text-sm text-neutral-100 outline-none placeholder:text-neutral-600 read-only:text-neutral-400"
        />
        <div className="flex items-center justify-between gap-2 px-2 pb-2">
          <span className="truncate text-xs text-neutral-600">Enter 发送 · Shift+Enter 换行</span>
          <div className="flex shrink-0 items-center gap-2">
            {/* 模型与思考级别由 Task 8 接入。 */}
            <span data-testid="composer-model" className="text-xs text-neutral-500" />
            {running ? (
              <button
                type="button"
                aria-label="停止"
                onClick={onStop}
                className="rounded-md border border-red-800 bg-red-950/60 px-3 py-1 text-xs font-medium text-red-200 transition hover:bg-red-900"
              >
                停止
              </button>
            ) : (
              <button
                type="button"
                aria-label="发送"
                onClick={send}
                disabled={text.trim() === ""}
                className="rounded-md bg-neutral-200 px-3 py-1 text-xs font-medium text-neutral-900 transition hover:bg-white disabled:cursor-not-allowed disabled:bg-neutral-700 disabled:text-neutral-400"
              >
                发送
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
