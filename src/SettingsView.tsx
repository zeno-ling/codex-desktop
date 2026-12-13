import { useEffect, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { copyText } from "./clipboard";
import {
  approvalLabel,
  effortLabel,
  sandboxLabel,
  type AccountSnapshot,
  type ConfigSnapshot,
  type ModelInfo,
  type SystemInfo,
  type Theme,
} from "./types";

type Props = {
  models: ModelInfo[];
  config: ConfigSnapshot | null;
  model: string;
  effort: string;
  theme: Theme;
  cwd: string;
  showReasoning: boolean;
  autoCollapse: boolean;
  onModelChange: (id: string) => void;
  onEffortChange: (value: string) => void;
  onThemeChange: (value: Theme) => void;
  onShowReasoningChange: (value: boolean) => void;
  onAutoCollapseChange: (value: boolean) => void;
  onPickDirectory: () => void;
  onReload: () => void;
  onError: (message: string) => void;
};

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="settings-card">
      <h2>{title}</h2>
      {children}
    </section>
  );
}

function Row({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="settings-row">
      <div className="settings-row-text">
        <span className="settings-row-label">{label}</span>
        {hint && <span className="settings-row-hint">{hint}</span>}
      </div>
      <div className="settings-row-control">{children}</div>
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className={`switch ${checked ? "on" : ""}`}
      onClick={() => onChange(!checked)}
    >
      <span className="switch-knob" />
    </button>
  );
}

export default function SettingsView({
  models,
  config,
  model,
  effort,
  theme,
  cwd,
  showReasoning,
  autoCollapse,
  onModelChange,
  onEffortChange,
  onThemeChange,
  onShowReasoningChange,
  onAutoCollapseChange,
  onPickDirectory,
  onReload,
  onError,
}: Props) {
  const [account, setAccount] = useState<AccountSnapshot | null>(null);
  const [system, setSystem] = useState<SystemInfo | null>(null);
  const [accountError, setAccountError] = useState("");

  function loadAccount() {
    setAccountError("");
    invoke<AccountSnapshot>("read_account")
      .then(setAccount)
      .catch((e) => setAccountError(String(e)));
    invoke<SystemInfo>("system_info")
      .then(setSystem)
      .catch((e) => setAccountError(String(e)));
  }

  useEffect(() => {
    loadAccount();
  }, []);

  const modelInfo = models.find((item) => item.id === model) ?? null;
  const efforts = modelInfo?.efforts.length ? modelInfo.efforts : [effort].filter(Boolean);

  async function copy(text: string) {
    const ok = await copyText(text);
    if (!ok) onError("复制失败");
  }

  return (
    <section className="settings">
      <header className="page-head">
        <h1>设置</h1>
        <button
          className="text-button"
          onClick={() => {
            onReload();
            loadAccount();
          }}
        >
          重新读取
        </button>
      </header>

      <div className="settings-body">
        <Section title="模型">
          <Row label="模型" hint="写入 Codex 配置，下一回合生效">
            <select
              value={model}
              onChange={(event) => onModelChange(event.target.value)}
              aria-label="选择模型"
            >
              {!model && <option value="">未设置</option>}
              {models.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.display_name}
                </option>
              ))}
            </select>
          </Row>
          {modelInfo?.description && <p className="settings-note">{modelInfo.description}</p>}
          <Row label="思考强度" hint="越高越深入，响应越慢">
            <select
              value={effort}
              onChange={(event) => onEffortChange(event.target.value)}
              aria-label="思考强度"
            >
              {!efforts.includes(effort) && effort && (
                <option value={effort}>{effortLabel(effort)}</option>
              )}
              {efforts.map((item) => (
                <option key={item} value={item}>
                  {effortLabel(item)}
                </option>
              ))}
            </select>
          </Row>
        </Section>

        <Section title="对话">
          <Row
            label="显示思考摘要"
            hint="在过程活动里显示模型返回的思考摘要。模型可能不提供摘要，内部推理无法恢复。"
          >
            <Toggle
              checked={showReasoning}
              onChange={onShowReasoningChange}
              label="显示思考摘要"
            />
          </Row>
          <Row
            label="结束后自动收起过程"
            hint="回合结束时折叠思考与工具调用，只保留正文。"
          >
            <Toggle
              checked={autoCollapse}
              onChange={onAutoCollapseChange}
              label="结束后自动收起过程"
            />
          </Row>
          <Row label="默认工作目录">
            <button className="path-button" onClick={onPickDirectory} title={cwd}>
              {cwd || "选择目录"}
            </button>
          </Row>
        </Section>

        <Section title="外观">
          <Row label="主题">
            <div className="segmented" role="radiogroup" aria-label="主题">
              {(
                [
                  ["light", "浅色"],
                  ["dark", "深色"],
                  ["system", "跟随系统"],
                ] as [Theme, string][]
              ).map(([value, label]) => (
                <button
                  key={value}
                  role="radio"
                  aria-checked={theme === value}
                  className={theme === value ? "selected" : ""}
                  onClick={() => onThemeChange(value)}
                >
                  {label}
                </button>
              ))}
            </div>
          </Row>
        </Section>

        <Section title="运行环境">
          <div className="key-values">
            <div>
              <span>模型提供商</span>
              <code>{config?.model_provider || "未设置"}</code>
            </div>
            <div>
              <span>审批策略</span>
              <code>{approvalLabel(config?.approval_policy)}</code>
            </div>
            <div>
              <span>沙箱模式</span>
              <code>{sandboxLabel(config?.sandbox_mode ?? null)}</code>
            </div>
            <div>
              <span>配置文件</span>
              <code title={config?.config_path}>{config?.config_path || "未知"}</code>
              {config?.config_path && (
                <button className="link-button" onClick={() => void copy(config.config_path)}>
                  复制路径
                </button>
              )}
            </div>
          </div>
        </Section>

        <Section title="账号">
          {accountError && <p className="settings-note bad">{accountError}</p>}
          {!account && !accountError && <p className="settings-note">正在读取账号…</p>}
          {account && (
            <div className="key-values">
              <div>
                <span>状态</span>
                <code>
                  {account.auth_mode === "provider"
                    ? "使用本机提供商配置"
                    : account.auth_mode === "apikey"
                      ? "已配置 API Key"
                      : account.signed_in
                        ? "已登录"
                        : "未登录"}
                </code>
              </div>
              {account.email && (
                <div>
                  <span>邮箱</span>
                  <code>{account.email}</code>
                </div>
              )}
              {account.plan && (
                <div>
                  <span>套餐</span>
                  <code>{account.plan}</code>
                </div>
              )}
              <p className="settings-note">
                本应用不保存账号或密钥，鉴权完全由本机 Codex CLI 管理；启动时不需要 ChatGPT 账号或 API Key，
                直接使用本机 config.toml 中已配置的模型提供商。
              </p>
            </div>
          )}
        </Section>

        <Section title="关于">
          <div className="key-values">
            <div>
              <span>应用版本</span>
              <code>{system?.app_version || "…"}</code>
            </div>
            <div>
              <span>Codex 版本</span>
              <code>{system?.codex_version || "…"}</code>
            </div>
            <div>
              <span>Codex 路径</span>
              <code title={system?.codex_path}>{system?.codex_path || "…"}</code>
            </div>
            <p className="settings-note">
              快捷键：Ctrl+N 新建对话，Ctrl+, 打开设置，Ctrl+K 搜索对话，Esc 停止生成。
            </p>
          </div>
        </Section>
      </div>
    </section>
  );
}
