import { useEffect, useMemo } from "react";
import { AppShell } from "./desktop/AppShell.js";
import { LoginPage } from "./desktop/LoginPage.js";
import { MobileShell } from "./mobile/MobileShell.js";
import { currentPlatform } from "./platform.js";
import { useAppHeight } from "./core/hooks/useAppHeight.js";
import { bootstrapAuth, signIn, useAuthStore } from "./core/store/auth.js";

export function App() {
  useAppHeight();
  const status = useAuthStore((state) => state.status);
  const platform = useMemo(() => currentPlatform(), []);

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
    return (
      <LoginPage
        onSubmit={signIn}
        onSuccess={() => undefined}
        {...(platform === "mobile" ? {
          autoFocus: false,
          frameClassName: "fixed inset-x-0 top-[var(--mpi-app-top,0px)] grid h-[var(--mpi-app-height,100dvh)] justify-items-center overflow-y-auto mpi-mobile-safe-area",
        } : {})}
      />
    );
  }

  return platform === "mobile" ? <MobileShell /> : <AppShell />;
}
