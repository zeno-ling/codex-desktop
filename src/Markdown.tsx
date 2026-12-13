import { useState, type ReactNode } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { copyText } from "./clipboard";

function CodeBlock({
  className,
  children,
  onError,
}: {
  className?: string;
  children?: ReactNode;
  onError: (message: string) => void;
}) {
  const [label, setLabel] = useState("复制");
  const language = /language-([\w-]+)/.exec(className || "")?.[1];
  const text = String(children ?? "").replace(/\n$/, "");

  async function copy() {
    const ok = await copyText(text);
    if (!ok) {
      onError("复制失败");
      return;
    }
    setLabel("已复制");
    window.setTimeout(() => setLabel("复制"), 1500);
  }

  return (
    <div className="code-block">
      <div className="code-head">
        <span className="code-lang">{language || "text"}</span>
        <button type="button" className="code-copy" onClick={copy}>
          {label}
        </button>
      </div>
      <pre>
        <code>{text}</code>
      </pre>
    </div>
  );
}

export default function Markdown({
  text,
  onError,
}: {
  text: string;
  onError: (message: string) => void;
}) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      components={{
        code({ className, children }) {
          const raw = String(children ?? "");
          if (!className && !raw.includes("\n")) {
            return <code className="inline-code">{children}</code>;
          }
          return (
            <CodeBlock className={className} onError={onError}>
              {children}
            </CodeBlock>
          );
        },
        a({ href, children }) {
          return (
            <a href={href} target="_blank" rel="noreferrer">
              {children}
            </a>
          );
        },
      }}
    >
      {text}
    </ReactMarkdown>
  );
}
