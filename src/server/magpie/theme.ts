export const THEME_PATH = "/__mpi/theme.css";

// iframe 不继承 m-pi 的 CSS 变量；有对应项时取 client/src/styles.css 的字面值。
const ideaDarkDeclarations = `--bg: #1e1f22; /* --mpi-canvas */
--card: #25262a; /* --mpi-surface */
--card-2: #2b2d30; /* --mpi-sidebar */
--pill: #303236; /* --mpi-raised */
--pill-hover: #34363a; /* --mpi-hover */
--line: #393b40; /* --mpi-border */
--line-2: #33353a;
--fg: #dfe1e5; /* --mpi-strong */
--fg-2: #bcbec4; /* --mpi-text */
--muted: #a6a8ad; /* --mpi-muted */
--faint: #8b8e94;
--ctl-fg: #a6a8ad; /* --mpi-muted */
--accent: #3574f0; /* IDEA Dark 强调蓝 */
--accent-soft: #2e436e; /* --mpi-selected */
--accent-fg: #ffffff;
--sel: #2e436e; /* --mpi-selected */
--green: #62b171;
--green-soft: #22392a;
--red: #e06c60;
--red-soft: #3f2323;
--amber: #d9a13b;
--amber-soft: #3a3020;
--drift: #e06c60;
--drift-soft: #3f2323;
--pop-bg: rgba(37, 38, 42, .97); /* --mpi-surface，带透明度 */
--shadow: 0 16px 44px rgba(0, 0, 0, .5), 0 2px 8px rgba(0, 0, 0, .3), 0 0 0 .5px rgba(255, 255, 255, .08);
--font: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
--code: ui-monospace, "JetBrains Mono", "SF Mono", Menlo, Consolas, monospace;`;

/** magpie 的 CSS 变量 → m-pi 的 IDEA Dark 取值；返回完整 CSS 文本。 */
export function magpieThemeCss(): string {
  return `:root[data-theme="dark"] {
  ${ideaDarkDeclarations.replaceAll("\n", "\n  ")}
}

@media (prefers-color-scheme: dark) {
  :root:not([data-theme="light"]) {
    ${ideaDarkDeclarations.replaceAll("\n", "\n    ")}
  }
}
`;
}
