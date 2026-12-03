import type {
  CommandInfo,
  ExtensionRequest,
  ImageInput,
  ModelState,
  PatchOp,
  SessionSnapshot,
  SessionStatus,
} from "./session.js";

export const PROTOCOL_VERSION = 3;

export type ProtocolVersion = typeof PROTOCOL_VERSION;

export type InvalidateReason =
  | "queue-overflow"
  | "view-rebuilt"
  | "no-view"
  | "process-closed";

/** `prompt` 的发送方式：`auto` 按会话状态决定，`queue` 只排队，`direct` 只直发。 */
export type PromptSendMode = "auto" | "queue" | "direct";

export type ClientMessage =
  | { type: "hello"; protocolVersion: number }
  | { type: "subscribe"; sessionId: string; knownRevision?: number }
  | { type: "unsubscribe" }
  | { type: "watch"; sessions: Array<{ sessionId: string; revision?: number }> }
  | { type: "resync"; sessionId: string; knownRevision?: number; token?: number }
  | { type: "entry.sync"; sessionId: string; id: string }
  | { type: "prompt"; sessionId: string; text: string; clientMessageId?: string; images?: ImageInput[]; send?: PromptSendMode }
  | { type: "queue.withdraw"; sessionId: string; entryId: string; requestId: string; recoverOnly?: boolean }
  | { type: "queue.promote"; sessionId: string; entryId: string; requestId: string }
  | { type: "abort"; sessionId: string }
  | { type: "runCommand"; sessionId: string; requestId: string; name: string; args?: string }
  | { type: "refreshCommands"; sessionId: string }
  | { type: "closeSession"; sessionId: string }
  | { type: "setModel"; sessionId: string; provider: string; modelId: string; requestId?: string }
  | { type: "setThinkingLevel"; sessionId: string; level: string; requestId?: string }
  | { type: "extensionResponse"; sessionId: string; requestId: string; response: unknown }
  | { type: "reconnectSession"; sessionId: string };

export type WsErrorCode =
  | "taken-over" | "unauthorized" | "forbidden-origin" | "invalid-message"
  | "session-not-found" | "session-running" | "session-busy"
  | "command-not-found" | "unsupported-command" | "protocol-mismatch" | "internal";

export interface PatchFrame {
  type: "patch";
  protocolVersion: ProtocolVersion;
  sessionId: string;
  baseRevision: number;
  revision: number;
  ops: PatchOp[];
}

export type ServerMessage =
  | { type: "hello"; protocolVersion: ProtocolVersion }
  | ({ type: "snapshot"; protocolVersion: ProtocolVersion } & SessionSnapshot)
  | PatchFrame
  | { type: "subscribed"; sessionId: string; revision: number }
  | {
    type: "session.invalidate";
    sessionId: string;
    reason: InvalidateReason;
    /** 视图重建的失效编号：客户端把它带回 `resync`，回复与失效一一对应。 */
    token?: number;
  }
  | { type: "sessionUpdate"; sessionId: string; status: SessionStatus; needsAction: boolean; title: string; lastActivityAt: string; lastCompletedAt: string | null; lastReadAt: string | null; error: string | null }
  | { type: "commandResult"; sessionId: string; requestId: string; ok: boolean; data?: unknown; error?: string }
  | { type: "modelState"; sessionId: string; requestId?: string; state: ModelState }
  | { type: "error"; sessionId?: string; requestId?: string; code: WsErrorCode; message: string }
  | { type: "sessionsChanged" };
