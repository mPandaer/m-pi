import { useEffect, useLayoutEffect, useRef } from "react";
import type { SessionSummary } from "@shared/types.js";
import { ApiError } from "../api.js";
import { useAppStore } from "../store/app.js";
import { useSessionStore } from "../store/session.js";

function messageOf(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "操作失败，请重试";
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function newSessionFrom(data: unknown): SessionSummary | null {
  const record = asRecord(data);
  const session = record === null ? null : asRecord(record.session);
  if (session === null) return null;
  return typeof session.id === "string"
    && typeof session.projectPath === "string"
    && typeof session.title === "string"
    ? session as unknown as SessionSummary
    : null;
}

function exportUrlFrom(data: unknown): string | null {
  const url = asRecord(data)?.url;
  return typeof url === "string" && url !== "" ? url : null;
}

function copyTextFrom(data: unknown): string {
  const text = asRecord(data)?.text;
  return typeof text === "string" ? text : "";
}

function commandNamesFrom(data: unknown): string[] {
  const commands = asRecord(data)?.commands;
  if (!Array.isArray(commands)) return [];
  return commands.flatMap((item) => {
    const name = asRecord(item)?.name;
    return typeof name === "string" ? [name] : [];
  });
}

function formatSessionStats(data: unknown): string {
  if (data === undefined || data === null) return "会话统计：无数据";
  try {
    return `会话统计：\n${JSON.stringify(data, null, 2)}`;
  } catch {
    return "会话统计：无法显示";
  }
}

/** 复制文本：优先 Clipboard API，失败时退回隐藏 textarea + execCommand。 */
async function copyToClipboard(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== "undefined" && navigator.clipboard !== undefined) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 继续尝试兼容方案。
  }

  try {
    if (typeof document === "undefined") return false;
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const copied = typeof document.execCommand === "function" && document.execCommand("copy");
    document.body.removeChild(textarea);
    return copied;
  } catch {
    return false;
  }
}

export interface CommandResultsHandlers {
  /** `/new` 返回的新会话：调用方放进列表并选中。 */
  onNewSession(session: SessionSummary): void;
  /** 命令结果提示；桌面显示在横幅里，手机显示在输入区。 */
  onNotice(notice: string): void;
}

/**
 * 把 `commandResult` 还原成界面动作：/new、/export、/copy、/help、/session、/resume。
 * 桌面 `AppShell` 与手机 `MobileShell` 共用；展示方式由回调决定。
 */
export function useCommandResults({ onNewSession, onNotice }: CommandResultsHandlers): void {
  const commandResult = useSessionStore((state) => state.commandResult);
  const clearCommandResult = useSessionStore((state) => state.clearCommandResult);

  // 回调通常每次渲染都换新引用，不能进 effect 依赖，否则同一个结果会被重复处理。
  const handlers = useRef<CommandResultsHandlers>({ onNewSession, onNotice });
  useLayoutEffect(() => {
    handlers.current = { onNewSession, onNotice };
  }, [onNewSession, onNotice]);

  useEffect(() => {
    if (commandResult === null) return;
    const result = commandResult;
    clearCommandResult();
    const current = handlers.current;

    void (async () => {
      if (!result.ok) {
        current.onNotice(result.error ?? "命令执行失败");
        return;
      }

      switch (result.name) {
        case "/new": {
          try {
            await useAppStore.getState().loadLists();
          } catch (err) {
            current.onNotice(messageOf(err));
            return;
          }
          const session = newSessionFrom(result.data);
          if (session !== null) current.onNewSession(session);
          current.onNotice("已新建会话");
          return;
        }
        case "/export": {
          const url = exportUrlFrom(result.data);
          if (url === null) {
            current.onNotice("导出链接无效");
            return;
          }
          window.open(url, "_blank", "noopener,noreferrer");
          return;
        }
        case "/copy": {
          const copied = await copyToClipboard(copyTextFrom(result.data));
          current.onNotice(copied ? "已复制最近回复" : "复制失败，请手动选择");
          return;
        }
        case "/help": {
          const names = commandNamesFrom(result.data);
          current.onNotice(names.length > 0 ? `可用命令：${names.join(" ")}` : "没有可用命令");
          return;
        }
        case "/session": {
          current.onNotice(formatSessionStats(result.data));
          return;
        }
        case "/resume": {
          try {
            await useAppStore.getState().loadLists();
          } catch (err) {
            current.onNotice(messageOf(err));
            return;
          }
          current.onNotice("会话列表已刷新");
          return;
        }
        default:
          return;
      }
    })();
  }, [commandResult, clearCommandResult]);
}
