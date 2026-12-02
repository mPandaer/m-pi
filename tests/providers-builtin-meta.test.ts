import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { BUILTIN_META, builtinForm, builtinMeta } from "../src/server/providers/builtin-meta.js";

const MANIFEST = ".manifest.json";

/** 本机 pi 安装目录下的内置供应商数据目录；没有 pi 安装时返回 undefined，契约测试跳过。 */
function realProviderDataDir(): string | undefined {
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
  const versionFile = join(agentDir, "install", "current-version");
  if (!existsSync(versionFile)) return undefined;
  const version = readFileSync(versionFile, "utf8").trim();
  // 版本必须是单个目录名，不能借此跳出发行目录。
  if (version === "" || version === "." || version === ".." || version.includes("/")) return undefined;
  const releaseDir = join(agentDir, "install", "releases", version);
  const candidates = [
    join(releaseDir, "node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data"),
    join(releaseDir, "dist", "providers", "data"),
  ];
  // 只看数据目录本身；缺 .manifest.json 时目录仍可能带有供应商文件，不能当成不存在。
  return candidates.find((dir) => statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true);
}

function bundledProviderIds(dataDir: string): string[] {
  return readdirSync(dataDir)
    .filter((file) => file !== MANIFEST && basename(file) === file && file.endsWith(".json"))
    .map((file) => basename(file, ".json"));
}

const providerDataDir = realProviderDataDir();

describe("内置供应商的认证形态", () => {
  it("只有 API Key 的供应商可直接写入 models.json", () => {
    expect(builtinForm(builtinMeta("opencode"))).toBe("configurable");
  });

  it("还需要第二个秘密的供应商为半自动", () => {
    expect(builtinForm(builtinMeta("cloudflare-workers-ai"))).toBe("semi-auto");
  });

  it("只支持订阅登录的供应商为只读", () => {
    expect(builtinForm(builtinMeta("github-copilot"))).toBe("read-only");
  });

  it("未知 id 回退为同名只读条目", () => {
    expect(builtinMeta("nope")).toEqual({ name: "nope", auth: [] });
    expect(builtinForm(builtinMeta("nope"))).toBe("read-only");
  });

  it("给出主 Key 的环境变量名", () => {
    expect(builtinMeta("opencode").env).toBe("OPENCODE_API_KEY");
  });
});

describe.skipIf(providerDataDir === undefined)("与 pi 安装目录的内置供应商清单一致", () => {
  it("pi 数据文件里的每个供应商都在表里", () => {
    const dataDir = providerDataDir;
    if (dataDir === undefined) throw new Error("契约测试不应在缺少 pi 目录时运行");
    const ids = bundledProviderIds(dataDir);
    expect(ids.length).toBeGreaterThan(0);
    expect(ids.filter((id) => !Object.hasOwn(BUILTIN_META, id))).toEqual([]);
  });
});
