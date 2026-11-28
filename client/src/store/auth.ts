import { create } from "zustand";
import { ApiError, login, logout, me } from "../lib/api.js";
import { useSessionStore } from "./session.js";

export type AuthStatus = "loading" | "authenticated" | "anonymous";

interface AuthState {
  status: AuthStatus;
}

export const useAuthStore = create<AuthState>(() => ({ status: "loading" }));

function setStatus(status: AuthStatus): void {
  useAuthStore.setState({ status });
}

export async function bootstrapAuth(): Promise<void> {
  try {
    await me();
    setStatus("authenticated");
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      setStatus("anonymous");
      return;
    }
    // 网络错误按未登录处理，但保留可重试状态：用户可刷新或重新登录。
    console.warn("检查登录状态失败", error);
    setStatus("anonymous");
  }
}

export async function signIn(password: string): Promise<void> {
  await login(password);
  setStatus("authenticated");
}

export async function signOut(): Promise<void> {
  try {
    await logout();
  } finally {
    // 无论服务端是否成功响应，都先释放活动连接，避免单连接泄漏。
    useSessionStore.getState().disconnect();
    setStatus("anonymous");
  }
}
