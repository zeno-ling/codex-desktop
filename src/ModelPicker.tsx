import { useEffect, useRef, useState } from "react";
import { effortLabel, type ModelInfo } from "./types";

type Props = {
  models: ModelInfo[];
  model: string;
  effort: string;
  disabled?: boolean;
  onModelChange: (id: string) => void;
  onEffortChange: (value: string) => void;
};

/**
 * 官方桌面端的模型选择器：入口在输入框下方，点开是向上展开的列表，
 * 行内展开推理强度，选中后立即写入配置，下一回合生效。
 */
export default function ModelPicker({
  models,
  model,
  effort,
  disabled,
  onModelChange,
  onEffortChange,
}: Props) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  const current = models.find((item) => item.id === model) ?? null;

  useEffect(() => {
    if (!open) return;
    function onPointer(event: PointerEvent) {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const filtered = query.trim()
    ? models.filter((item) =>
        `${item.display_name} ${item.id} ${item.description}`
          .toLowerCase()
          .includes(query.trim().toLowerCase()),
      )
    : models;

  const groups = new Map<string, ModelInfo[]>();
  for (const item of filtered) {
    const key = describeProvider(item);
    groups.set(key, [...(groups.get(key) ?? []), item]);
  }

  return (
    <div className="model-picker" ref={rootRef}>
      <button
        type="button"
        className="model-trigger"
        onClick={() => setOpen((value) => !value)}
        disabled={disabled}
        aria-expanded={open}
        aria-haspopup="listbox"
        title={current?.description || current?.id || model || "选择模型"}
      >
        <span className="model-trigger-name">{current?.display_name || model || "默认模型"}</span>
        <span className="model-trigger-effort">
          {effort === "none" ? "未思考" : `思考 · ${effortLabel(effort)}`}
        </span>
        <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path
            d="M4 10l4-4 4 4"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      </button>

      {open && (
        <div className="model-menu" role="listbox" aria-label="选择模型">
          <div className="model-menu-head">
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索模型"
              aria-label="搜索模型"
            />
          </div>
          <div className="model-menu-list">
            {models.length === 0 && <p className="model-menu-empty">正在读取模型列表…</p>}
            {filtered.length === 0 && models.length > 0 && (
              <p className="model-menu-empty">没有匹配的模型</p>
            )}
            {[...groups.entries()].map(([provider, items]) => (
              <div key={provider} className="model-group">
                <p className="model-group-label">{provider}</p>
                {items.map((item) => {
                  const active = item.id === model;
                  const efforts = item.efforts.length ? item.efforts : [effort];
                  const isExpanded = expanded === item.id;
                  return (
                    <div key={item.id} className={`model-row ${active ? "active" : ""}`}>
                      <button
                        type="button"
                        className="model-row-main"
                        role="option"
                        aria-selected={active}
                        onClick={() => {
                          setExpanded(isExpanded ? null : item.id);
                          if (!active) onModelChange(item.id);
                        }}
                      >
                        <span className="model-row-text">
                          <span className="model-row-name">
                            {item.display_name}
                            {item.is_default && <span className="model-badge">默认</span>}
                          </span>
                          {item.description && (
                            <span className="model-row-desc">{item.description}</span>
                          )}
                        </span>
                        <span className="model-row-effort">
                          {active ? shortEffortLabel(effort) : shortEffortLabel(item.default_effort ?? efforts[0])}
                        </span>
                      </button>
                      {(isExpanded || (active && efforts.length > 1)) && (
                        <div className="model-efforts" role="group" aria-label="思考强度">
                          <p className="model-effort-label">思考强度</p>
                          <div className="model-effort-options">
                            {efforts.map((value) => (
                              <button
                                key={value}
                                type="button"
                                className={`model-effort-option ${active && value === effort ? "selected" : ""}`}
                                onClick={() => {
                                  if (!active) onModelChange(item.id);
                                  onEffortChange(value);
                                }}
                                title={item.effort_labels[value] || effortLabel(value)}
                              >
                                <span>{effortLabel(value)}</span>
                                {item.effort_labels[value] && (
                                  <span className="model-effort-desc">
                                    {item.effort_labels[value]}
                                  </span>
                                )}
                              </button>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
          <p className="model-menu-foot">切换模型会写入 Codex 配置，下一回合生效。</p>
        </div>
      )}
    </div>
  );
}

function shortEffortLabel(effort: string | null): string {
  if (!effort || effort === "none") return "未思考";
  return effortLabel(effort);
}

function describeProvider(model: ModelInfo): string {
  if (model.provider) return model.provider;
  const slug = model.id.split("/")[0];
  return slug.includes("-") ? slug : "Codex";
}
