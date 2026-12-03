import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../api.js";
import { useAppStore } from "../store/app.js";
import { useSessionStore } from "../store/session.js";

export interface WorkspaceSession {
  /** 首次列表装载完成前为 true。 */
  loadingLists: boolean;
  /** 最近一次列表装载失败的原因；成功后清空。 */
  listError: string | null;
  /** 重新装载项目与会话；失败时只记录 `listError`，不抛出。 */
  reloadLists(): Promise<void>;
}

function listErrorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "操作失败，请重试";
}

/**
 * 工作区副作用：装载项目与会话列表、保持唯一 WebSocket 连接、订阅选中会话。
 * 桌面壳与手机壳共用，避免两份实现各自漏接其中一步。
 */
export function useWorkspaceSession(selectedSessionId: string | null): WorkspaceSession {
  const loadLists = useAppStore((state) => state.loadLists);
  const connect = useSessionStore((state) => state.connect);
  const disconnect = useSessionStore((state) => state.disconnect);
  const subscribe = useSessionStore((state) => state.subscribe);
  const [loadingLists, setLoadingLists] = useState(true);
  const [listError, setListError] = useState<string | null>(null);

  const reloadLists = useCallback(async (): Promise<void> => {
    setLoadingLists(true);
    try {
      await loadLists();
      setListError(null);
    } catch (error) {
      setListError(listErrorMessage(error));
    } finally {
      setLoadingLists(false);
    }
  }, [loadLists]);

  useEffect(() => {
    void reloadLists();
  }, [reloadLists]);

  useEffect(() => {
    connect();
    // 页面卸载（如退出登录）时释放单连接，避免留下无人查看的活动连接。
    return () => disconnect();
  }, [connect, disconnect]);

  useEffect(() => {
    if (selectedSessionId === null) return;
    subscribe(selectedSessionId);
  }, [selectedSessionId, subscribe]);

  return { loadingLists, listError, reloadLists };
}
