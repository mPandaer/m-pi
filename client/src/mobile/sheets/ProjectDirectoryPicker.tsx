import { useEffect, useState } from "react";
import { api } from "../../core/api.js";
import { ArrowUp, ICON_PROPS } from "../../core/ui/icons.js";

interface DirectoryListing {
  path: string;
  parent: string | null;
  directories: { name: string; path: string }[];
}

export function ProjectDirectoryPicker({ path, onNavigate }: { path: string; onNavigate(path: string): void }) {
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const target = path.trim() || "/";

  useEffect(() => {
    let cancelled = false;
    setListing(null);
    setError(null);
    void api<DirectoryListing>("GET", `/api/fs/list?path=${encodeURIComponent(target)}`).then(
      (next) => { if (!cancelled) setListing(next); },
      (cause: unknown) => {
        if (!cancelled) setError(cause instanceof Error ? cause.message : "读取目录失败");
      },
    );
    return () => { cancelled = true; };
  }, [target]);

  return (
    <div aria-label="浏览服务器目录" className="rounded-lg border border-[var(--mpi-border)] px-2 text-sm">
      {error === null ? null : <p className="py-2 text-[var(--mpi-muted)]">{error}</p>}
      {listing === null ? null : (
        <>
          <p className="break-all py-2 text-xs text-[var(--mpi-muted)]">{listing.path}</p>
          {listing.parent === null ? null : (
            <button type="button" className="flex min-h-11 w-full items-center gap-1 text-left text-[var(--mpi-focus)]" onClick={() => onNavigate(listing.parent!)}>
              <ArrowUp {...ICON_PROPS} data-icon="parent" />
              上一级
            </button>
          )}
          {listing.directories.map((directory) => (
            <button key={directory.path} type="button" onClick={() => onNavigate(directory.path)}
              className="flex min-h-11 w-full items-center border-t border-[var(--mpi-border)] text-left active:bg-[var(--mpi-hover)]">
              <span className="truncate">{directory.name}</span>
            </button>
          ))}
          {listing.directories.length === 0 ? <p className="pb-2 text-xs text-[var(--mpi-muted)]">没有子目录</p> : null}
        </>
      )}
    </div>
  );
}
