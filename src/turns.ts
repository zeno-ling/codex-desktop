import type {
  Activity,
  CommandItem,
  ToolItem,
  Turn,
  TurnItem,
} from "./types";

const MAX_OUTPUT = 12_000;
let fallbackCounter = 0;

type WireItem = { type?: string; id?: string; [key: string]: unknown };

/** 把 app-server 的任意条目转换成前端活动，未知类型归入通用工具条目。 */
export function toActivity(item: WireItem, done: boolean): Activity | null {
  const id = item.id ?? `${item.type}-local-${(fallbackCounter += 1)}`;
  if (item.type === "reasoning") {
    const summary = Array.isArray(item.summary) ? (item.summary as string[]) : [];
    const content = Array.isArray(item.content)
      ? (item.content as { text?: string }[]).map((part) => part.text ?? "")
      : [];
    return {
      kind: "reasoning",
      id,
      text: (summary.length ? summary.join("\n\n") : content.join("\n\n")).trim(),
      done,
    };
  }
  return { kind: "tool", id, item: item as unknown as ToolItem, done };
}

/** 结束活动里的命令输出，避免一次回放数百万字符。 */
function trimTool(item: ToolItem): ToolItem {
  if (
    item.type === "commandExecution" &&
    typeof item.aggregatedOutput === "string" &&
    item.aggregatedOutput.length > MAX_OUTPUT
  ) {
    return {
      ...item,
      aggregatedOutput:
        item.aggregatedOutput.slice(item.aggregatedOutput.length - MAX_OUTPUT) +
        "\n…（输出过长，已截断）",
    };
  }
  return item;
}

function upsertActivity(items: TurnItem[], activity: Activity, done: boolean): TurnItem[] {
  const next = [...items];
  const index = next.findIndex(
    (entry) =>
      entry.kind === "activity" &&
      entry.activity.kind === activity.kind &&
      entry.activity.id === activity.id,
  );
  const normalized: Activity =
    activity.kind === "tool"
      ? { ...activity, done, item: trimTool(activity.item) }
      : { ...activity, done };
  if (index >= 0) {
    next[index] = { kind: "activity", id: activity.id, activity: normalized };
  } else {
    next.push({ kind: "activity", id: activity.id, activity: normalized });
  }
  return next;
}

/** 正文分段：同一 item 的增量追加；相位从 commentary 变成 final_answer 时另起一段。 */
function appendText(
  items: TurnItem[],
  kind: "commentary" | "final",
  id: string,
  text: string,
): TurnItem[] {
  const next = [...items];
  const last = next[next.length - 1];
  if (last && (last.kind === "commentary" || last.kind === "final")) {
    if (last.kind === kind) {
      next[next.length - 1] = { ...last, text: last.text + text, id: id || last.id };
      return next;
    }
  }
  next.push({ kind, id, text, done: false });
  return next;
}

/** 只替换最后一段同相位正文；找不到时新增，用于完成事件的最终全文。 */
function setText(
  items: TurnItem[],
  kind: "commentary" | "final",
  id: string,
  text: string,
): TurnItem[] {
  const next = [...items];
  for (let i = next.length - 1; i >= 0; i -= 1) {
    const entry = next[i];
    if (entry.kind === "commentary" || entry.kind === "final") {
      if (entry.kind === kind) {
        next[i] = { ...entry, id: entry.id || id, text, done: false };
        return next;
      }
      break;
    }
    if (entry.kind === "user") break;
  }
  next.push({ kind, id, text, done: false });
  return next;
}

function finishText(items: TurnItem[]): TurnItem[] {
  return items.map((entry) =>
    entry.kind === "commentary" || entry.kind === "final"
      ? { ...entry, done: true }
      : entry,
  );
}

export function startTurn(id: string): Turn {
  return { id, items: [], status: "inProgress", startedAt: Date.now() };
}

export function addUserText(turn: Turn, text: string): Turn {
  return {
    ...turn,
    items: [...turn.items, { kind: "user", text }],
  };
}

