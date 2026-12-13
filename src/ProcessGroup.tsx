import { useEffect, useRef, useState } from "react";
import Markdown from "./Markdown";
import type { Activity, ToolItem } from "./types";

const COLLAPSED_OUTPUT_LINES = 14;

function durationLabel(ms: number | null | undefined): string {
  if (ms == null) return "";
  if (ms < 1000) return "<1 秒";
  if (ms < 60_000) return `${Math.round(ms / 1000)} 秒`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes} 分 ${seconds} 秒`;
}

type FileChangeKind = string | { type?: string };
const KIND_LABELS: Record<string, string> = {
  add: "新增",
  create: "新增",
  delete: "删除",
  remove: "删除",
  update: "修改",
  modify: "修改",
  move: "移动",
  rename: "重命名",
};

function changeKind(kind: FileChangeKind | undefined): string {
  const raw = typeof kind === "string" ? kind : kind?.type;
  if (!raw) return "修改";
  return KIND_LABELS[raw] ?? raw;
}

function Output({ text }: { text: string }) {
  const [expanded, setExpanded] = useState(false);
  const lines = text.split("\n");
  const clipped = lines.length > COLLAPSED_OUTPUT_LINES;
  const shown = expanded || !clipped ? text : lines.slice(0, COLLAPSED_OUTPUT_LINES).join("\n");
  return (
    <div className="tool-output">
      <pre>{shown}</pre>
      {clipped && (
        <button type="button" className="link-button" onClick={() => setExpanded((v) => !v)}>
          {expanded ? "收起输出" : `展开全部 ${lines.length} 行`}
        </button>
      )}
    </div>
  );
}

function CommandRow({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  const running = item.status === "inProgress" || item.status === "running";
  const failed = item.status === "failed" || (item.exitCode != null && item.exitCode !== 0);
  const output = typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : "";
  const hasOutput = output.trim().length > 0;
  return (
    <div className={`tool-row ${failed ? "failed" : ""}`}>
      <button
        type="button"
        className="tool-row-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className={`tool-glyph ${running ? "running" : ""}`} aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14">
            <path
              d="M3 4.5l3.2 3.5L3 11.5M8 12h5"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        <code className="tool-command">{String(item.command ?? "").split("\n")[0]}</code>
        {!running && (
          <span className={`tool-state ${failed ? "is-failed" : ""}`}>
            {failed ? "失败" : "已运行"}
            {item.durationMs != null && item.durationMs > 0
              ? ` · ${durationLabel(item.durationMs)}`
              : ""}
          </span>
        )}
      </button>
      {open && (
        <div className="tool-detail">
          <p className="tool-meta">
            工作目录：<code>{String(item.cwd ?? "")}</code>
            {item.exitCode != null && ` · 退出状态 ${item.exitCode}`}
          </p>
          <pre className="tool-command-full">{String(item.command ?? "")}</pre>
          {hasOutput && <Output text={output} />}
        </div>
      )}
    </div>
  );
}

function FileRow({ item }: { item: ToolItem }) {
  const [open, setOpen] = useState(false);
  const changes = Array.isArray(item.changes) ? item.changes : [];
  const paths = changes
    .map((change) => `${changeKind(change.kind)} ${change.path ?? ""}`.trim())
    .join("，");
  return (
    <div className="tool-row">
      <button
        type="button"
        className="tool-row-head"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
      >
        <span className="tool-glyph" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14">
            <path
              d="M4 2h5l3 3v9H4z M9 2v3h3"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.4"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        <span className="tool-text">{paths || "修改文件"}</span>
        <span className="tool-state">已编辑</span>
      </button>
      {open && (
        <div className="tool-detail">
          {changes.map((change, index) => (
            <div key={index}>
              <p className="tool-meta">
                <code>{change.path}</code> · {changeKind(change.kind)}
              </p>
              {change.diff && (
                <pre className="tool-diff">
                  {change.diff.split("\n").map((line, lineIndex) => (
                    <span
                      key={lineIndex}
                      className={
                        line.startsWith("+")
                          ? "diff-add"
                          : line.startsWith("-")
                            ? "diff-del"
                            : undefined
                      }
                    >
                      {line}
                      {"\n"}
                    </span>
                  ))}
                </pre>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function GenericRow({ item }: { item: ToolItem }) {
  const label = describe(item);
  const payload = item.result ?? item.error ?? item.arguments;
  const detail = payload == null ? "" : JSON.stringify(payload, null, 2);
  return (
    <details className="tool-row">
      <summary className="tool-row-head">
        <span className="tool-glyph" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14">
            <circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.4" />
            <path d="M8 5v6M5.5 8h5" stroke="currentColor" strokeWidth="1.4" />
          </svg>
        </span>
        <span className="tool-text">{label}</span>
      </summary>
      {detail && (
        <div className="tool-detail">
          <pre>{detail.length > 4000 ? `${detail.slice(0, 4000)}\n…` : detail}</pre>
        </div>
      )}
    </details>
  );
}

function describe(item: ToolItem): string {
  switch (item.type) {
    case "mcpToolCall":
      return `调用工具：${item.server ?? ""} / ${item.tool ?? ""}`;
    case "webSearch":
      return `搜索网页：${item.query ?? ""}`;
    case "collabAgentToolCall":
      return `调度子代理：${String(item.tool ?? "")}`;
    case "imageView":
      return `查看图片：${String(item.path ?? "")}`;
    case "imageGeneration":
      return "生成图片";
    case "functionCallOutput":
      return `工具输出：${String(item.name ?? "")}`;
    case "contextCompaction":
      return "压缩上下文";
    case "enteredReviewMode":
      return "进入审查模式";
    case "exitedReviewMode":
      return "退出审查模式";
    case "hookPrompt":
      return "执行钩子";
    default:
      return "执行工具";
  }
}

export function ActivityRow({
  activity,
  onError,
}: {
  activity: Activity;
  onError: (message: string) => void;
}) {
  if (activity.kind === "reasoning") {
    return <ReasoningRow activity={activity} onError={onError} />;
  }
  const item = activity.item;
  if (item.type === "commandExecution") return <CommandRow item={item} />;
  if (item.type === "fileChange") return <FileRow item={item} />;
  return <GenericRow item={item} />;
}

function ReasoningRow({
  activity,
  onError,
}: {
  activity: Extract<Activity, { kind: "reasoning" }>;
  onError: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className={`think-row ${open ? "open" : ""}`}>
      <button type="button" className="think-head" onClick={() => setOpen((v) => !v)}>
        <svg viewBox="0 0 16 16" width="12" height="12" className="chevron" aria-hidden="true">
          <path
            d="M6 4l4 4-4 4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span>{activity.done ? "思考摘要" : "正在思考…"}</span>
      </button>
      {open && (
        <div className="think-body">
          {activity.text ? (
            <Markdown text={activity.text} onError={onError} />
          ) : (
            <p className="muted">该模型没有返回思考摘要。</p>
          )}
        </div>
      )}
    </div>
  );
}

export default function ProcessGroup({
  activities,
  running,
  autoCollapse,
  durationMs,
  onError,
}: {
  activities: Activity[];
  running: boolean;
  autoCollapse: boolean;
  durationMs?: number | null;
  onError: (message: string) => void;
}) {
  const hasText = activities.some(
    (activity) => activity.kind === "reasoning" && activity.text.length > 0,
  );
  const tools = activities.filter((activity) => activity.kind === "tool").length;
  const [open, setOpen] = useState(true);
  const manual = useRef(false);
  const settled = !running;

  useEffect(() => {
    if (manual.current) return;
    if (running) {
      setOpen(true);
      return;
    }
    if (autoCollapse && settled) setOpen(false);
  }, [running, settled, autoCollapse]);

  const summary = [
    tools > 0 ? `${tools} 个步骤` : "",
    hasText && tools === 0 ? "思考" : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div className={`process ${open ? "open" : ""}`}>
      <button
        type="button"
        className="process-head"
        onClick={() => {
          manual.current = true;
          setOpen((value) => !value);
        }}
        aria-expanded={open}
      >
        <svg viewBox="0 0 16 16" width="12" height="12" className="chevron" aria-hidden="true">
          <path
            d="M6 4l4 4-4 4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
        <span className="process-title">
          {running ? "正在处理…" : "已处理"}
          {!running && durationMs ? ` ${durationLabel(durationMs)}` : ""}
        </span>
        {running && <span className="working-dots" aria-hidden="true" />}
        {!running && summary && <span className="process-sub">{summary}</span>}
      </button>
      {open && (
        <div className="process-body">
          {activities.map((activity) => (
            <ActivityRow key={activity.id} activity={activity} onError={onError} />
          ))}
        </div>
      )}
    </div>
  );
}
