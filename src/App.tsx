import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import Markdown from "./Markdown";
import ModelPicker from "./ModelPicker";
import ProcessGroup from "./ProcessGroup";
import PluginsView from "./PluginsView";
import SettingsView from "./SettingsView";
import { copyText } from "./clipboard";
import {
  applyAgentDelta,
  applyCompleted,
  applyReasoningDelta,
  applyStarted,
  startTurn,
  turnFromHistory,
} from "./turns";
import {
  type Activity,
  type ConfigSnapshot,
  type ModelInfo,
  type Theme,
  type ThreadSummary,
  type Turn,
} from "./types";
import "./App.css";

type CodexEvent =
  | { kind: "ThreadStarted"; threadId: string; cwd?: string | null; title?: string | null }
  | { kind: "TurnStarted"; turnId: string }
  | { kind: "Item"; item: { type?: string; id?: string; [key: string]: unknown }; turnId: string }
  | { kind: "ReasoningDelta"; itemId: string; text: string }
  | { kind: "AgentDelta"; itemId: string; text: string }
  | { kind: "Status"; text: string }
  | { kind: "Plan"; plan: unknown }
  | { kind: "Diff"; diff: string }
  | { kind: "Compacted" }
  | { kind: "Error"; text: string }
  | { kind: "Stopped" }
  | { kind: "Usage"; used: number; window?: number | null }
  | { kind: "Done"; durationMs?: number | null; status: string };

type HistoryThread = {
  id: string;
  cwd?: string | null;
  name?: string | null;
  preview?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  turns: {
    id: string;
    status: Turn["status"];
    durationMs?: number | null;
    items: { type?: string; id?: string; [key: string]: unknown }[];
  }[];
};

type Page = "chat" | "plugins" | "settings";
type SandboxMode = "read-only" | "workspace-write" | "danger-full-access";

function stored<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw == null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}

function formatRelative(seconds: number | null): string {
  if (!seconds) return "";
  const delta = Math.max(0, Date.now() / 1000 - seconds);
  if (delta < 60) return "刚刚";
  if (delta < 3600) return `${Math.floor(delta / 60)} 分钟前`;
  if (delta < 86400) return `${Math.floor(delta / 3600)} 小时前`;
  if (delta < 86400 * 7) return `${Math.floor(delta / 86400)} 天前`;
  return new Date(seconds * 1000).toLocaleDateString("zh-CN");
}

function projectName(cwd: string | null | undefined): string {
  if (!cwd) return "未指定项目";
  const parts = cwd.split("/").filter(Boolean);
  return parts[parts.length - 1] || cwd;
}

