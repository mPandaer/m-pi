import { Children, createContext, Fragment, useContext, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { CodeBlock } from "./CodeBlock.js";
import { PathLink } from "./PathFloat.js";

type OpenPath = (path: string) => void;

const PathOpenContext = createContext<OpenPath | undefined>(undefined);

// 绝对 POSIX 路径；排除紧跟在 URL/单词后的斜杠，避免把 https://host/a 当成路径。
// 末段不允许以点结尾，避免把句号吞进路径。
const ABSOLUTE_PATH = /(?<![\w:/])\/(?:[\w.@%+~-]+\/)*[\w.@%+~-]*[\w@%+~-]/g;

function linkifyText(text: string, onOpenPath: OpenPath): ReactNode {
  const parts: ReactNode[] = [];
  let cursor = 0;
  for (const match of text.matchAll(ABSOLUTE_PATH)) {
    const start = match.index ?? 0;
    if (start > cursor) parts.push(text.slice(cursor, start));
    parts.push(<PathLink key={`path-${start}`} path={match[0]} onOpen={onOpenPath} />);
    cursor = start + match[0].length;
  }
  if (parts.length === 0) return text;
  if (cursor < text.length) parts.push(text.slice(cursor));
  return parts;
}

/**
 * 只处理块级元素直接包含的文本节点。代码（inline code / code block）、
 * 链接等元素子节点原样返回，因此不会把代码片段里的路径变成链接。
 */
function linkifyChildren(children: ReactNode, onOpenPath: OpenPath): ReactNode {
  return Children.map(children, (child, index) => {
    if (typeof child !== "string") return child;
    const linked = linkifyText(child, onOpenPath);
    return Array.isArray(linked) ? <Fragment key={index}>{linked}</Fragment> : linked;
  });
}

function useLinkifiedChildren(children: ReactNode): ReactNode {
  const onOpenPath = useContext(PathOpenContext);
  return onOpenPath === undefined ? children : linkifyChildren(children, onOpenPath);
}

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
    return <p className="my-2 leading-relaxed">{useLinkifiedChildren(children)}</p>;
  },
  h1({ children }) {
    return <h1 className="mb-2 mt-4 text-lg font-semibold text-neutral-50">{useLinkifiedChildren(children)}</h1>;
  },
  h2({ children }) {
    return <h2 className="mb-2 mt-4 text-base font-semibold text-neutral-50">{useLinkifiedChildren(children)}</h2>;
  },
  h3({ children }) {
    return <h3 className="mb-1 mt-3 text-sm font-semibold text-neutral-100">{useLinkifiedChildren(children)}</h3>;
  },
  ul({ children }) {
    return <ul className="my-2 list-disc space-y-1 pl-5">{children}</ul>;
  },
  ol({ children }) {
    return <ol className="my-2 list-decimal space-y-1 pl-5">{children}</ol>;
  },
  li({ children }) {
    return <li className="leading-relaxed">{useLinkifiedChildren(children)}</li>;
  },
  blockquote({ children }) {
    return (
      <blockquote className="my-2 border-l-2 border-[var(--mpi-border)] pl-3 text-neutral-400">
        {useLinkifiedChildren(children)}
      </blockquote>
    );
  },
  hr() {
    return <hr className="my-4 border-[var(--mpi-border)]" />;
  },
  table({ children }) {
    return (
      <div role="region" aria-label="表格" tabIndex={0} className="mpi-scroll-x my-3">
        <table className="min-w-full border-collapse [overflow-wrap:normal] text-sm">{children}</table>
      </div>
    );
  },
  th({ children }) {
    return (
      <th className="border border-[var(--mpi-border)] bg-[var(--mpi-raised)] px-2 py-1 text-left font-medium text-neutral-200">
        {useLinkifiedChildren(children)}
      </th>
    );
  },
  td({ children }) {
    return <td className="border border-[var(--mpi-border)] px-2 py-1 align-top">{useLinkifiedChildren(children)}</td>;
  },
};

export interface MarkdownProps {
  text: string;
  onOpenPath?: (path: string) => void;
}

export function Markdown({ text, onOpenPath }: MarkdownProps) {
  return (
    <PathOpenContext.Provider value={onOpenPath}>
      <div className="markdown min-w-0 [overflow-wrap:anywhere] text-sm leading-relaxed text-[var(--mpi-text)]">
        <ReactMarkdown remarkPlugins={[remarkGfm]} components={components}>
          {text}
        </ReactMarkdown>
      </div>
    </PathOpenContext.Provider>
  );
}
