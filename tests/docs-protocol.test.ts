import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("V2 会话协议文档标记已实现，AGENTS 记录协议形态", () => {
  const design = readFileSync(
    "docs/superpowers/specs/2026-11-29-m-pi-session-protocol-design.md",
    "utf8",
  );
  expect(design).toContain("状态：已实现");
  expect(design).not.toContain("状态：待批准");

  const agents = readFileSync("AGENTS.md", "utf8");
  expect(agents).toContain("Snapshot");
  expect(agents).toContain("Patch");
  expect(agents).toContain("2026-11-29-m-pi-session-protocol-design.md");
});
