import { useEffect, useState } from "react";
import { ApiError, api } from "../core/api.js";
import { ChevronRight, ICON_PROPS } from "../core/ui/icons.js";

export interface DirectoryEntry {
  name: string;
  path: string;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  directories: DirectoryEntry[];
}

export interface DirectoryPickerProps {
  path: string;
  onNavigate(path: string): void;
}

function breadcrumbs(path: string): { label: string; path: string }[] {
  const crumbs = [{ label: "/", path: "/" }];
  let accumulated = "";
  for (const segment of path.split("/").filter((part) => part.length > 0)) {
    accumulated += `/${segment}`;
    crumbs.push({ label: segment, path: accumulated });
  }
  return crumbs;
}

function errorMessage(error: unknown): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return "读取目录失败";
}

export function DirectoryPicker({ path, onNavigate }: DirectoryPickerProps) {
  const target = path.length > 0 ? path : "/";
  const [listing, setListing] = useState<DirectoryListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    api<DirectoryListing>("GET", `/api/fs/list?path=${encodeURIComponent(target)}`)
      .then((next) => {
        if (!cancelled) setListing(next);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setListing(null);
          setError(errorMessage(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [target]);

  const crumbs = breadcrumbs(listing?.path ?? target);

  return (
    <div className="space-y-2 rounded-md border border-neutral-800 bg-neutral-950 p-2">
      <div className="flex flex-wrap items-center gap-1 text-xs text-neutral-400">
        {crumbs.map((crumb, index) => (
          <span key={crumb.path} className="flex items-center gap-1">
            {index > 0 ? <span aria-hidden="true">/</span> : null}
            <button
              type="button"
              onClick={() => onNavigate(crumb.path)}
              aria-current={index === crumbs.length - 1 ? "true" : undefined}
              className="rounded px-1 py-0.5 hover:bg-neutral-800 hover:text-neutral-100"
            >
              {crumb.label}
            </button>
          </span>
        ))}
      </div>

      {listing?.parent ? (
        <button
          type="button"
          onClick={() => onNavigate(listing.parent as string)}
          className="rounded px-2 py-1 text-xs text-neutral-400 hover:bg-neutral-800 hover:text-neutral-100"
        >
          上一级
        </button>
      ) : null}

      {error ? (
        <p role="alert" className="px-1 text-xs text-red-400">
          {error}
        </p>
      ) : null}

      <ul className="max-h-40 space-y-0.5 overflow-y-auto">
        {listing?.directories.map((directory) => (
          <li key={directory.path}>
            <button
              type="button"
              onClick={() => onNavigate(directory.path)}
              className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-sm text-neutral-300 hover:bg-neutral-800 hover:text-neutral-100"
            >
              <span aria-hidden="true" className="flex shrink-0 items-center text-neutral-500">
                <ChevronRight {...ICON_PROPS} size={12} data-icon="folder" />
              </span>
              <span className="truncate">{directory.name}</span>
            </button>
          </li>
        ))}
        {!loading && !error && listing && listing.directories.length === 0 ? (
          <li className="px-2 py-1 text-xs text-neutral-500">没有子目录</li>
        ) : null}
      </ul>
    </div>
  );
}
