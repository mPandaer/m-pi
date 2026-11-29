const PROVIDER_ID_MAX_LENGTH = 64;

/**
 * 供应商名称 → 标识；与 `src/server/providers/schema.ts` 的
 * `slugifyProviderName` 保持一致（小写、非 `[a-z0-9._-]` 变 `-`、去首尾 `-`、截断 64）。
 */
export function slugifyProviderName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, PROVIDER_ID_MAX_LENGTH);
}
