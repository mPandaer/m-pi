const MAX_AGENTS = 20;
const MAX_NAME_LENGTH = 40;
// PiLiveness 拒绝含超长 id 的整帧，不能截断用于匹配终态的 id。
const MAX_ID_LENGTH = 200;

const isNonEmptyString = (value) => typeof value === "string" && value.length > 0;
const isId = (value) => isNonEmptyString(value) && value.length <= MAX_ID_LENGTH;
const isOptionalString = (value) => value == null || typeof value === "string";
const isWorkflowJob = ({ mode, parentWorkflowRunId }) => mode === "workflow" || isNonEmptyString(parentWorkflowRunId);
const jobModes = new Set(["single", "chain", "parallel", "workflow"]);
const terminalJobStates = new Set(["complete", "failed", "partial", "paused", "stopped", "rejected"]);

export function createSubagentRoster(options = {}) {
  const now = options.now ?? Date.now;
  const entries = new Map();
  const jobs = new Map();
  // null 表示该次运行已结束：pi-subagents 可能随后从 events.jsonl 再转发 started。
  const workflowKeysByChildRunId = new Map();

  function upsert(id, agent, label, childRunId) {
    const previous = entries.get(id);
    const uncorrelated = childRunId !== undefined && childRunId !== id ? entries.get(childRunId) : undefined;
    if (uncorrelated) entries.delete(childRunId);
    const sameRun = previous?.childRunId === undefined || previous.childRunId === childRunId;
    entries.set(id, {
      info: { id, agent: agent.slice(0, MAX_NAME_LENGTH), ...(label == null ? {} : { label }) },
      startedAt: (sameRun ? previous?.startedAt : undefined) ?? uncorrelated?.startedAt ?? now(),
      childRunId,
    });
  }

  function finishWorkflowChild(childRunId, key) {
    if (childRunId !== undefined) workflowKeysByChildRunId.set(childRunId, null);
    const entry = entries.get(key);
    if (key !== undefined && (entry?.childRunId === undefined || entry.childRunId === childRunId)) entries.delete(key);
  }

  function applyLifecycle(payload) {
    if (payload === null || typeof payload !== "object") return;
    const { id, status, agent, description, parentWorkflowRunId, workflowKey } = payload;
    if (!isId(id) || !isOptionalString(agent) || !isOptionalString(description)) return;
    const knownKey = workflowKeysByChildRunId.get(id);
    if (knownKey === null) return;
    const key = knownKey ?? (isId(parentWorkflowRunId) && isNonEmptyString(workflowKey) ? `${parentWorkflowRunId}:${workflowKey}` : undefined);
    if (key !== undefined && !isId(key)) return;
    if (status === "started" && isNonEmptyString(agent)) {
      if (key !== undefined) workflowKeysByChildRunId.set(id, key);
      upsert(key ?? id, agent, description, key === undefined ? undefined : id);
    } else if (status === "completed" || status === "failed" || status === "aborted") {
      if (key === undefined) entries.delete(id);
      else finishWorkflowChild(id, key);
    }
  }

  function applyChildStatus(payload) {
    if (payload === null || typeof payload !== "object") return;
    const { runId, childId, status, agent, label, childRunId, workflowKey } = payload;
    // 普通作业也发停止公告，但这些步骤只由 status.json 投影。
    if (!isId(runId) || !isNonEmptyString(workflowKey) || !isNonEmptyString(childId) ||
      !isOptionalString(agent) || !isOptionalString(label)) return;
    const key = `${runId}:${workflowKey}`;
    if (!isId(key)) return;
    const actualRunId = isId(childRunId) ? childRunId : entries.get(key)?.childRunId;
    if (workflowKeysByChildRunId.get(actualRunId) === null) return;
    const name = agent?.trim() ? agent : label?.trim() ? label : childId;
    if ((status === "started" || status === "stopping") && isNonEmptyString(name)) {
      if (actualRunId !== undefined) workflowKeysByChildRunId.set(actualRunId, key);
      upsert(key, name, label, actualRunId);
    } else if (status === "stopped") {
      finishWorkflowChild(actualRunId, key);
    }
  }

  function applyAsyncComplete(payload) {
    if (payload === null || typeof payload !== "object") return;
    const { id, runId, parentWorkflowRunId } = payload;
    const childRunId = isId(runId) ? runId : id;
    if (!isId(childRunId)) return;
    endJob(childRunId);
    const key = workflowKeysByChildRunId.get(childRunId);
    if (key !== null && (key !== undefined || isId(parentWorkflowRunId))) finishWorkflowChild(childRunId, key);
  }

  function beginJob(payload) {
    if (payload === null || typeof payload !== "object") return false;
    const { id, asyncDir } = payload;
    if (!isId(id) || !isNonEmptyString(asyncDir) || isWorkflowJob(payload) || jobs.has(id)) return false;
    jobs.set(id, { asyncDir, entries: [] });
    return true;
  }

  function refreshJob(id, payload) {
    const job = jobs.get(id);
    if (!job) return;
    const previous = job.entries;
    job.entries = [];
    if (payload === null || typeof payload !== "object") return false;
    const { mode, state, steps, parentWorkflowRunId, nestedChildren } = payload;
    const terminal = terminalJobStates.has(state);
    if (!jobModes.has(mode) || (state !== "running" && state !== "queued" && !terminal)) return false;
    if (isWorkflowJob(payload) || terminal) {
      endJob(id);
      return;
    }
    if (!isOptionalString(parentWorkflowRunId) || !Array.isArray(steps) ||
      !steps.every((step) => isNonEmptyString(step?.agent) && typeof step.status === "string" && isOptionalString(step.label))) return false;

    const startedAtById = new Map(previous.map(({ info, startedAt }) => [info.id, startedAt]));
    const projected = new Map();
    const add = (entryId, agent, label) => {
      if (!isId(entryId) || projected.has(entryId)) return;
      projected.set(entryId, {
        info: { id: entryId, agent: agent.slice(0, MAX_NAME_LENGTH), ...(label == null ? {} : { label }) },
        startedAt: startedAtById.get(entryId) ?? now(),
      });
    };
    steps.forEach(({ agent, status, label }, index) => {
      if (status === "running") add(`${id}:${index}`, agent, label);
    });
    function addNested(children) {
      if (!Array.isArray(children)) return;
      for (const child of children) {
        if (child?.state === "running" && isId(child.id) && isNonEmptyString(child.agent)) {
          add(`${id}:nested:${child.id}`, child.agent);
        }
        addNested(child?.children);
      }
    }
    addNested(nestedChildren);
    job.entries = [...projected.values()];
  }

  function endJob(id) {
    jobs.delete(id);
  }

  return {
    applyLifecycle,
    applyChildStatus,
    applyAsyncComplete,
    beginJob,
    refreshJob,
    endJob,
    *jobDirectories() {
      for (const [id, job] of jobs) yield [id, job.asyncDir];
    },
    list: () => [...entries.values(), ...[...jobs.values()].flatMap((job) => job.entries)]
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(-MAX_AGENTS)
      .map(({ info }) => ({ ...info })),
    clear() {
      entries.clear();
      workflowKeysByChildRunId.clear();
      jobs.clear();
    },
  };
}
