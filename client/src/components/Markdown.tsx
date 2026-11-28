import type { ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { CodeBlock } from "./CodeBlock.js";

/** 只允许 http/https 链接；其余协议（javascript:、data: 等）一律拒绝。 */
export function safeHref(href: string | undefined): string | null {
  if (href === undefined || href.trim() === "") return null;
  try {
    const url = new URL(href, "https://m-pi.invalid");
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    // 相对链接会落到占位 origin，视为非外部链接，渲染为纯文本。
    if (url.origin === "https://m-pi.invalid") return null;
    return url.href;
  } catch {
    return null;
  }
}

function isBlockCode(className: string | undefined, children: ReactNode): boolean {
  if (className !== undefined && /(?:^|\s)language-/.test(className)) return true;
  return String(children ?? "").includes("\n");
}

const components: Components = {
  a({ href, children, node: _node, ...props }) {
    const url = safeHref(href);
    if (url === null) return <span>{children}</span>;
    return (
      <a
        {...props}
        href={url}
        target="_blank"
        rel="noopener noreferrer"
        className="text-sky-400 underline decoration-sky-700 underline-offset-2 hover:text-sky-300"
      >
        {children}
      </a>
    );
  },
  pre({ children, node: _node }) {
    // 代码块由 CodeBlock 自带 <pre>，这里去掉 Markdown 默认的嵌套 pre。
    return <>{children}</>;
  },
  code({ className, children, node: _node, ...props }) {
    if (!isBlockCode(className, children)) {
      return (
        <code
          {...props}
          className="rounded bg-neutral-800 px-1 py-0.5 font-mono text-[0.9em] text-neutral-100"
        >
          {children}
        </code>
      );
    }
    const match = /(?:^|\s)language-([\w+#.-]+)/.exec(className ?? "");
    return <CodeBlock code={String(children ?? "").replace(/\n$/, "")} language={match?.[1]} />;
  },
  p({ children }) {
    return <p className="my-2 leading-relaxed">{children}</p>;
  },
  h1({ children }) {
    return <h1 className="mb-2 mt-4 text-lg font-semibold text-neutral-50">{children}</h1>;
  },
  h2({ children }) {
    return <h2 className="mb-2 mt-4 text-base font-semibold text-neutral-50">{children}</h2>;
  },
  h3({ children }) {
    return <h3 className="mb-1 mt-3 text-sm font-semibold text-neutral-100">{children}</h3>;
  },
  ul({ children }) {
    return <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>;
  },
  ol({ children }) {
    return <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>;
  },
  li({ children }) {
    return <li className="leading-relaxed">{children}</li>;
  },
  blockquote({ children }) {
    return (
      <blockquote className="my-2 border-l-2 border-neutral-700 pl-3 text-neutral-400">
        {children}
      </blockquote>
    );
  },
  hr() {
    return <hr className="my-4 border-neutral-800" />;
  },
  table({ children }) {
    return (
      <div className="my-3 overflow-x-auto">
        <table className="w-full border-collapse text-sm">{children}</table>
      </div>
    );
  },
  th({ children }) {
    return (
      <th className="border border-neutral-700 bg-neutral-800/70 px-2 py-1 text-left font-medium text-neutral-200">
        {children}
      </th>
    );
  },
  td({ children }) {
    return <td className="border border-neutral-800 px-2 py-1 align-top">{children}</td>;
  },
};

export interface MarkdownProps {
  text: string;
}

export function Markdown({ text }: MarkdownProps) {
  return (
    <div className="markdown text-sm text-neutral-200">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
        {text}
      </ReactMarkdown>
    </div>
  );
}
