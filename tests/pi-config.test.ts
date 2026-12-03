import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  countForeignProviders, MAX_MODELS_FILE_BYTES, piModelsPath, readPiProviderNames,
} from "../src/server/pi-config.js";

let agentDir: string;

beforeEach(() => {
  agentDir = mkdtempSync(join(tmpdir(), "m-pi-models-"));
});

afterEach(() => {
  rmSync(agentDir, { recursive: true, force: true });
});

it("只读 models.json 的供应商名称，统计时排除 magpie", () => {
  const path = join(agentDir, "models.json");
  const contents = JSON.stringify({ providers: { magpie: { name: "Magpie" }, old: { name: "旧供应商", apiKey: "old-secret" } } });
  writeFileSync(path, contents);

  expect(piModelsPath(agentDir)).toBe(path);
  expect(readPiProviderNames(agentDir)).toEqual(new Map([["magpie", "Magpie"], ["old", "旧供应商"]]));
  expect(countForeignProviders(agentDir)).toBe(1);
  expect(readFileSync(path, "utf8")).toBe(contents);
});

it("供应商条目没有可用的 name 时用 id", () => {
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: { missing: {}, empty: { name: "" }, malformed: null, magpie: {} },
  }));
  expect(readPiProviderNames(agentDir)).toEqual(new Map([
    ["missing", "missing"], ["empty", "empty"], ["malformed", "malformed"], ["magpie", "magpie"],
  ]));
  expect(countForeignProviders(agentDir)).toBe(3);
});

it.each(["{ invalid", "[]", '{"providers": ["magpie"]}'])("models.json 非法或结构不符时返回空值：%s", (contents) => {
  writeFileSync(join(agentDir, "models.json"), contents);
  expect(readPiProviderNames(agentDir)).toEqual(new Map());
  expect(countForeignProviders(agentDir)).toBe(0);
});

it("models.json 缺失时返回空值", () => {
  expect(readPiProviderNames(agentDir)).toEqual(new Map());
  expect(countForeignProviders(agentDir)).toBe(0);
});

it("models.json 达到字节上限时仍可读取", () => {
  const contents = JSON.stringify({ providers: { relay: { name: "Relay" } } });
  writeFileSync(piModelsPath(agentDir), contents.padEnd(MAX_MODELS_FILE_BYTES, " "));
  expect(readPiProviderNames(agentDir)).toEqual(new Map([["relay", "Relay"]]));
  expect(countForeignProviders(agentDir)).toBe(1);
});

it("models.json 超过字节上限时返回空值", () => {
  const contents = JSON.stringify({ providers: { relay: { name: "Relay" } } });
  writeFileSync(piModelsPath(agentDir), contents.padEnd(MAX_MODELS_FILE_BYTES + 1024, " "));
  expect(readPiProviderNames(agentDir)).toEqual(new Map());
  expect(countForeignProviders(agentDir)).toBe(0);
});
