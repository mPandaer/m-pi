import type { Duplex } from "node:stream";
import { createJsonlDecoder, encodeJsonl } from "./jsonl.js";

type Status = "idle" | "busy" | "unknown";
const PROBE_TIMEOUT_MS = 500;

/** 每个 Pi 实例有独立通道。回复超时后，迟到的回复不能参与后续回收。 */
export class PiLiveness {
  idleSince: number | undefined;
  status: Status = "unknown";
  private sequence = 0;
  private pending?: { id: number; finish: (status: Status) => void };
  private closed = false;

  constructor(private readonly stream: Duplex, private readonly now: () => number) {
    stream.on("data", createJsonlDecoder((line) => {
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        this.observe("unknown");
        return;
      }
      const status = message?.version === 1 && (message.status === "idle" || message.status === "busy")
        ? message.status : "unknown";
      const id = message?.id;
      if (id === undefined) {
        this.observe(status);
      } else if (this.pending?.id === id) {
        this.pending?.finish(status);
      }
    }));
    stream.on("error", () => this.close());
    stream.on("end", () => this.close());
    stream.on("close", () => this.close());
  }

  private observe(status: Status): void {
    this.status = status;
    this.idleSince = status === "idle" ? this.idleSince ?? this.now() : undefined;
  }

  probe(): Promise<Status> {
    if (this.closed || this.pending !== undefined) return Promise.resolve("unknown");
    const id = ++this.sequence;
    return new Promise((resolve) => {
      const finish = (status: Status): void => {
        clearTimeout(timer);
        this.pending = undefined;
        this.observe(status);
        resolve(status);
      };
      const timer = setTimeout(() => finish("unknown"), PROBE_TIMEOUT_MS);
      this.pending = { id, finish };
      this.stream.write(encodeJsonl({ version: 1, id }), (error) => {
        if (error && this.pending?.id === id) finish("unknown");
      });
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.pending?.finish("unknown");
    this.observe("unknown");
    this.stream.destroy();
  }
}
