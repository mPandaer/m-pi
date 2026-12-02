import { useEffect } from "react";
import { AppShell } from "./components/AppShell.js";
import { LoginPage } from "./components/LoginPage.js";
import { useAppHeight } from "./hooks/useAppHeight.js";
import { bootstrapAuth, signIn, useAuthStore } from "./store/auth.js";

export function App() {
  useAppHeight();
  const status = useAuthStore((state) => state.status);

  useEffect(() => {
    void bootstrapAuth();
  }, []);

  // 退出登录或停留在登录页时不保留会话未读计数。
  useEffect(() => {
    if (status === "authenticated") return;
    document.title = "m-pi";
  }, [status]);

  if (status === "loading") {
    return (
      <main aria-busy="true" className="flex min-h-[var(--mpi-app-height,100dvh)] items-center justify-center bg-neutral-950 text-neutral-400">
        正在验证登录状态…
      </main>
    );
  }

  if (status === "anonymous") {
    return <LoginPage onSubmit={signIn} onSuccess={() => undefined} />;
  }

  return <AppShell />;
}
