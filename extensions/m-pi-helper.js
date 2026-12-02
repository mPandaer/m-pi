import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { createSubagentRoster } from "./subagent-roster.js";

const JOB_REFRESH_MS = 1000;
const JOBS_CHANGED_COALESCE_MS = 250;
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
      // 启动后的立即读取和后续刷新共用每个作业的 1 秒间隔。
      const nextJobReads = new Map();
      let jobRefreshTimer;
      let jobsChangedTimer;
      const readJob = (id, asyncDir) => {
        nextJobReads.set(id, performance.now() + JOB_REFRESH_MS);
        try {
          const payload = JSON.parse(readFileSync(join(asyncDir, "status.json"), "utf8"));
          if (roster.refreshJob(id, payload) === false) process.stderr.write(`[m-pi] 无效的后台作业 status.json（${id}）\n`);
        } catch {
          roster.refreshJob(id, null);
          process.stderr.write(`[m-pi] 无法读取后台作业 status.json（${id}）\n`);
        }
      };
      const refreshJobs = () => {
        clearTimeout(jobRefreshTimer);
        if (channel.sample !== sample) return;
        let nextRead = Infinity;
        for (const [id, asyncDir] of roster.jobDirectories()) {
          if (performance.now() >= nextJobReads.get(id)) readJob(id, asyncDir);
        }
        const activeIds = new Set();
        for (const [id] of roster.jobDirectories()) {
          activeIds.add(id);
          nextRead = Math.min(nextRead, nextJobReads.get(id));
        }
        for (const id of nextJobReads.keys()) if (!activeIds.has(id)) nextJobReads.delete(id);
        if (nextRead < Infinity) {
          jobRefreshTimer = setTimeout(() => {
            refreshJobs();
            channel.publish();
          }, Math.max(1, Math.ceil(nextRead - performance.now())));
          jobRefreshTimer.unref();
        }
      };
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
      const unsubscribeAsyncComplete = updateRoster("subagent:async-complete", (payload) => {
        roster.applyAsyncComplete(payload);
        refreshJobs();
      });
      const unsubscribeAsyncStarted = pi.events.on("subagent:async-started", (payload) => {
        if (channel.sample !== sample) return;
        try {
          if (roster.beginJob(payload)) {
            readJob(payload.id, payload.asyncDir);
            refreshJobs();
          }
        } catch {
          process.stderr.write("[m-pi] 无法处理 subagent:async-started\n");
        }
        // 捕捉两次定时采样之间启动并完成的异步任务。
        channel.report("busy");
      });
      const unsubscribeJobsChanged = pi.events.on("subagent:jobs-changed", () => {
        if (channel.sample !== sample || nextJobReads.size === 0 || jobsChangedTimer !== undefined) return;
        jobsChangedTimer = setTimeout(() => {
          jobsChangedTimer = undefined;
          if (channel.sample !== sample) return;
          refreshJobs();
          channel.publish();
        }, JOBS_CHANGED_COALESCE_MS);
        jobsChangedTimer.unref();
      });
      release = () => {
        unsubscribeLifecycle();
        unsubscribeChildStatus();
        unsubscribeAsyncComplete();
        unsubscribeAsyncStarted();
        unsubscribeJobsChanged();
        clearTimeout(jobRefreshTimer);
        clearTimeout(jobsChangedTimer);
        nextJobReads.clear();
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
