import type { AssistantEnd } from "../../shared/session.js";
import type { ChatEntryImage, ImageMimeType } from "../../shared/session.js";
import { imageBase64Bytes, IMAGE_MIME_TYPES } from "../../shared/images.js";

/** 助手消息里的工具调用块（pi `ToolCall` 的展示子集）。 */
export interface AssistantToolCall {
  id: string;
  name: string;
  arguments: unknown;
}

export interface AssistantContent {
  text: string;
  thinking: string;
  tools: AssistantToolCall[];
}

type UnknownRecord = Record<string, unknown>;

function record(value: unknown): UnknownRecord | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as UnknownRecord
    : null;
}

/**
 * 从助手消息的 content 读取正文、思考和工具调用。
 *
 * 实时 `message_end` 与历史 `get_entries` 共用这一份解析：正文与思考按块顺序拼接，
 * 工具调用按出现顺序保留 id/name/arguments，后续用 `toolCallId` 与结果关联。
 */
export function readAssistantContent(content: unknown): AssistantContent {
  if (typeof content === "string") return { text: content, thinking: "", tools: [] };
  if (!Array.isArray(content)) return { text: "", thinking: "", tools: [] };

  let text = "";
  let thinking = "";
  const tools: AssistantToolCall[] = [];
  for (const part of content) {
    const block = record(part);
    if (block === null) continue;
    if (typeof block.text === "string") text += block.text;
    if (typeof block.thinking === "string") thinking += block.thinking;
    if (block.type === "toolCall" && typeof block.id === "string") {
      tools.push({
        id: block.id,
        name: typeof block.name === "string" ? block.name : "",
        arguments: block.arguments,
      });
    }
  }
  return { text, thinking, tools };
}

/** 从 content 块里抽出图片元数据；不认识或不合法的块直接跳过。 */
export function readImageBlocks(content: unknown): ChatEntryImage[] {
  if (!Array.isArray(content)) return [];
  const images: ChatEntryImage[] = [];
  for (const part of content) {
    const block = record(part);
    if (block === null || block.type !== "image") continue;
    const mimeType = block.mimeType;
    const data = block.data;
    if (typeof mimeType !== "string" || typeof data !== "string") continue;
    if (!IMAGE_MIME_TYPES.includes(mimeType as ImageMimeType)) continue;
    images.push({ mimeType: mimeType as ImageMimeType, bytes: imageBase64Bytes(data) });
  }
  return images;
}

/**
 * 从 pi 的终止原因推断助手消息的结束方式。
 *
 * 只有终止原因明确时才下结论；缺少证据的旧记录只在以工具调用块结束时标记 `tool`，
 * 其余保持 `undefined`，让无法关联的正文继续作为普通回答展示。
 */
export function readAssistantEnd(stopReason: unknown, content: unknown): AssistantEnd | undefined {
  switch (stopReason) {
    case "toolUse":
      return "tool";
    case "aborted":
      return "aborted";
    case "error":
      return "error";
    case "stop":
    case "length":
      return "final";
  }
  if (!Array.isArray(content)) return undefined;
  const last = content.map(record).filter((block): block is UnknownRecord => block !== null).at(-1);
  return last?.type === "toolCall" ? "tool" : undefined;
}
