import { useState, type FormEvent } from "react";
import { ApiError } from "../core/api.js";

export interface LoginPageProps {
  onSubmit(password: string): Promise<void>;
  onSuccess(): void;
  autoFocus?: boolean;
  frameClassName?: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "登录失败，请重试";
}

export function LoginPage({ onSubmit, onSuccess, autoFocus = true, frameClassName = "flex min-h-[var(--mpi-app-height,100dvh)] justify-center" }: LoginPageProps) {
  const [password, setPassword] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      await onSubmit(password);
      onSuccess();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setPending(false);
    }
  }

  return (
    <main className={`${frameClassName} items-center overscroll-none bg-neutral-950 p-6 text-neutral-100`}>
      <form
        onSubmit={handleSubmit}
        className="w-full max-w-sm space-y-5 rounded-xl border border-neutral-800 bg-neutral-900 p-8 shadow-lg"
      >
        <div className="space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight">m-pi</h1>
          <p className="text-sm text-neutral-400">请输入口令以访问控制台。</p>
        </div>

        <div className="space-y-2">
          <label htmlFor="login-password" className="block text-sm font-medium">
            口令
          </label>
          <input
            id="login-password"
            type="password"
            autoComplete="current-password"
            autoFocus={autoFocus}
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            disabled={pending}
            className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm outline-none focus:border-neutral-500 disabled:opacity-60"
          />
        </div>

        {error ? (
          <p role="alert" className="text-sm text-red-400">
            {error}
          </p>
        ) : null}

        <button
          type="submit"
          disabled={pending}
          className="w-full rounded-md bg-neutral-100 px-3 py-2 text-sm font-medium text-neutral-950 transition hover:bg-white disabled:cursor-not-allowed disabled:opacity-60"
        >
          {pending ? "登录中…" : "登录"}
        </button>
      </form>
    </main>
  );
}