function App() {
  const [threads, setThreads] = useState<ThreadSummary[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [threadsLoading, setThreadsLoading] = useState(false);
  const [threadsError, setThreadsError] = useState("");
  const [archivedView, setArchivedView] = useState(false);
  const archivedRef = useRef(false);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [input, setInput] = useState("");
  const [cwd, setCwd] = useState(() => stored("codex-desktop.cwd", ""));
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [effort, setEffort] = useState(
    () => localStorage.getItem("codex-desktop.effort") || "",
  );
  const [model, setModel] = useState(() => localStorage.getItem("codex-desktop.model") || "");
  const [view, setView] = useState<Page>("chat");
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [config, setConfig] = useState<ConfigSnapshot | null>(null);
  const [theme, setTheme] = useState<Theme>(
    () => (localStorage.getItem("codex-desktop.theme") as Theme) || "system",
  );
  const [showReasoning, setShowReasoning] = useState(
    () => stored("codex-desktop.showReasoning", true),
  );
  const [autoCollapse, setAutoCollapse] = useState(
    () => stored("codex-desktop.autoCollapse", true),
  );
  const [threadFilter, setThreadFilter] = useState("");
  const searchTimer = useRef<number | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const [confirmArchiveId, setConfirmArchiveId] = useState<string | null>(null);
  const [usage, setUsage] = useState<{ used: number; window: number | null } | null>(null);
  const [lastDuration, setLastDuration] = useState<number | null>(null);
  const [plan, setPlan] = useState<{ step: string; status: string }[]>([]);
  const [pendingPrompt, setPendingPrompt] = useState("");
  const [activeTurnId, setActiveTurnId] = useState<string | null>(null);

  const activeIdRef = useRef<string | null>(null);
  const busyRef = useRef(false);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stickRef = useRef(true);
  const pendingRef = useRef<{ title: string; cwd: string } | null>(null);

  useEffect(() => {
    activeIdRef.current = activeId;
  }, [activeId]);

  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  useEffect(() => {
    archivedRef.current = archivedView;
  }, [archivedView]);

  useEffect(() => {
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    function apply() {
      const resolved = theme === "system" ? (media.matches ? "dark" : "light") : theme;
      document.documentElement.dataset.theme = resolved;
    }
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [theme]);

  useEffect(() => {
    void reloadConfig();
    void invoke<ModelInfo[]>("list_models")
      .then(setModels)
      .catch((e) => setError(`读取模型列表失败：${e}`));
    void reloadThreads();
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [turns, busy]);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [input]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const meta = event.metaKey || event.ctrlKey;
      if (event.key === "Escape" && busyRef.current) {
        event.preventDefault();
        void stop();
      }
      if (meta && event.key.toLowerCase() === "n") {
        event.preventDefault();
        newThread();
      }
      if (meta && event.key === ",") {
        event.preventDefault();
        setView("settings");
      }
      if (meta && event.key.toLowerCase() === "k") {
        event.preventDefault();
        document.querySelector<HTMLInputElement>(".thread-search input")?.focus();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  useEffect(() => {
    const unlisten = listen<CodexEvent>("codex-event", (event) => {
      const payload = event.payload;
      switch (payload.kind) {
        case "ThreadStarted": {
          const id = payload.threadId;
          if (pendingRef.current) {
            const meta = pendingRef.current;
            pendingRef.current = null;
            setThreads((prev) => {
              if (prev.some((thread) => thread.id === id)) return prev;
              return [
                {
                  id,
                  title: meta.title,
                  cwd: meta.cwd || null,
                  updated_at: Date.now() / 1000,
                  model: null,
                  archived: false,
                },
                ...prev,
              ];
            });
            setActiveId(id);
            activeIdRef.current = id;
          }
          break;
        }
        case "TurnStarted":
          setActiveTurnId(payload.turnId);
          setPlan([]);
          break;
        case "Item":
          setTurns((prev) => {
            const index = prev.findIndex((turn) => turn.id === payload.turnId);
            if (index < 0) {
              const fresh = applyStarted(startTurn(payload.turnId), payload.item);
              return [...prev, fresh];
            }
            const turn = prev[index];
            const updated =
              payload.item.type === "userMessage"
                ? applyStarted(turn, payload.item)
                : payload.item.completedAtMs !== undefined
                  ? applyCompleted(turn, payload.item)
                  : applyStarted(turn, payload.item);
            const copy = [...prev];
            copy[index] = updated;
            return copy;
          });
          break;
        case "ReasoningDelta":
          setTurns((prev) => {
            const index = prev.findIndex((turn) =>
              turn.items.some((item) => item.id === payload.itemId),
            );
            const target = index >= 0 ? index : prev.length - 1;
            if (target < 0) return prev;
            const copy = [...prev];
            copy[target] = applyReasoningDelta(copy[target], payload.itemId, payload.text);
            return copy;
          });
          break;
        case "AgentDelta":
          setTurns((prev) => {
            if (prev.length === 0) return prev;
            const copy = [...prev];
            copy[copy.length - 1] = applyAgentDelta(copy[copy.length - 1], payload.itemId, payload.text);
            return copy;
          });
          break;
        case "Status":
          setStatus(payload.text);
          break;
        case "Plan": {
          const steps = Array.isArray(payload.plan)
            ? (payload.plan as { step?: string; status?: string }[]).map((item) => ({
                step: item.step ?? "",
                status: item.status ?? "pending",
              }))
            : [];
          setPlan(steps);
          break;
        }
        case "Compacted":
          setNotice("上下文已压缩");
          break;
        case "Usage":
          setUsage({ used: payload.used, window: payload.window ?? null });
          break;
        case "Error":
          setError(payload.text);
          break;
        case "Stopped":
          setBusy(false);
          setStatus("");
          setActiveTurnId(null);
          pendingRef.current = null;
          setTurns((prev) =>
            prev.map((turn) =>
              turn.status === "inProgress" ? { ...turn, status: "interrupted" } : turn,
            ),
          );
          void reloadThreads();
          break;
        case "Done":
          setBusy(false);
          setStatus("");
          setActiveTurnId(null);
          pendingRef.current = null;
          if (payload.durationMs) setLastDuration(payload.durationMs);
          setTurns((prev) =>
            prev.map((turn) =>
              turn.status === "inProgress"
                ? {
                    ...turn,
                    status: payload.status === "failed" ? "failed" : "completed",
                    durationMs: payload.durationMs ?? turn.durationMs,
                  }
                : turn,
            ),
          );
          void reloadThreads();
          break;
      }
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  useEffect(() => {
    const unlisten = listen("app-close-requested", () => {
      void quit();
    });
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  async function quit() {
    let interrupted = false;
    if (busyRef.current) {
      try {
        await invoke("stop_chat");
        interrupted = true;
      } catch {
        // 停止失败也允许退出，app-server 会被 kill_on_drop 回收。
      }
    }
    await invoke("finish_quit", { request: { interrupted } });
  }

  async function reloadConfig() {
    try {
      const snapshot = await invoke<ConfigSnapshot>("read_config");
      setConfig(snapshot);
      setModel((current) => {
        if (current) return current;
        return snapshot.model ?? "";
      });
      setEffort((current) => {
        if (current) return current;
        return snapshot.effort ?? "medium";
      });
    } catch (e) {
      setError(`读取配置失败：${e}`);
    }
  }

  async function reloadThreads(options?: { append?: boolean; search?: string }) {
    setThreadsLoading(true);
    setThreadsError("");
    try {
      const result = await invoke<{ threads: ThreadSummary[]; nextCursor: string | null }>(
        "list_threads",
        {
          archived: archivedRef.current,
          search: options?.search ?? "",
          cursor: options?.append ? nextCursor : null,
          limit: 60,
        },
      );
      setThreads((prev) => (options?.append ? [...prev, ...result.threads] : result.threads));
      setNextCursor(result.nextCursor);
    } catch (e) {
      const message = String(e);
      setThreadsError(message);
      if (message.includes("unknown method") || message.includes("Method not found")) {
        setThreads([]);
      }
    } finally {
      setThreadsLoading(false);
    }
  }

  async function changeModel(id: string) {
    setModel(id);
    localStorage.setItem("codex-desktop.model", id);
    try {
      await invoke("write_config_value", { keyPath: "model", value: id });
      await reloadConfig();
    } catch (e) {
      setError(`保存模型失败：${e}`);
      return;
    }
    const info = models.find((item) => item.id === id);
    if (info && info.efforts.length > 0 && !info.efforts.includes(effort)) {
      const next =
        info.default_effort && info.efforts.includes(info.default_effort)
          ? info.default_effort
          : info.efforts[0];
      await changeEffort(next);
    }
  }

  async function changeEffort(value: string) {
    setEffort(value);
    localStorage.setItem("codex-desktop.effort", value);
    try {
      await invoke("write_config_value", { keyPath: "model_reasoning_effort", value });
    } catch (e) {
      setError(`保存思考强度失败：${e}`);
    }
  }

  function changeTheme(value: Theme) {
    setTheme(value);
    localStorage.setItem("codex-desktop.theme", value);
  }

  function changeShowReasoning(value: boolean) {
    setShowReasoning(value);
    localStorage.setItem("codex-desktop.showReasoning", JSON.stringify(value));
  }

  function changeAutoCollapse(value: boolean) {
    setAutoCollapse(value);
    localStorage.setItem("codex-desktop.autoCollapse", JSON.stringify(value));
  }

  async function pickDirectory() {
    try {
      const selected = await invoke<string | null>("pick_directory");
      if (selected) {
        setCwd(selected);
        localStorage.setItem("codex-desktop.cwd", selected);
      }
    } catch (e) {
      setError(String(e));
    }
  }

  async function send() {
    const prompt = input.trim();
    if (!prompt) return;
    if (busy && activeTurnId) {
      setInput("");
      setPendingPrompt("");
      try {
        await invoke("steer_chat", { prompt });
        setNotice("已插入当前回合");
        setTurns((prev) => {
          if (prev.length === 0) return prev;
          const copy = [...prev];
          const last = copy[copy.length - 1];
          copy[copy.length - 1] = {
            ...last,
            items: [...last.items, { kind: "user", text: prompt }],
          };
          return copy;
        });
      } catch (e) {
        setError(`插入消息失败：${e}`);
        setInput(prompt);
      }
      return;
    }
    if (busy) return;
    setInput("");
    setPendingPrompt(prompt);
    pendingRef.current = { title: prompt.split("\n")[0].slice(0, 80), cwd };
    setError("");
    setStatus("正在启动 codex…");
    setBusy(true);
    stickRef.current = true;
    setTurns((prev) => [...prev, { ...startTurn("pending-local"), items: [{ kind: "user", text: prompt }] }]);
    try {
      await invoke<string>("start_chat", {
        prompt,
        threadId: activeId,
        cwd: cwd || null,
        effort: effort || null,
        model: model || null,
        approvalPolicy: "never",
      });
    } catch (e) {
      pendingRef.current = null;
      setError(String(e));
      setBusy(false);
      setStatus("");
      setTurns((prev) => prev.filter((turn) => !turn.id.startsWith("pending")));
    }
  }

  async function stop() {
    try {
      await invoke("stop_chat");
      setStatus("已停止");
    } catch (e) {
      setError(String(e));
    }
  }

  function newThread() {
    if (busy) {
      setStatus("任务运行中，先停止再新建对话");
      return;
    }
    setActiveId(null);
    activeIdRef.current = null;
    setTurns([]);
    setError("");
    setInput("");
    setPlan([]);
    setUsage(null);
    setConfirmArchiveId(null);
    setView("chat");
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }

  async function selectThread(thread: ThreadSummary) {
    if (busy) {
      setStatus("任务运行中，先停止再切换对话");
      return;
    }
    if (thread.id === activeId) return;
    setActiveId(thread.id);
    activeIdRef.current = thread.id;
    setCwd(thread.cwd ?? "");
    setTurns([]);
    setError("");
    setPlan([]);
    setUsage(null);
    setConfirmArchiveId(null);
    setView("chat");
    setHistoryLoading(true);
    stickRef.current = true;
    try {
      const history = await invoke<HistoryThread>("read_thread", { threadId: thread.id });
      if (activeIdRef.current !== thread.id) return;
      setTurns(
        history.turns.map((turn) =>
          turnFromHistory(turn.id, turn.status, turn.durationMs, turn.items),
        ),
      );
    } catch (e) {
      if (activeIdRef.current === thread.id) setError(`读取会话历史失败：${e}`);
    } finally {
      if (activeIdRef.current === thread.id) setHistoryLoading(false);
    }
  }

  function startRename(thread: ThreadSummary) {
    setRenamingId(thread.id);
    setRenameValue(thread.title);
  }

  async function commitRename(thread: ThreadSummary) {
    if (renamingId !== thread.id) return;
    setRenamingId(null);
    const name = renameValue.trim();
    if (!name || name === thread.title) return;
    try {
      await invoke("rename_thread", { threadId: thread.id, name });
      setThreads((prev) =>
        prev.map((item) => (item.id === thread.id ? { ...item, title: name } : item)),
      );
    } catch (e) {
      setError(`重命名失败：${e}`);
    }
  }

  async function archiveThread(thread: ThreadSummary) {
    if (busy) {
      setStatus("任务运行中，先停止再归档对话");
      return;
    }
    if (confirmArchiveId !== thread.id) {
      setConfirmArchiveId(thread.id);
      return;
    }
    setConfirmArchiveId(null);
    try {
      await invoke("set_thread_archived", { threadId: thread.id, archived: !archivedView });
      setThreads((prev) => prev.filter((item) => item.id !== thread.id));
      if (thread.id === activeId) newThread();
      setNotice(archivedView ? "已恢复对话" : "已归档对话");
    } catch (e) {
      setError(`归档失败：${e}`);
    }
  }

  async function forkThread() {
    if (!activeId || busy) return;
    try {
      const id = await invoke<string>("fork_thread", { threadId: activeId });
      setNotice("已从当前对话创建分支");
      await reloadThreads();
      setActiveId(id);
      activeIdRef.current = id;
      setTurns([]);
      setHistoryLoading(true);
      const history = await invoke<HistoryThread>("read_thread", { threadId: id });
      setTurns(
        history.turns.map((turn) =>
          turnFromHistory(turn.id, turn.status, turn.durationMs, turn.items),
        ),
      );
    } catch (e) {
      setError(`创建分支失败：${e}`);
    } finally {
      setHistoryLoading(false);
    }
  }

  const filteredThreads = threads.filter((thread) =>
    threadFilter.trim()
      ? thread.title.toLowerCase().includes(threadFilter.trim().toLowerCase())
      : true,
  );
  const grouped = new Map<string, ThreadSummary[]>();
  for (const thread of filteredThreads) {
    const key = projectName(thread.cwd);
    grouped.set(key, [...(grouped.get(key) ?? []), thread]);
  }
  const activeThread = threads.find((thread) => thread.id === activeId) ?? null;
  const contextLabel =
    usage && usage.window
      ? `${Math.round((usage.used / usage.window) * 100)}%`
      : usage
        ? `${(usage.used / 1000).toFixed(1)}k`
        : "";

  return (
    <main className="app">
      <aside className="sidebar">
        <div className="sidebar-top">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="18" height="18">
                <path
                  fill="currentColor"
                  d="M12 2.6l2.1 5.9 5.9 2.1-5.9 2.1L12 18.6l-2.1-5.9L4 10.6l5.9-2.1z"
                />
                <path fill="currentColor" d="M18.6 16l.9 2.5 2.5.9-2.5.9-.9 2.5-.9-2.5-2.5-.9 2.5-.9z" />
              </svg>
            </span>
            <span className="brand-name">Codex</span>
            <button
              className="icon-button brand-new"
              onClick={newThread}
              aria-label="新建对话"
              title="新建对话 (Ctrl+N)"
            >
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
                <path d="M12 5v14M5 12h14" />
              </svg>
            </button>
          </div>

          <label className="thread-search">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
              <circle cx="11" cy="11" r="7" />
              <path d="M20 20l-3.5-3.5" />
            </svg>
            <input
              value={threadFilter}
              onChange={(event) => {
                const value = event.target.value;
                setThreadFilter(value);
                if (searchTimer.current) window.clearTimeout(searchTimer.current);
                searchTimer.current = window.setTimeout(() => {
                  setNextCursor(null);
                  void reloadThreads({ search: value.trim() });
                }, 300);
              }}
              placeholder="搜索对话"
              aria-label="搜索对话"
            />
            <kbd>Ctrl K</kbd>
          </label>
        </div>

        <div className="thread-scroll">
          {threadsLoading && threads.length === 0 && (
            <p className="sidebar-hint">正在读取会话…</p>
          )}
          {threadsError && threads.length === 0 && (
            <div className="sidebar-hint">
              <p>会话列表读取失败</p>
              <p className="sidebar-error">{threadsError}</p>
              <button className="link-button" onClick={() => void reloadThreads()}>
                重试
              </button>
            </div>
          )}
          {!threadsLoading && !threadsError && threads.length === 0 && (
            <p className="sidebar-hint">
              {archivedView ? "没有已归档的对话" : "还没有对话，发送第一条消息开始"}
            </p>
          )}
          {[...grouped.entries()].map(([project, items]) => (
            <section key={project} className="thread-group">
              <p className="thread-group-label" title={items[0]?.cwd ?? ""}>
                <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
                  <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
                </svg>
                <span>{project}</span>
              </p>
              {items.map((thread) => (
                <div
                  key={thread.id}
                  className={`thread-item ${thread.id === activeId ? "active" : ""}`}
                >
                  {renamingId === thread.id ? (
                    <input
                      className="thread-rename"
                      value={renameValue}
                      autoFocus
                      onChange={(event) => setRenameValue(event.target.value)}
                      onBlur={() => void commitRename(thread)}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          void commitRename(thread);
                        }
                        if (event.key === "Escape") {
                          event.preventDefault();
                          setRenamingId(null);
                        }
                      }}
                    />
                  ) : (
                    <button
                      className="thread-open"
                      onClick={() => void selectThread(thread)}
                      onDoubleClick={() => startRename(thread)}
                      title={thread.title}
                    >
                      <span className="thread-title">{thread.title}</span>
                      <span className="thread-meta">{formatRelative(thread.updated_at)}</span>
                    </button>
                  )}
                  <span className="thread-actions">
                    {confirmArchiveId !== thread.id && (
                      <>
                        <button
                          className="icon-button tiny"
                          onClick={() => startRename(thread)}
                          aria-label={`重命名 ${thread.title}`}
                          title="重命名"
                        >
                          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M4 20h4l10-10-4-4L4 16v4z" />
                          </svg>
                        </button>
                        <button
                          className="icon-button tiny"
                          onClick={() => void archiveThread(thread)}
                          aria-label={`${archivedView ? "恢复" : "归档"} ${thread.title}`}
                          title={archivedView ? "恢复" : "归档"}
                        >
                          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                            <path d="M3 7h18v3H3zM5 10h14v10H5zM9 14h6" />
                          </svg>
                        </button>
                      </>
                    )}
                  </span>
                </div>
              ))}
            </section>
          ))}
          {confirmArchiveId && (
            <div className="confirm-bar" role="alertdialog" aria-label="归档对话">
              <span className="confirm-text">
                {archivedView ? "恢复" : "归档"}「
                {threads.find((thread) => thread.id === confirmArchiveId)?.title ?? ""}」？
              </span>
              <button
                className="text-button"
                onClick={() => {
                  const thread = threads.find((item) => item.id === confirmArchiveId);
                  if (thread) void archiveThread(thread);
                }}
              >
                确认
              </button>
              <button className="text-button" onClick={() => setConfirmArchiveId(null)}>
                取消
              </button>
            </div>
          )}
          {nextCursor && (
            <button
              className="load-more"
              onClick={() => void reloadThreads({ append: true })}
              disabled={threadsLoading}
            >
              {threadsLoading ? "正在加载…" : "加载更多"}
            </button>
          )}
        </div>

        <div className="sidebar-bottom">
          <button
            className={`nav-item ${archivedView ? "active" : ""}`}
            onClick={() => {
              setArchivedView((value) => !value);
              setNextCursor(null);
              void reloadThreads();
            }}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 7h18v3H3zM5 10h14v10H5zM9 14h6" />
            </svg>
            {archivedView ? "返回最近对话" : "已归档"}
          </button>
          <button
            className={`nav-item ${view === "plugins" ? "active" : ""}`}
            onClick={() => setView("plugins")}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10 3h4v3.2a2 2 0 1 0 4 0V6h3v4h-2.2a2 2 0 1 0 0 4H21v4h-4v-2.2a2 2 0 1 0-4 0V18h-4v-3.2a2 2 0 1 1-4 0V15H3v-4h2.2a2 2 0 1 0 0-4H3V3h4v2.2a2 2 0 0 0 4 0V3z" />
            </svg>
            插件
          </button>
          <button
            className={`nav-item ${view === "settings" ? "active" : ""}`}
            onClick={() => setView("settings")}
          >
            <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="3" />
              <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
            </svg>
            设置
          </button>
          <button className="cwd-chip" onClick={pickDirectory} title={cwd || "选择工作目录"}>
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7z" />
            </svg>
            <span className="cwd-chip-text">{cwd ? projectName(cwd) : "选择工作目录"}</span>
          </button>
        </div>
      </aside>

      {view === "chat" ? (
        <section className="chat">
          <header className="topbar">
            <div className="topbar-title">
              <span className="topbar-name">
                {activeThread ? activeThread.title : "新对话"}
              </span>
              <span className="topbar-cwd" title={cwd}>
                {cwd ? projectName(cwd) : "未选择工作目录"}
              </span>
            </div>
            <div className="topbar-right">
              {activeId && (
                <button className="text-button" onClick={() => void forkThread()} disabled={busy}>
                  创建分支
                </button>
              )}
              {contextLabel && (
                <span className="context-chip" title="本回合上下文占用">
                  上下文 {contextLabel}
                </span>
              )}
              <span
                className={`status ${busy ? "is-busy" : ""}`}
                title={busy ? status || "处理中" : "就绪"}
              >
                <span className="status-dot" aria-hidden="true" />
                <span className="status-text">
                  {busy
                    ? status || "处理中"
                    : lastDuration
                      ? `就绪 · 上次 ${(lastDuration / 1000).toFixed(1)} 秒`
                      : "就绪"}
                </span>
              </span>
            </div>
          </header>

          <div
            className="transcript-scroll"
            ref={scrollRef}
            onScroll={() => {
              const el = scrollRef.current;
              if (!el) return;
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
            }}
          >
            <div className="transcript">
              {turns.length === 0 && !historyLoading && (
                <div className="welcome">
                  <h1>今天想让 Codex 做什么？</h1>
                  <p className="welcome-sub">
                    Codex 会在 {cwd ? projectName(cwd) : "你选择的工作目录"} 中读取代码、运行命令并修改文件。
                  </p>
                  <div className="suggestions">
                    {[
                      { title: "解释这个项目", prompt: "解释这个项目的结构" },
                      { title: "找出失败的测试", prompt: "找出并修复失败的测试" },
                      { title: "写一份 README", prompt: "为当前目录写一份 README" },
                      { title: "梳理未提交改动", prompt: "帮我审查当前目录里未提交的改动" },
                    ].map((card) => (
                      <button
                        key={card.title}
                        className="suggestion"
                        onClick={() => setInput(card.prompt)}
                      >
                        {card.title}
                        <span>{card.prompt}</span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
              {historyLoading && <div className="history-loading">正在读取会话历史…</div>}
              {turns.map((turn, turnIndex) => {
                const last = turnIndex === turns.length - 1;
                return (
                  <div key={`${turn.id}-${turnIndex}`} className="turn">
                    <TurnView
                      turn={turn}
                      running={last && turn.status === "inProgress"}
                      showReasoning={showReasoning}
                      autoCollapse={autoCollapse}
                      onError={setError}
                      onRegenerate={
                        last && !busy && turn.status === "completed"
                          ? () => {
                              const user = [...turn.items].reverse().find((item) => item.kind === "user");
                              if (user && user.kind === "user") {
                                setInput(user.text);
                                setTurns((prev) => prev.slice(0, -1));
                              }
                            }
                          : undefined
                      }
                    />
                  </div>
                );
              })}
              {busy && plan.length > 0 && (
                <div className="plan-card">
                  <p className="plan-title">计划</p>
                  <ol>
                    {plan.map((step, index) => (
                      <li key={index} className={step.status.replace("_", "-")}>
                        <span className="plan-mark" aria-hidden="true" />
                        {step.step}
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </div>
          </div>

          <div className="composer-wrap">
            {busy && pendingPrompt && (
              <p className="composer-pending">已排队：{pendingPrompt.slice(0, 60)}</p>
            )}
            <div className="composer">
              <textarea
                ref={inputRef}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    void send();
                  }
                }}
                placeholder={
                  busy
                    ? "回合运行中，输入内容会在下一步插入"
                    : activeId
                      ? "继续对话，或描述下一步任务…"
                      : "向 Codex 提问，或描述要完成的任务…"
                }
                aria-label="消息输入框"
                rows={1}
              />
              <div className="composer-bar">
                <div className="composer-left">
                  <ModelPicker
                    models={models}
                    model={model}
                    effort={effort || "medium"}
                    disabled={busy}
                    onModelChange={(id) => void changeModel(id)}
                    onEffortChange={(value) => void changeEffort(value)}
                  />
                  {effort === "none" && <span className="composer-tag">不显示思考</span>}
                </div>
                <div className="composer-right">
                  <span className="composer-hint">
                    {busy ? "Esc 停止" : "Enter 发送 · Shift+Enter 换行"}
                  </span>
                  {busy ? (
                    <button className="stop" onClick={() => void stop()} aria-label="停止生成">
                      <span className="stop-square" />
                    </button>
                  ) : (
                    <button
                      className="send"
                      onClick={() => void send()}
                      disabled={!input.trim()}
                      aria-label="发送"
                    >
                      <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M12 19V5" />
                        <path d="M5 12l7-7 7 7" />
                      </svg>
                    </button>
                  )}
                </div>
              </div>
            </div>
            <p className="disclaimer">
              Codex 可能会出错，请检查重要信息。当前审批策略：从不询问，沙箱：
              {config?.sandbox_mode ? sandboxText(config.sandbox_mode) : "按配置"}。
            </p>
          </div>
        </section>
      ) : view === "settings" ? (
        <SettingsView
          models={models}
          config={config}
          model={model}
          effort={effort}
          theme={theme}
          cwd={cwd}
          showReasoning={showReasoning}
          autoCollapse={autoCollapse}
          onModelChange={(id) => void changeModel(id)}
          onEffortChange={(value) => void changeEffort(value)}
          onThemeChange={changeTheme}
          onShowReasoningChange={changeShowReasoning}
          onAutoCollapseChange={changeAutoCollapse}
          onPickDirectory={() => void pickDirectory()}
          onReload={() => void reloadConfig()}
          onError={setError}
        />
      ) : (
        <PluginsView onError={setError} cwd={cwd} />
      )}

      {notice && (
        <div className="toast info" role="status">
          <span className="toast-text">{notice}</span>
        </div>
      )}
      {error && (
        <div className="toast" role="alert">
          <span className="toast-text">{error}</span>
          <button className="toast-close" onClick={() => setError("")} aria-label="关闭提示">
            ×
          </button>
        </div>
      )}
    </main>
  );
}

function sandboxText(mode: SandboxMode | string): string {
  if (mode === "read-only") return "只读";
  if (mode === "workspace-write") return "仅工作目录可写";
  if (mode === "danger-full-access") return "完全访问";
  return String(mode);
}

function TurnView({
  turn,
  running,
  showReasoning,
  autoCollapse,
  onError,
  onRegenerate,
}: {
  turn: Turn;
  running: boolean;
  showReasoning: boolean;
  autoCollapse: boolean;
  onError: (message: string) => void;
  onRegenerate?: () => void;
}) {
  type Entry =
    | { type: "group"; key: string; activities: Activity[] }
    | {
        type: "text";
        key: string;
        role: "user" | "assistant";
        text: string;
        final: boolean;
      };
  const entries: Entry[] = [];
  for (const item of turn.items) {
    if (item.kind === "activity") {
      if (!showReasoning && item.activity.kind === "reasoning") continue;
      const last = entries[entries.length - 1];
      if (last && last.type === "group") {
        last.activities.push(item.activity);
      } else {
        entries.push({ type: "group", key: `g-${entries.length}`, activities: [item.activity] });
      }
    } else if (item.kind === "user") {
      entries.push({
        type: "text",
        key: `u-${entries.length}`,
        role: "user",
        text: item.text,
        final: false,
      });
    } else if (item.text.trim() || item.kind === "final") {
      entries.push({
        type: "text",
        key: item.id || `a-${entries.length}`,
        role: "assistant",
        text: item.text,
        final: item.kind === "final",
      });
    }
  }
  const lastGroupIndex = entries.map((entry) => entry.type).lastIndexOf("group");
  const lastAssistantIndex = entries
    .map((entry) => (entry.type === "text" && entry.role === "assistant" ? entry.key : null))
    .filter(Boolean)
    .pop();
  const lastTextIndex = entries.map((entry) => entry.type).lastIndexOf("text");
  const failed = turn.status === "failed";
  const interrupted = turn.status === "interrupted";

  return (
    <>
      {entries.map((entry, index) => {
        if (entry.type === "group") {
          return (
            <ProcessGroup
              key={entry.key}
              activities={entry.activities}
              running={running && index === lastGroupIndex}
              autoCollapse={autoCollapse}
              durationMs={turn.durationMs}
              onError={onError}
            />
          );
        }
        const isLastText = index === lastTextIndex;
        if (entry.role === "user") {
          return (
            <div key={entry.key} className="user-message">
              <div className="user-bubble">{entry.text}</div>
            </div>
          );
        }
        return (
          <article key={entry.key} className={`assistant-message ${entry.final ? "final" : "commentary"}`}>
            <div className="assistant-body markdown">
              {entry.text.trim() ? <Markdown text={entry.text} onError={onError} /> : null}
              {running && isLastText && <span className="caret" aria-hidden="true" />}
            </div>
            {isLastText && !running && entry.text.trim() && (
              <div className="message-actions">
                <button
                  className="message-action"
                  onClick={() => {
                    void copyText(entry.text).then((ok) => {
                      if (!ok) onError("复制失败");
                    });
                  }}
                >
                  复制
                </button>
                {onRegenerate && entry.key === lastAssistantIndex && (
                  <button className="message-action" onClick={onRegenerate}>
                    重新生成
                  </button>
                )}
              </div>
            )}
          </article>
        );
      })}
      {!running && (failed || interrupted) && (
        <p className={`turn-note ${failed ? "bad" : ""}`}>
          {failed ? `本轮失败${turn.error ? `：${turn.error}` : ""}` : "本轮已停止"}
        </p>
      )}
    </>
  );
}
export default App;
