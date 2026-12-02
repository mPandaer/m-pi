import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import type { ModelCost } from "../../shared/providers.js";
import { createVoteAccumulator, SOURCE_FIELDS, type CatalogLookup, type CatalogModel, type VoteAccumulator } from "./catalog.js";
import { normalizeModelId } from "./normalize.js";

export interface PiCatalogModel extends CatalogModel {
  id: string;
  name?: string;
  api: string;
  baseUrl?: string;
  thinkingLevels?: string[];
  thinkingLevelMap?: Record<string, string | null>;
}

export interface PiCatalogProvider { id: string; fromStore: boolean; models: PiCatalogModel[] }
export type PiCatalogLoad =
  | { available: true; generatedAt?: string; storeCheckedAt?: string;
      providers: PiCatalogProvider[]; lookup(modelId: string): CatalogLookup }
  | { available: false; reason: string };
export interface PiCatalogOptions { piAgentDir: string; piInstallDir?: string; piPath?: string }

const PI_AI = "@earendil-works/pi-ai";
const PROVIDER_DATA = "dist/providers/data";
const MANIFEST = ".manifest.json";
const STORE = "models-store.json";

const cache = new Map<string, {
  manifestPath: string;
  manifestMtimeMs: number;
  bundledMtimes: Map<string, number>;
  storePath: string;
  storeMtimeMs: number | undefined;
  load: Extract<PiCatalogLoad, { available: true }>;
}>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readObject(path: string): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (isRecord(raw)) return raw;
  } catch {
    // 以文件名报告错误，不回显文件内容。
  }
  throw new Error(`无法读取或解析 pi 目录文件 ${basename(path)}`);
}

function expandHome(path: string): string {
  if (path === "~") return homedir();
  return path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

function providerDataDir(installDir: string): string {
  const releaseDataDir = join(installDir, "node_modules", PI_AI, PROVIDER_DATA);
  return existsSync(join(releaseDataDir, MANIFEST)) ? releaseDataDir : join(installDir, PROVIDER_DATA);
}

function hasManifest(dir: string): boolean {
  return existsSync(join(providerDataDir(dir), MANIFEST));
}

function realPiPath(piPath: string): string | undefined {
  const paths = piPath.includes("/") || piPath === "~"
    ? [expandHome(piPath)]
    : (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, piPath));
  for (const path of paths) {
    try {
      return realpathSync(path);
    } catch {
      // PATH 中可能有失效的符号链接。
    }
  }
  return undefined;
}

function* ancestors(dir: string): Generator<string> {
  for (;;) {
    yield dir;
    const parent = dirname(dir);
    if (parent === dir) return;
    dir = parent;
  }
}

function releaseFromCurrentVersion(installRoot: string): string | undefined {
  try {
    const version = readFileSync(join(installRoot, "current-version"), "utf8").trim();
    // 版本必须与 pi shim 一样是单个目录名。
    if (version !== "." && version !== ".." && /^[\w.+-]+$/.test(version)) {
      const release = join(installRoot, "releases", version);
      if (hasManifest(release)) return release;
    }
  } catch {
    // 不是有效的托管安装，继续尝试别处。
  }
  return undefined;
}

function releaseFromManagedInstall(installRoot: string): string | undefined {
  try {
    const { entrypoint } = readObject(join(installRoot, "managed-install.json"));
    if (isRecord(entrypoint) && typeof entrypoint.path === "string" && entrypoint.path !== "") {
      const entryPath = realpathSync(resolve(installRoot, expandHome(entrypoint.path)));
      for (const dir of ancestors(dirname(entryPath))) {
        if (hasManifest(dir)) return dir;
      }
    }
  } catch {
    // 入口不存在或指向 shim 时由 current-version 定位发行目录。
  }
  return releaseFromCurrentVersion(installRoot);
}

function resolvePiAiPackage(entryPath: string): string | null {
  const requireFromPi = createRequire(entryPath);
  try {
    const dir = dirname(requireFromPi.resolve(`${PI_AI}/package.json`));
    return hasManifest(dir) ? dir : null;
  } catch {
    // pi-ai 1.7 未导出 package.json；仍按同样的 Node 模块搜索路径查找包目录。
    for (const modules of requireFromPi.resolve.paths(PI_AI) ?? []) {
      const packageDir = join(modules, PI_AI);
      if (hasManifest(packageDir)) return realpathSync(packageDir);
    }
    return null;
  }
}

