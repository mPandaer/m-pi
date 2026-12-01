import type { ChatEntry } from "./session.js";

type Fields = Record<string, unknown>;

export function toolResultFields(value: unknown): Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Fields : {};
}

function unpack(value: unknown): Fields {
  if (typeof value === "string" || Array.isArray(value)) return { content: value };
  const { details, ...fields } = toolResultFields(value);
  return { ...toolResultFields(details), ...fields };
}

function numericCode(code: unknown): number | undefined {
  const number = typeof code === "string" && code.trim() !== "" ? Number(code) : code;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

export function readToolResult(entry: ChatEntry) {
  const { result, partialResult, arguments: args, ...fields } = toolResultFields(entry.details);
  const data = { ...fields, ...unpack(result) };
  const explicitCode = data.exitCode ?? data.exit_code;
  const failureCode = numericCode(explicitCode);
  // 卡片兼容旧别名，失败判定只接受明确的退出码或 isError。
  const exitCode = numericCode(explicitCode ?? data.code ?? data.status);
  const isError = fields.isError === true || data.isError === true;
  return {
    data,
    args: toolResultFields(args ?? fields.args ?? fields.input),
    progress: unpack(partialResult),
    exitCode,
    failed: entry.toolPhase === "finished" && (isError || (failureCode !== undefined && failureCode !== 0)),
  };
}
