const MAX_AGENTS = 20;
const MAX_NAME_LENGTH = 40;
// PiLiveness 拒绝含超长 id 的整帧，不能截断用于匹配终态的 id。
const MAX_ID_LENGTH = 200;

const isNonEmptyString = (value) => typeof value === "string" && value.length > 0;
const isOptionalString = (value) => value == null || typeof value === "string";

export function createSubagentRoster(options = {}) {
  const now = options.now ?? Date.now;
  const entries = new Map();

  function upsert(id, agent, label) {
    entries.set(id, {
      info: { id, agent: agent.slice(0, MAX_NAME_LENGTH), ...(label == null ? {} : { label }) },
      startedAt: entries.get(id)?.startedAt ?? now(),
    });
  }

  function applyLifecycle(payload) {
    if (payload === null || typeof payload !== "object") return;
    const { id, status, agent, description } = payload;
    if (!isNonEmptyString(id) || id.length > MAX_ID_LENGTH || !isOptionalString(agent) || !isOptionalString(description)) return;
    if (status === "started" && isNonEmptyString(agent)) {
      upsert(id, agent, description);
    } else if (status === "completed" || status === "failed" || status === "aborted") {
      entries.delete(id);
    }
  }

  function applyChildStatus(payload) {
    if (payload === null || typeof payload !== "object") return;
    const { runId, childId, status, agent, label } = payload;
    if (!isNonEmptyString(runId) || !isNonEmptyString(childId) || !isOptionalString(agent) || !isOptionalString(label)) return;
    const id = `${runId}:${childId}`;
    if (id.length > MAX_ID_LENGTH) return;
    const name = label ?? agent ?? childId;
    if ((status === "started" || status === "stopping") && isNonEmptyString(name)) {
      upsert(id, name, label);
    } else if (status === "stopped") {
      entries.delete(id);
    }
  }

  return {
    applyLifecycle,
    applyChildStatus,
    beginJob() {},
    refreshJob() {},
    endJob() {},
    list: () => [...entries.values()]
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(-MAX_AGENTS)
      .map(({ info }) => ({ ...info })),
    clear: () => entries.clear(),
  };
}