export function resolvePiInstallDir(options: PiCatalogOptions): string | null {
  try {
    if (options.piInstallDir !== undefined && options.piInstallDir !== "") {
      const explicit = resolve(expandHome(options.piInstallDir));
      if (hasManifest(explicit)) return explicit;
      const release = releaseFromManagedInstall(explicit);
      if (release !== undefined) return release;
    }
    const agentDir = resolve(options.piAgentDir);
    for (const installRoot of [join(dirname(agentDir), "install"), join(agentDir, "install")]) {
      const release = releaseFromManagedInstall(installRoot);
      if (release !== undefined) return release;
    }
    const entryPath = options.piPath === undefined ? undefined : realPiPath(options.piPath);
    if (entryPath === undefined) return null;
    for (const dir of ancestors(dirname(entryPath))) {
      const release = releaseFromCurrentVersion(join(dir, "install"));
      if (release !== undefined) return release;
    }
    return resolvePiAiPackage(entryPath);
  } catch {
    return null;
  }
}

function readCost(raw: unknown): ModelCost | undefined {
  if (!isRecord(raw)) return undefined;
  const { input, output, cacheRead, cacheWrite } = raw;
  if (typeof input !== "number" || typeof output !== "number"
    || typeof cacheRead !== "number" || typeof cacheWrite !== "number"
    || ![input, output, cacheRead, cacheWrite].every((value) => Number.isFinite(value) && value >= 0)) return undefined;
  return { input, output, cacheRead, cacheWrite };
}

function readModel(raw: unknown, filename: string, api?: string): PiCatalogModel | undefined {
  // 非聊天类型与损坏的模型行分别处理，不能把后者当作正常过滤。
  const invalidRow = () => new Error(`pi 目录文件 ${filename} 的模型条目格式无效`);
  if (!isRecord(raw)) throw invalidRow();
  if (raw.type !== undefined) {
    if (typeof raw.type !== "string" || raw.type.trim() === "") throw invalidRow();
    if (raw.type !== "chat") return undefined;
  }
  const modelApi = api ?? raw.api;
  if (typeof raw.id !== "string" || raw.id.trim() === "" || typeof modelApi !== "string" || modelApi.trim() === ""
    || (raw.api !== undefined && (typeof raw.api !== "string" || raw.api.trim() === ""))) throw invalidRow();
  const model: PiCatalogModel = { id: raw.id, api: modelApi };
  if (typeof raw.name === "string") model.name = raw.name;
  if (typeof raw.baseUrl === "string") model.baseUrl = raw.baseUrl;
  if (typeof raw.contextWindow === "number" && Number.isInteger(raw.contextWindow) && raw.contextWindow > 0) {
    model.contextWindow = raw.contextWindow;
  }
  if (typeof raw.maxTokens === "number" && Number.isInteger(raw.maxTokens) && raw.maxTokens > 0) {
    model.maxTokens = raw.maxTokens;
  }
  if (typeof raw.reasoning === "boolean") model.reasoning = raw.reasoning;
  if (Array.isArray(raw.input)) {
    const input = raw.input.filter((value): value is "text" | "image" => value === "text" || value === "image");
    if (input.length > 0) model.input = input;
  }
  const cost = readCost(raw.cost);
  if (cost !== undefined) model.cost = cost;
  if (isRecord(raw.thinkingLevelMap)) {
    const entries = Object.entries(raw.thinkingLevelMap)
      .filter((entry): entry is [string, string | null] => entry[1] === null || typeof entry[1] === "string");
    model.thinkingLevelMap = Object.fromEntries(entries);
    model.thinkingLevels = entries.filter(([, effort]) => effort !== null).map(([level]) => level);
  }
  return model;
}

function readBundledProviders(
  dataDir: string,
  manifest: Record<string, unknown>,
  bundledFiles: Iterable<string>,
): Map<string, PiCatalogProvider> {
  const filenames = new Set(bundledFiles);
  // 清单列出的文件丢失时不能悄悄展示不完整的目录。
  if (isRecord(manifest.files)) {
    for (const filename of Object.keys(manifest.files).filter(isProviderFile)) filenames.add(filename);
  }
  const providers = new Map<string, PiCatalogProvider>();
  for (const filename of [...filenames].sort()) {
    const id = basename(filename, ".json");
    const models: PiCatalogModel[] = [];
    for (const [api, rows] of Object.entries(readObject(join(dataDir, filename)))) {
      if (!isRecord(rows)) throw new Error(`pi 目录文件 ${filename} 的模型列表格式无效`);
      for (const [key, raw] of Object.entries(rows)) {
        if (!key.startsWith("chat:")) continue;
        const model = readModel(raw, filename, api);
        if (model !== undefined) models.push(model);
      }
    }
    providers.set(id, { id, fromStore: false, models });
  }
  return providers;
}

function isProviderFile(filename: string): boolean {
  return filename !== MANIFEST && basename(filename) === filename && filename.endsWith(".json");
}

