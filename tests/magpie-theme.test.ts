import { describe, expect, it } from "vitest";
import { magpieThemeCss, THEME_PATH } from "../src/server/magpie/theme.js";

describe("magpieThemeCss", () => {
  const css = magpieThemeCss();
  it("覆盖 deep-dark 与浅色系统两套选择器", () => {
    expect(css).toContain(':root[data-theme="dark"]');
    expect(css).toContain("@media (prefers-color-scheme: dark)");
  });
  it("把关键变量映射到 IDEA Dark 取值", () => {
    expect(css).toMatch(/--bg:\s*#1e1f22/);
    expect(css).toMatch(/--card:\s*#25262a/);
    expect(css).toMatch(/--line:\s*#393b40/);
    expect(css).toMatch(/--fg:\s*#dfe1e5/);
    expect(css).toMatch(/--accent:\s*#3574f0/);
  });
  it("不使用 !important，也不写选择器结构之外的规则", () => {
    expect(css).not.toContain("!important");
    const source = css.replace(/\/\*[\s\S]*?\*\//g, "");
    const blocks = source.match(/^\s*:root\[data-theme="dark"\]\s*\{([^{}]*)\}\s*@media \(prefers-color-scheme: dark\)\s*\{\s*:root:not\(\[data-theme="light"\]\)\s*\{([^{}]*)\}\s*\}\s*$/);
    expect(blocks).not.toBeNull();
    for (const declarations of blocks!.slice(1)) {
      expect(declarations).toMatch(/^(?:\s*--[\w-]+:\s*[^;]+;)+\s*$/);
    }
  });
  it("THEME_PATH 是反代上的本地路径", () => {
    expect(THEME_PATH).toBe("/__mpi/theme.css");
  });
});
