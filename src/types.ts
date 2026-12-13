export type Session = {
  id: string;
  title: string;
  cwd: string;
};

export type ThreadSummary = {
  id: string;
  title: string;
  cwd: string | null;
  updated_at: number | null;
  model: string | null;
  archived: boolean;
};

/** app-server 的线程条目，只保留前端渲染需要的字段。 */
export type CommandItem = {
  type: "commandExecution";
  id: string;
  command: string;
  cwd?: string | null;
  status?: string | null;
  aggregatedOutput?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
};

export type FileChange = {
  path?: string;
  kind?: string | { type?: string };
  diff?: string;
};

export type ToolItem = {
  type:
    | "commandExecution"
    | "mcpToolCall"
    | "fileChange"
    | "webSearch"
    | "collabAgentToolCall"
    | "imageView"
    | "imageGeneration"
    | "functionCallOutput"
    | "hookPrompt"
    | "enteredReviewMode"
    | "exitedReviewMode"
    | "contextCompaction"
    | "unknown";
  id?: string;
  server?: string;
  tool?: string;
  status?: string | null;
  arguments?: unknown;
  result?: unknown;
  error?: unknown;
  query?: string;
  changes?: FileChange[];
  command?: string;
  name?: string;
  path?: string;
  aggregatedOutput?: string;
  durationMs?: number | null;
  [key: string]: unknown;
};

export type ReasoningActivity = {
  kind: "reasoning";
  id: string;
  text: string;
  done: boolean;
};

export type ToolActivity = {
  kind: "tool";
  id: string;
  item: ToolItem;
  done: boolean;
};

export type Activity = ReasoningActivity | ToolActivity;

export type TurnItem =
  | { kind: "user"; id?: string; text: string }
  | { kind: "activity"; id: string; activity: Activity }
  | { kind: "commentary"; id: string; text: string; done: boolean }
  | { kind: "final"; id: string; text: string; done: boolean };

export type Turn = {
  id: string;
  items: TurnItem[];
  status: "inProgress" | "completed" | "interrupted" | "failed";
  durationMs?: number | null;
  startedAt?: number;
  error?: string | null;
  /** 当前正在增长的最终答复条目 ID，用于区分增量所属相位。 */
  finalId?: string | null;
};

export type ModelInfo = {
  id: string;
  display_name: string;
  description: string;
  efforts: string[];
  effort_labels: Record<string, string>;
  default_effort: string | null;
  is_default: boolean;
  provider?: string | null;
};

export type ConfigSnapshot = {
  model: string | null;
  model_provider: string | null;
  effort: string | null;
  approval_policy: unknown;
  sandbox_mode: string | null;
  config_path: string;
};

export type PluginInfo = {
  id: string;
  name: string;
  description: string;
  marketplace: string;
  marketplace_path: string | null;
  installed: boolean;
  enabled: boolean;
  version: string | null;
  category?: string | null;
  developer?: string | null;
  brand_color?: string | null;
  icon_path?: string | null;
  skills?: string[];
};

export type McpServerInfo = {
  name: string;
  status: string;
  authStatus: string | null;
  toolCount: number;
  resourceCount: number;
  pluginId: string | null;
};

export type SkillInfo = {
  name: string;
  displayName: string;
  description: string;
  enabled: boolean;
  scope: string;
};

export type AccountSnapshot = {
  signed_in: boolean;
  account_type: string;
  email: string | null;
  plan: string | null;
  workspace: string | null;
  auth_mode: string | null;
};

export type SystemInfo = {
  app_version: string;
  codex_version: string;
  codex_path: string;
};

export type Theme = "light" | "dark" | "system";

export const EFFORT_LABELS: Record<string, string> = {
  none: "关闭",
  minimal: "极简",
  low: "快速",
  medium: "标准",
  high: "深度",
  xhigh: "极深",
  max: "最大",
  ultra: "极限",
};

export function effortLabel(effort: string): string {
  return EFFORT_LABELS[effort] ?? effort;
}

export function shortEffort(effort: string): string {
  const short: Record<string, string> = {
    none: "关",
    minimal: "极简",
    low: "低",
    medium: "中",
    high: "高",
    xhigh: "极高",
    max: "最大",
    ultra: "极限",
  };
  return short[effort] ?? effort;
}

export function sandboxLabel(mode: string | null): string {
  if (mode === "read-only") return "只读";
  if (mode === "workspace-write") return "仅工作目录可写";
  if (mode === "danger-full-access") return "完全访问";
  return mode || "未设置";
}

export function approvalLabel(policy: unknown): string {
  if (typeof policy === "string") {
    if (policy === "never") return "从不询问";
    if (policy === "on-request") return "按需询问";
    if (policy === "untrusted") return "仅信任命令";
    return policy;
  }
  if (policy && typeof policy === "object") return "自定义策略";
  return "未设置";
}
