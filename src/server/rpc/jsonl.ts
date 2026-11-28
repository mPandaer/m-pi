/**
 * 严格 JSONL 分帧：只用 LF 分帧，行尾可选的 CR 去掉。
 * 不使用 node:readline，它会在 U+2028 / U+2029 处错误切分。
 */
export function createJsonlDecoder(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  let pending = Buffer.alloc(0);

  return (chunk: Buffer | string) => {
    const incoming = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    pending = pending.length === 0 ? Buffer.from(incoming) : Buffer.concat([pending, incoming]);

    for (;;) {
      const lf = pending.indexOf(0x0a);
      if (lf < 0) return;
      const line = pending.subarray(0, lf).toString("utf8");
      pending = pending.subarray(lf + 1);
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    }
  };
}

export function encodeJsonl(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}
