/**
 * 工具结果的规范字段（与 pi 的 tool_execution_end result 对齐）。
 * - bash: { command, stdout?, output?, stderr?, exitCode?, durationMs? }
 * - write: { path?, content? }
 * 假 pi 场景把这些对象原样放进 tool_execution_end.result，用来固定服务端透传
 * 与前端渲染之间的字段契约。真实字段由 plan 05 的 real-pi 冒烟确认。
 */
export const TOOL_RESULT_FIXTURES = {
  bash: {
    command: "npm test",
    stdout: "tests passed",
    stderr: "deprecation warning",
    exitCode: 1,
    durationMs: 1234,
  },
  write: {
    path: "/home/me/projects/x/a.ts",
    content: "export const a = 1;",
  },
} as const;

export const toolResultScenario = {
  version: "1.6.0",
  state: { sessionFile: "/tmp/tool-results.jsonl", leafId: null },
  entries: [],
  steps: [{
    match: "prompt",
    response: { disposition: "accepted" },
    events: [
      { type: "tool_execution_start", toolCallId: "bash-1", toolName: "bash" },
      {
        type: "tool_execution_end",
        toolCallId: "bash-1",
        toolName: "bash",
        result: TOOL_RESULT_FIXTURES.bash,
      },
      { type: "tool_execution_start", toolCallId: "write-1", toolName: "write" },
      {
        type: "tool_execution_end",
        toolCallId: "write-1",
        toolName: "write",
        result: TOOL_RESULT_FIXTURES.write,
      },
    ],
  }],
};
