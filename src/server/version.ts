export const MIN_NODE_VERSION = "22.19.0";

export class UnsupportedNodeError extends Error {
  constructor(version: string) {
    super(`Node.js 版本过低：当前 ${version}，最低要求 ${MIN_NODE_VERSION}`);
    this.name = "UnsupportedNodeError";
  }
}

export function assertNodeVersion(version = process.versions.node): void {
  const actual = (version.split("-", 1)[0] ?? "")
    .split(".")
    .slice(0, 3)
    .map(Number);
  const minimum = MIN_NODE_VERSION.split(".").map(Number);

  for (const [index, min] of minimum.entries()) {
    const value = actual[index] ?? 0;
    if (value > min) return;
    if (value < min) throw new UnsupportedNodeError(version);
  }
}