export function applyStarted(turn: Turn, item: WireItem): Turn {
  if (item.type === "userMessage") {
    const content = Array.isArray(item.content) ? (item.content as { text?: string }[]) : [];
    const text = content.map((part) => part.text ?? "").join("\n");
    if (!text.trim()) return turn;
    if (turn.items.some((entry) => entry.kind === "user" && entry.text === text)) return turn;
    return addUserText(turn, text);
  }
  if (item.type === "agentMessage") {
    const phase = item.phase === "final_answer" ? "final" : "commentary";
    const id = item.id ?? "";
    const finalId =
      phase === "final" ? id : turn.finalId === id ? null : turn.finalId;
    return { ...turn, finalId, items: appendText(turn.items, phase, id, "") };
  }
  if (item.type === "plan") return turn;
  const activity = toActivity(item, false);
  if (!activity) return turn;
  return { ...turn, items: upsertActivity(turn.items, activity, false) };
}

export function applyCompleted(turn: Turn, item: WireItem): Turn {
  if (item.type === "agentMessage") {
    const phase = item.phase === "final_answer" ? "final" : "commentary";
    const text = typeof item.text === "string" ? item.text : "";
    return {
      ...turn,
      finalId:
        phase === "final" ? null : turn.finalId === item.id ? null : turn.finalId,
      items: setText(turn.items, phase, item.id ?? "", text),
    };
  }
  if (item.type === "plan" || item.type === "userMessage") return turn;
  const activity = toActivity(item, true);
  if (!activity) return turn;
  return { ...turn, items: upsertActivity(turn.items, activity, true) };
}

export function applyReasoningDelta(turn: Turn, itemId: string, delta: string): Turn {
  const next = [...turn.items];
  const index = next.findIndex(
    (entry) =>
      entry.kind === "activity" &&
      entry.activity.kind === "reasoning" &&
      entry.activity.id === itemId,
  );
  if (index >= 0 && next[index].kind === "activity") {
    const entry = next[index] as Extract<TurnItem, { kind: "activity" }>;
    if (entry.activity.kind === "reasoning") {
      next[index] = {
        ...entry,
        activity: { ...entry.activity, text: entry.activity.text + delta },
      };
      return { ...turn, items: next };
    }
  }
  return {
    ...turn,
    items: [
      ...next,
      {
        kind: "activity",
        id: itemId,
        activity: { kind: "reasoning", id: itemId, text: delta, done: false },
      },
    ],
  };
}

export function applyAgentDelta(turn: Turn, itemId: string, delta: string): Turn {
  if (turn.finalId === itemId) {
    return { ...turn, items: appendText(turn.items, "final", itemId, delta) };
  }
  return { ...turn, items: appendText(turn.items, "commentary", itemId, delta) };
}

export function finishTurn(turn: Turn, status: Turn["status"], durationMs?: number | null): Turn {
  return {
    ...turn,
    status,
    durationMs: durationMs ?? turn.durationMs,
    items: finishText(
      turn.items.map((entry) =>
        entry.kind === "activity"
          ? { ...entry, activity: { ...entry.activity, done: true } }
          : entry,
      ),
    ),
  };
}

/** 历史回放：按条目顺序重建回合。 */
export function turnFromHistory(
  id: string,
  status: Turn["status"],
  durationMs: number | null | undefined,
  items: WireItem[],
): Turn {
  let turn = startTurn(id);
  for (const item of items) {
    if (item.type === "userMessage") {
      turn = applyStarted(turn, item);
      continue;
    }
    if (item.type === "agentMessage") {
      turn = applyCompleted(turn, item);
      continue;
    }
    if (item.type === "reasoning") {
      const activity = toActivity(item, true);
      if (activity) turn = { ...turn, items: upsertActivity(turn.items, activity, true) };
      continue;
    }
    if (item.type === "plan") continue;
    const activity = toActivity(item, true);
    if (activity) turn = { ...turn, items: upsertActivity(turn.items, activity, true) };
  }
  return finishTurn(turn, status, durationMs);
}

export function commandSummary(item: CommandItem): string {
  const command = item.command ?? "";
  const first = command.split("\n")[0];
  return first.length > 120 ? `${first.slice(0, 120)}…` : first;
}

export function countActivities(turn: Turn): number {
  return turn.items.filter((entry) => entry.kind === "activity").length;
}
