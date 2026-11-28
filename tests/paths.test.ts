import { chmodSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { PathValidationError, resolveDirectory, resolveProjectPath } from "../src/server/paths.js";

it("接受存在、可读写的绝对目录并返回 realpath", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-path-"));
  await expect(resolveProjectPath(dir)).resolves.toBe(await realpath(dir));
});

it("拒绝相对路径、NUL、文件、不存在路径和指向文件的符号链接", async () => {
  const base = mkdtempSync(join(tmpdir(), "m-pi-path-"));
  const file = join(base, "f.txt");
  writeFileSync(file, "x");
  const link = join(base, "link-to-file");
  symlinkSync(file, link);
  await expect(resolveProjectPath("relative/dir")).rejects.toThrow(PathValidationError);
  await expect(resolveProjectPath(`${base}\0x`)).rejects.toThrow(PathValidationError);
  await expect(resolveProjectPath(file)).rejects.toMatchObject({ code: "not-directory" });
  await expect(resolveProjectPath(link)).rejects.toMatchObject({ code: "not-directory" });
  await expect(resolveProjectPath(join(base, "missing"))).rejects.toMatchObject({ code: "not-found" });
});

it("拒绝不可写目录（只查存在性时不受影响）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "m-pi-path-"));
  chmodSync(dir, 0o500);
  await expect(resolveProjectPath(dir)).rejects.toMatchObject({ code: "not-writable" });
  await expect(resolveDirectory(dir)).resolves.toBe(await realpath(dir));
  chmodSync(dir, 0o700);
});
