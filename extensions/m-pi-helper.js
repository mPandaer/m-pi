import { Socket } from "node:net";
import { createSubagentRoster } from "./subagent-roster.js";

const registryKey = Symbol.for("@agegr/pi-web/session-liveness/v1");
const channelKey = Symbol.for("m-pi/session-liveness-channel/v1");

// /reload 换扩展实例，但同一个进程只能接管一次 fd 3。
function livenessChannel() {
  if (globalThis[channelKey] !== undefined) return globalThis[channelKey];
  let socket;
  try {
    // Socket 会拒绝不存在、类型不支持或无法接管的 FD。
    socket = new Socket({ fd: 3 });
  } catch (error) {
    process.stderr.write(`[m-pi] 忽略 M_PI_LIVENESS_FD：FD 3 不可用（${error.message}）\n`);
    globalThis[channelKey] = null;
    return null;
  }
  const channel = { sample: undefined, roster: undefined, publish: undefined, report: undefined };
  const send = (frame) => {
    if (socket.writable) socket.write(JSON.stringify(frame) + "\n");
  };
  let lastKey;
  channel.report = (status) => {
    const agents = channel.roster?.list() ?? [];
    const frame = { version: 1, status, agents };
    const key = status + JSON.stringify(agents);
    if (key !== lastKey) {
      lastKey = key;
      send(frame);
    }
    return frame;
  };
  channel.publish = () => channel.report(channel.sample?.() ?? "unknown");
  let pending = "";
  socket.setEncoding("utf8").on("data", (chunk) => {
    pending += chunk;
    const lines = pending.split("\n");
    pending = lines.pop();
    for (const line of lines) {
      try {
        const { version, id } = JSON.parse(line);
        if (version === 1 && Number.isSafeInteger(id)) send({ ...channel.publish(), id });
      } catch {
        // 私有通道的非法请求不参与回收。
      }
    }
  });
  socket.on("error", () => socket.destroy());
  socket.unref();
  const timer = setInterval(channel.publish, 1000);
  timer.unref();
  socket.once("close", () => clearInterval(timer));
  globalThis[channelKey] = channel;
  return channel;
}

export default function (pi) {
  const channel = process.env.M_PI_LIVENESS_FD === "3" ? livenessChannel() : null;
  if (channel) {
    const providers = new Set();
    globalThis[registryKey] = {
      version: 1,
      register(provider) {
        providers.add(provider);
        return () => providers.delete(provider);
      },
    };

    let release;
    pi.on("session_start", (_event, ctx) => {
      if (ctx.mode !== "rpc") return;
      const sample = () => {
        try {
          if (!ctx.isIdle() || ctx.hasPendingMessages()) return "busy";
          const sessionId = ctx.sessionManager.getSessionId();
          const sessionFile = ctx.sessionManager.getSessionFile();
          let hasSubagentsProvider = false;
          for (const provider of providers) {
            if (provider.sessionId !== sessionId && !(sessionFile && provider.sessionFile === sessionFile)) continue;
            const active = provider.isActive();
            if (active === true) return "busy";
            if (active !== false) return "unknown";
            if (provider.name === "pi-subagents") hasSubagentsProvider = true;
          }
          // 已加载 pi-subagents 但尚未注册状态时，保留该会话。
          if (!hasSubagentsProvider && pi.getAllTools().some(({ name }) => name === "subagent" || name === "subagents_enable")) {
            return "unknown";
          }
          return "idle";
        } catch {
          return "unknown";
        }
      };
      const roster = createSubagentRoster();
      channel.sample = sample;
      channel.roster = roster;
      setImmediate(channel.publish);
      const updateRoster = (event, apply) => pi.events.on(event, (payload) => {
        if (channel.sample !== sample) return;
        try {
          apply(payload);
        } catch {
          process.stderr.write(`[m-pi] 无法处理 ${event}\n`);
        }
        channel.publish();
      });
      const unsubscribeLifecycle = updateRoster("task:subagent:lifecycle", roster.applyLifecycle);
      const unsubscribeChildStatus = updateRoster("subagent:child-status", roster.applyChildStatus);
      const unsubscribeAsyncComplete = updateRoster("subagent:async-complete", roster.applyAsyncComplete);
      // 捕捉两次定时采样之间启动并完成的异步任务。
      const unsubscribeAsyncStarted = pi.events.on("subagent:async-started", () => {
        if (channel.sample === sample) channel.report("busy");
      });
      release = () => {
        unsubscribeLifecycle();
        unsubscribeChildStatus();
        unsubscribeAsyncComplete();
        unsubscribeAsyncStarted();
        roster.clear();
        if (channel.sample !== sample) return;
        channel.sample = undefined;
        channel.roster = undefined;
        channel.publish();
      };
    });
    pi.on("session_shutdown", () => release?.());
  }

  pi.registerCommand("m-pi:reload", {
    description: "Reload pi resources (m-pi)",
    handler: async (_args, ctx) => {
      await ctx.reload();
    },
  });
}
