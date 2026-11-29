import { useEffect, useState } from "react";
import { bundledLanguages, createHighlighter, createJavaScriptRegexEngine } from "shiki";
import { CopyButton } from "./CopyButton.js";

interface Token {
  content: string;
  color?: string;
  fontStyle?: number;
}

interface MiniHighlighter {
  loadLanguage(lang: string): Promise<void>;
  codeToTokens(code: string, options: { lang: string; theme: string }): { tokens: Token[][] };
}

// Shiki 单例：首次需要高亮时才初始化，并用 JS 正则引擎避免 wasm 资源加载。
let highlighterPromise: Promise<MiniHighlighter> | null = null;

function getHighlighter(): Promise<MiniHighlighter> {
  highlighterPromise ??= createHighlighter({
    themes: ["github-dark"],
    langs: [],
    engine: createJavaScriptRegexEngine(),
  }) as unknown as Promise<MiniHighlighter>;
  return highlighterPromise;
}

const PLAIN_LANGUAGES = new Set(["text", "plaintext", "txt", "plain"]);

export function normalizeLanguage(language: string | undefined): string {
  const lang = (language ?? "").trim().toLowerCase().replace(/^language-/, "");
  if (lang === "") return "text";
  if (PLAIN_LANGUAGES.has(lang)) return "text";
  return Object.prototype.hasOwnProperty.call(bundledLanguages, lang) ? lang : "text";
}

export async function highlightCode(code: string, language?: string): Promise<Token[][] | null> {
  try {
    const highlighter = await getHighlighter();
    const lang = normalizeLanguage(language);
    await highlighter.loadLanguage(lang);
    return highlighter.codeToTokens(code, { lang, theme: "github-dark" }).tokens;
  } catch {
    // 高亮不可用时保持纯文本，不阻塞消息渲染。
    return null;
  }
}

export interface CodeBlockProps {
  code: string;
  language?: string;
}

export function CodeBlock({ code, language }: CodeBlockProps) {
  const [tokens, setTokens] = useState<Token[][] | null>(null);
  const lang = normalizeLanguage(language);

  useEffect(() => {
    let cancelled = false;
    setTokens(null);
    void highlightCode(code, language).then((result) => {
      if (!cancelled) setTokens(result);
    });
    return () => {
      cancelled = true;
    };
  }, [code, language]);

  return (
    <div className="my-2 overflow-hidden rounded-md border border-[var(--mpi-border)] bg-[var(--mpi-canvas)]">
      <div className="flex items-center justify-between border-b border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-3 py-1">
        <span className="text-xs text-neutral-400">{lang}</span>
        <CopyButton text={code} label="复制代码" />
      </div>
      <pre role="region" aria-label="代码" tabIndex={0} className="mpi-scroll-x p-3 text-xs leading-5">
        <code className="font-mono">
          {tokens === null
            ? <span className="text-neutral-200">{code}</span>
            : tokens.map((line, lineIndex) => (
              <span key={lineIndex}>
                {line.map((token, tokenIndex) => (
                  <span key={tokenIndex} style={{ color: token.color ?? "#e1e4e8" }}>
                    {token.content}
                  </span>
                ))}
                {lineIndex < tokens.length - 1 ? "\n" : null}
              </span>
            ))}
        </code>
      </pre>
    </div>
  );
}
