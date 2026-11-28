import { useEffect } from "react";
import { LoginPage } from "./components/LoginPage.js";
import { bootstrapAuth, signIn, useAuthStore } from "./store/auth.js";

export function App() {
  const status = useAuthStore((state) => state.status);

  useEffect(() => {
    void bootstrapAuth();
  }, []);

  if (status === "loading") {
    return (
      <main aria-busy="true" className="flex min-h-screen items-center justify-center bg-neutral-950 text-neutral-400">
        正在验证登录状态…
      </main>
    );
  }

  if (status === "anonymous") {
    return <LoginPage onSubmit={signIn} onSuccess={() => undefined} />;
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-neutral-950 text-neutral-100">
      登录成功，主界面待实现。
    </main>
  );
}
