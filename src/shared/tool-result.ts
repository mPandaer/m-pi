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

export function readToolResult(entry: ChatEntry) {
  const { result, partialResult, arguments: args, ...fields } = toolResultFields(entry.details);
  const data = { ...fields, ...unpack(result) };
  const code = data.exitCode ?? data.exit_code ?? data.code ?? data.status;
  const number = typeof code === "string" && code.trim() !== "" ? Number(code) : code;
  const exitCode = typeof number === "number" && Number.isFinite(number) ? number : undefined;
  const isError = fields.isError === true || data.isError === true;
  return {
    data,
    args: toolResultFields(args ?? fields.args ?? fields.input),
    progress: unpack(partialResult),
    exitCode,
    failed: entry.toolPhase === "finished" && (isError || (exitCode !== undefined && exitCode !== 0)),
  };
}