function bundledFileMtimes(dataDir: string): Map<string, number> {
  const files = new Map<string, number>();
  for (const filename of readdirSync(dataDir).filter(isProviderFile)) {
    const stat = statSync(join(dataDir, filename), { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`无法读取 pi 目录文件 ${filename}`);
    files.set(filename, stat.mtimeMs);
  }
  return files;
}

function mergeStore(providers: Map<string, PiCatalogProvider>, storePath: string): string | undefined {
  let storeCheckedAt: number | undefined;
  for (const [id, entry] of Object.entries(readObject(storePath))) {
    if (!isRecord(entry) || !Array.isArray(entry.models)) throw new Error(`pi 更新目录 ${STORE} 的模型列表格式无效`);
    const storeModels: PiCatalogModel[] = [];
    for (const raw of entry.models) {
      const model = readModel(raw, STORE);
      if (model !== undefined) storeModels.push(model);
    }
    // 同一供应商的同一原始 id 整条替换，避免将旧数据计作冲突票。
    const replaced = new Set(storeModels.map((model) => model.id));
    const bundled = providers.get(id)?.models.filter((model) => !replaced.has(model.id)) ?? [];
    providers.set(id, { id, fromStore: true, models: [...bundled, ...storeModels] });

    const checkedAt = typeof entry.checkedAt === "number" || typeof entry.checkedAt === "string"
      ? new Date(entry.checkedAt).getTime() : Number.NaN;
    if (Number.isFinite(checkedAt) && (storeCheckedAt === undefined || checkedAt > storeCheckedAt)) {
      storeCheckedAt = checkedAt;
    }
  }
  return storeCheckedAt === undefined ? undefined : new Date(storeCheckedAt).toISOString();
}

function buildIndex(providers: PiCatalogProvider[]): Map<string, CatalogLookup> {
  const votesById = new Map<string, VoteAccumulator>();
  for (const { id: providerId, models } of providers) {
    for (const model of models) {
      const { key } = normalizeModelId(model.id);
      let votes = votesById.get(key);
      if (votes === undefined) {
        votes = createVoteAccumulator();
        votesById.set(key, votes);
      }
      for (const field of SOURCE_FIELDS) votes.add(field, providerId, model[field]);
    }
  }
  return new Map([...votesById].map(([key, votes]) => [key, votes.finish()]));
}

function readCatalog(manifestPath: string, bundledFiles: Iterable<string>, storePath?: string): PiCatalogLoad {
  const manifest = readObject(manifestPath);
  if (manifest.schemaVersion !== 6 && manifest.schemaVersion !== 7) {
    const version = typeof manifest.schemaVersion === "number" ? ` ${manifest.schemaVersion}` : "（缺失或无效）";
    return { available: false, reason: `不支持的 pi 目录清单版本${version}` };
  }
  const providersById = readBundledProviders(dirname(manifestPath), manifest, bundledFiles);
  const storeCheckedAt = storePath === undefined ? undefined : mergeStore(providersById, storePath);
  const providers = [...providersById.values()];
  const index = buildIndex(providers);
  return {
    available: true,
    ...(typeof manifest.generatedAt === "string" ? { generatedAt: manifest.generatedAt } : {}),
    ...(storeCheckedAt === undefined ? {} : { storeCheckedAt }),
    providers,
    lookup(modelId) {
      return index.get(normalizeModelId(modelId).key) ?? { values: {}, ambiguous: false, ambiguousFields: [] };
    },
  };
}

export function loadPiCatalog(options: PiCatalogOptions): PiCatalogLoad {
  const resolved = resolvePiInstallDir(options);
  if (resolved === null) return { available: false, reason: "未找到包含内置目录的 pi 安装目录" };
  let installDir = resolved;
  try {
    installDir = realpathSync(resolved);
    const dataDir = providerDataDir(installDir);
    const manifestPath = join(dataDir, MANIFEST);
    const agentStorePath = resolve(options.piAgentDir, STORE);
    const manifestMtimeMs = statSync(manifestPath).mtimeMs;
    const storeMtimeMs = statSync(agentStorePath, { throwIfNoEntry: false })?.mtimeMs;
    const storePath = storeMtimeMs === undefined ? agentStorePath : realpathSync(agentStorePath);
    const bundledMtimes = bundledFileMtimes(dataDir);
    const cached = cache.get(installDir);
    if (cached !== undefined
        && cached.manifestPath === manifestPath && cached.manifestMtimeMs === manifestMtimeMs
        && cached.storePath === storePath && cached.storeMtimeMs === storeMtimeMs
        && cached.bundledMtimes.size === bundledMtimes.size
        && [...bundledMtimes].every(([file, mtime]) => cached.bundledMtimes.get(file) === mtime)) {
      return cached.load;
    }
    cache.delete(installDir);
    const load = readCatalog(manifestPath, bundledMtimes.keys(), storeMtimeMs === undefined ? undefined : agentStorePath);
    if (load.available) cache.set(installDir, { manifestPath, manifestMtimeMs, bundledMtimes, storePath, storeMtimeMs, load });
    return load;
  } catch (error) {
    cache.delete(installDir);
    return { available: false, reason: `pi 内置目录不可用：${error instanceof Error ? error.message : "读取失败"}` };
  }
}
