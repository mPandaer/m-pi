import type {
  CommandInfo,
  ExtensionRequest,
  SessionSnapshot,
  SessionStatus,
} from "./session.js";

export type ClientMessage =
  | { type: "subscribe"; sessionId: string }
  | { type: "unsubscribe" }
  | { type: "prompt"; sessionId: string; text: string }
  | { type: "abort"; sessionId: string }
  | { type: "runCommand"; sessionId: string; requestId: string; name: string; args?: string }
  | { type: "refreshCommands"; sessionId: string }
  | { type: "closeSession"; sessionId: string }
  | { type: "setModel"; sessionId: string; provider: string; modelId: string }
  | { type: "setThinkingLevel"; sessionId: string; level: string }
  | { type: "extensionResponse"; sessionId: string; requestId: string; response: unknown }
  | { type: "reconnectSession"; sessionId: string };

export type WsErrorCode =
  | "taken-over" | "unauthorized" | "forbidden-origin" | "invalid-message"
  | "session-not-found" | "session-running" | "session-busy"
  | "command-not-found" | "unsupported-command" | "internal";

export type ServerMessage =
  | ({ type: "snapshot" } & SessionSnapshot)
  | { type: "event"; sessionId: string; seq: number; event: { type: "view"; snapshot: SessionSnapshot } }
  | { type: "sessionUpdate"; sessionId: string; status: SessionStatus; needsAction: boolean; title: string; lastActivityAt: string; lastCompletedAt: string | null; lastReadAt: string | null; error: string | null }
  | { type: "commandsUpdate"; sessionId: string; commands: CommandInfo[] }
  | { type: "commandResult"; sessionId: string; requestId: string; ok: boolean; data?: unknown; error?: string }
  | { type: "extensionUpdate"; sessionId: string; pendingExtensions: ExtensionRequest[] }
  | { type: "error"; sessionId?: string; code: WsErrorCode; message: string }
  | { type: "sessionsChanged" };
