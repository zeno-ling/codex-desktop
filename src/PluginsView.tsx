import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { McpServerInfo, PluginInfo, SkillInfo } from "./types";

type Props = {
  onError: (message: string) => void;
  cwd: string;
};

type Tab = "installed" | "browse" | "skills" | "mcp";

const MCP_STATUS: Record<string, string> = {
  connected: "已连接",
  starting: "启动中",
  notStarted: "未启动",
  authenticationRequired: "需要登录",
  failed: "连接失败",
  cancelled: "已取消",
  disabled: "已停用",
};

export default function PluginsView({ onError, cwd }: Props) {
  const [tab, setTab] = useState<Tab>("installed");
  const [plugins, setPlugins] = useState<PluginInfo[] | null>(null);
  const [skills, setSkills] = useState<SkillInfo[] | null>(null);
  const [servers, setServers] = useState<McpServerInfo[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [query, setQuery] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [marketplace, setMarketplace] = useState("全部");

  async function loadPlugins() {
    setLoading(true);
    setLoadError("");
    try {
      setPlugins(await invoke<PluginInfo[]>("list_plugins"));
    } catch (error) {
      setLoadError(String(error));
    } finally {
      setLoading(false);
    }
  }

  async function loadSkills() {
    setLoading(true);
    setLoadError("");
    try {
      setSkills(await invoke<SkillInfo[]>("list_skills", { cwd: cwd || null }));
    } catch (error) {
      setLoadError(String(error));
    } finally {
      setLoading(false);
    }
  }

  async function loadServers() {
    setLoading(true);
    setLoadError("");
    try {
      setServers(await invoke<McpServerInfo[]>("list_mcp_servers"));
    } catch (error) {
      setLoadError(String(error));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (tab === "skills") void loadSkills();
    else if (tab === "mcp") void loadServers();
    else void loadPlugins();
  }, [tab]);

  useEffect(() => {
    if (!note) return;
    const timer = window.setTimeout(() => setNote(""), 3500);
    return () => window.clearTimeout(timer);
  }, [note]);

  async function install(plugin: PluginInfo) {
    setBusyId(plugin.id);
    setNote("");
    try {
      await invoke("install_plugin", {
        pluginName: plugin.name,
        marketplacePath: plugin.marketplace_path,
        marketplaceName: plugin.marketplace,
      });
      setNote(`已安装 ${plugin.name}`);
      await loadPlugins();
    } catch (error) {
      onError(`安装失败：${error}`);
    } finally {
      setBusyId(null);
    }
  }

  async function uninstall(plugin: PluginInfo) {
    if (confirmId !== plugin.id) {
      setConfirmId(plugin.id);
      return;
    }
    setConfirmId(null);
    setBusyId(plugin.id);
    setNote("");
    try {
      await invoke("uninstall_plugin", { pluginId: plugin.id });
      setNote(`已卸载 ${plugin.name}`);
      await loadPlugins();
    } catch (error) {
      onError(`卸载失败：${error}`);
    } finally {
      setBusyId(null);
    }
  }

  async function reloadMcp() {
    setNote("");
    try {
      await invoke("reload_mcp_servers");
      setNote("已重新加载 MCP 服务器");
      await loadServers();
    } catch (error) {
      onError(`重新加载失败：${error}`);
    }
  }

  const marketplaces = ["全部", ...new Set((plugins ?? []).map((plugin) => plugin.marketplace))];
  const filtered = (plugins ?? []).filter((plugin) => {
    if (tab === "installed" && !plugin.installed) return false;
    if (tab === "browse" && plugin.installed) return false;
    if (marketplace !== "全部" && plugin.marketplace !== marketplace) return false;
    if (!query.trim()) return true;
    const haystack = `${plugin.name} ${plugin.description} ${plugin.marketplace} ${plugin.developer ?? ""}`;
    return haystack.toLowerCase().includes(query.trim().toLowerCase());
  });

  const footer =
    tab === "installed" || tab === "browse"
      ? `${filtered.length} 个插件`
      : tab === "skills"
        ? `${skills?.length ?? 0} 个技能`
        : `${servers?.length ?? 0} 个服务器`;

  return (
    <section className="page">
      <header className="page-head">
        <h1>插件</h1>
        <div className="page-head-actions">
          {note && <span className="page-note">{note}</span>}
          <button
            className="text-button"
            onClick={() => {
              if (tab === "skills") void loadSkills();
              else if (tab === "mcp") void loadServers();
              else void loadPlugins();
            }}
            disabled={loading}
          >
            {loading ? "正在读取…" : "刷新"}
          </button>
        </div>
      </header>

      <div className="page-tabs" role="tablist">
        {(
          [
            ["installed", "已安装"],
            ["browse", "可安装"],
            ["skills", "技能"],
            ["mcp", "MCP"],
          ] as [Tab, string][]
        ).map(([value, label]) => (
          <button
            key={value}
            role="tab"
            aria-selected={tab === value}
            className={tab === value ? "active" : ""}
            onClick={() => {
              setTab(value);
              setQuery("");
              setConfirmId(null);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      {(tab === "installed" || tab === "browse") && (
        <div className="page-toolbar">
          <input
            className="filter"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索插件、作者或市场"
            aria-label="搜索插件"
          />
          <select
            value={marketplace}
            onChange={(event) => setMarketplace(event.target.value)}
            aria-label="插件市场"
          >
            {marketplaces.map((item) => (
              <option key={item} value={item}>
                {item}
              </option>
            ))}
          </select>
        </div>
      )}

      {(tab === "skills" || tab === "mcp") && (
        <div className="page-toolbar">
          <input
            className="filter"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={tab === "skills" ? "搜索技能" : "搜索 MCP 服务器"}
            aria-label="搜索"
          />
          {tab === "mcp" && (
            <button className="text-button" onClick={() => void reloadMcp()}>
              重新加载
            </button>
          )}
        </div>
      )}

      <div className="page-scroll">
        {loadError && (
          <div className="page-empty">
            <p>读取失败</p>
            <p className="page-error">{loadError}</p>
            <button
              className="text-button"
              onClick={() => {
                if (tab === "skills") void loadSkills();
                else if (tab === "mcp") void loadServers();
                else void loadPlugins();
              }}
            >
              重试
            </button>
          </div>
        )}
        {!loadError && loading && (
          <div className="page-empty">正在读取…</div>
        )}

        {(tab === "installed" || tab === "browse") && !loading && !loadError && (
          <div className="plugin-grid">
            {filtered.map((plugin) => (
              <article key={plugin.id} className="plugin-card">
                <div className="plugin-head">
                  <span
                    className="plugin-logo"
                    style={plugin.brand_color ? { background: plugin.brand_color } : undefined}
                    aria-hidden="true"
                  >
                    {plugin.name.slice(0, 1).toUpperCase()}
                  </span>
                  <div className="plugin-title">
                    <span className="plugin-name">{plugin.name}</span>
                    <span className="plugin-meta">
                      {plugin.developer || plugin.marketplace}
                      {plugin.version ? ` · v${plugin.version}` : ""}
                    </span>
                  </div>
                </div>
                <p className="plugin-desc">{plugin.description || "没有描述"}</p>
                {plugin.skills && plugin.skills.length > 0 && (
                  <div className="plugin-skills">
                    {plugin.skills.slice(0, 4).map((skill) => (
                      <span key={skill} className="chip">
                        {skill}
                      </span>
                    ))}
                  </div>
                )}
                <div className="plugin-foot">
                  {plugin.installed ? (
                    confirmId === plugin.id ? (
                      <>
                        <button
                          className="mini-button danger"
                          onClick={() => void uninstall(plugin)}
                        >
                          确认卸载
                        </button>
                        <button className="mini-button" onClick={() => setConfirmId(null)}>
                          取消
                        </button>
                      </>
                    ) : (
                      <>
                        <span className="chip ok">{plugin.enabled ? "已启用" : "已停用"}</span>
                        <button className="mini-button" onClick={() => void uninstall(plugin)}>
                          卸载
                        </button>
                      </>
                    )
                  ) : (
                    <button
                      className="mini-button primary"
                      onClick={() => void install(plugin)}
                      disabled={busyId === plugin.id}
                    >
                      {busyId === plugin.id ? "正在安装…" : "安装"}
                    </button>
                  )}
                </div>
              </article>
            ))}
            {filtered.length === 0 && (
              <div className="page-empty">
                {tab === "installed" ? "还没有安装插件" : "没有可安装的插件"}
              </div>
            )}
          </div>
        )}

        {tab === "skills" && !loading && !loadError && (
          <div className="list-table">
            {(skills ?? [])
              .filter((skill) =>
                query.trim()
                  ? `${skill.name} ${skill.displayName} ${skill.description}`
                      .toLowerCase()
                      .includes(query.trim().toLowerCase())
                  : true,
              )
              .map((skill) => (
                <div key={`${skill.scope}-${skill.name}`} className="list-row">
                  <div>
                    <span className="row-title">{skill.displayName || skill.name}</span>
                    <span className="row-sub">{skill.description || "没有描述"}</span>
                  </div>
                  <div className="row-tags">
                    <span className="chip">{scopeLabel(skill.scope, cwd)}</span>
                    <span className={`chip ${skill.enabled ? "ok" : ""}`}>
                      {skill.enabled ? "已启用" : "已停用"}
                    </span>
                  </div>
                </div>
              ))}
            {(skills ?? []).length === 0 && <div className="page-empty">没有可用技能</div>}
          </div>
        )}

        {tab === "mcp" && !loading && !loadError && (
          <div className="list-table">
            {(servers ?? [])
              .filter((server) =>
                query.trim()
                  ? server.name.toLowerCase().includes(query.trim().toLowerCase())
                  : true,
              )
              .map((server) => (
                <div key={server.name} className="list-row">
                  <div>
                    <span className="row-title">{server.name}</span>
                    <span className="row-sub">
                      {server.toolCount} 个工具 · {server.resourceCount} 个资源
                      {server.pluginId ? ` · 来自 ${server.pluginId}` : ""}
                    </span>
                  </div>
                  <div className="row-tags">
                    {server.authStatus && server.authStatus !== "none" && (
                      <span className="chip">{server.authStatus}</span>
                    )}
                    <span className={`chip ${server.status === "connected" ? "ok" : ""}`}>
                      {MCP_STATUS[server.status] ?? server.status}
                    </span>
                  </div>
                </div>
              ))}
            {(servers ?? []).length === 0 && <div className="page-empty">没有配置 MCP 服务器</div>}
          </div>
        )}
      </div>

      <footer className="page-foot">{footer}</footer>
    </section>
  );
}

function scopeLabel(scope: string, cwd: string): string {
  if (!scope) return "用户";
  if (cwd && scope === cwd) return "当前项目";
  if (scope.includes("/.codex/")) return "用户";
  if (scope.startsWith("/")) {
    const parts = scope.split("/").filter(Boolean);
    return parts[parts.length - 1] || scope;
  }
  return scope;
}
