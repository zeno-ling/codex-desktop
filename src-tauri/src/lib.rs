use std::collections::HashMap;
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{oneshot, Mutex};

#[derive(Default, Clone)]
struct AppState {
    server: Arc<Mutex<Option<Arc<Server>>>>,
}

/// 当前正在执行的回合：插话和停止都按会话与回合寻址。
#[derive(Clone)]
struct ActiveTurn {
    thread_id: String,
    turn_id: String,
}

struct Server {
    stdin: Mutex<ChildStdin>,
    _child: Mutex<Child>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Value>>>,
    next_id: AtomicU64,
    active_turn: Mutex<Option<ActiveTurn>>,
}

impl Server {
    async fn request(&self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);

        let mut payload = serde_json::to_vec(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .map_err(|e| format!("序列化请求失败：{}", e))?;
        payload.push(b'\n');

        {
            let mut stdin = self.stdin.lock().await;
            stdin
                .write_all(&payload)
                .await
                .map_err(|e| format!("写入 codex 失败：{}", e))?;
            stdin
                .flush()
                .await
                .map_err(|e| format!("写入 codex 失败：{}", e))?;
        }

        match tokio::time::timeout(std::time::Duration::from_secs(120), rx).await {
            Ok(Ok(value)) => {
                if let Some(error) = value.get("error") {
                    let message = error
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("codex 请求失败");
                    return Err(message.to_string());
                }
                Ok(value.get("result").cloned().unwrap_or(Value::Null))
            }
            Ok(Err(_)) => Err("codex 连接已断开".to_string()),
            Err(_) => {
                self.pending.lock().await.remove(&id);
                Err(format!("codex 响应超时：{}", method))
            }
        }
    }
}

fn str_field(value: &Value, key: &str) -> Option<String> {
    value.get(key).and_then(Value::as_str).map(str::to_string)
}

fn opt_str_field(value: &Value, key: &str) -> Option<String> {
    match value.get(key) {
        Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
        _ => None,
    }
}

/* ---------------- 事件模型 ---------------- */

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
enum Event {
    ThreadStarted {
        thread_id: String,
        cwd: Option<String>,
        title: Option<String>,
    },
    TurnStarted {
        turn_id: String,
    },
    Item {
        item: Value,
        turn_id: String,
    },
    ReasoningDelta {
        item_id: String,
        text: String,
    },
    AgentDelta {
        item_id: String,
        text: String,
    },
    Status {
        text: String,
    },
    Plan {
        plan: Value,
    },
    Diff {
        diff: String,
    },
    Compacted,
    Error {
        text: String,
    },
    Stopped,
    Usage {
        used: u64,
        window: Option<u64>,
    },
    Done {
        duration_ms: Option<u64>,
        status: String,
    },
}

fn emit(app: &AppHandle, event: Event) {
    let _ = app.emit("codex-event", event);
}

async fn ensure_server(app: &AppHandle, state: &AppState) -> Result<Arc<Server>, String> {
    let mut guard = state.server.lock().await;
    if let Some(server) = guard.as_ref() {
        return Ok(server.clone());
    }

    let mut child = Command::new("codex")
        .arg("app-server")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("无法启动 codex app-server：{}", e))?;

    let stdin = child.stdin.take().ok_or("无法获取 codex 标准输入")?;
    let stdout = child.stdout.take().ok_or("无法获取 codex 标准输出")?;
    let stderr = child.stderr.take();

    let server = Arc::new(Server {
        stdin: Mutex::new(stdin),
        _child: Mutex::new(child),
        pending: Mutex::new(HashMap::new()),
        next_id: AtomicU64::new(1),
        active_turn: Mutex::new(None),
    });

    if let Some(stderr) = stderr {
        let app_handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut lines = BufReader::new(stderr).lines();
            let mut tail: Vec<String> = Vec::new();
            while let Ok(Some(line)) = lines.next_line().await {
                tail.push(line);
                if tail.len() > 20 {
                    tail.remove(0);
                }
            }
            if !tail.is_empty() {
                let _ = app_handle.emit("codex-log", tail);
            }
        });
    }

    tauri::async_runtime::spawn(read_loop(
        app.clone(),
        server.clone(),
        state.server.clone(),
        stdout,
    ));

    server
        .request(
            "initialize",
            json!({
                "clientInfo": {
                    "name": "codex-desktop",
                    "title": "Codex Desktop",
                    "version": env!("CARGO_PKG_VERSION")
                },
                "capabilities": {
                    "experimentalApi": true
                }
            }),
        )
        .await?;

    *guard = Some(server.clone());
    Ok(server)
}

async fn read_loop(
    app: AppHandle,
    server: Arc<Server>,
    server_slot: Arc<Mutex<Option<Arc<Server>>>>,
    stdout: ChildStdout,
) {
    let mut lines = BufReader::new(stdout).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };

        if value.get("method").is_none() {
            if let Some(id) = value.get("id").and_then(Value::as_u64) {
                if let Some(tx) = server.pending.lock().await.remove(&id) {
                    let _ = tx.send(value);
                    continue;
                }
            }
        }

        // 服务端发起的审批或提问请求：桌面端固定使用 never，直接拒绝以免阻塞。
        if let Some(id) = value.get("id") {
            if value.get("method").is_some() {
                let reply = json!({
                    "jsonrpc": "2.0",
                    "id": id,
                    "error": { "code": -32601, "message": "该请求没有对应的桌面端处理" }
                });
                let mut payload = serde_json::to_vec(&reply).unwrap_or_default();
                payload.push(b'\n');
                let mut stdin = server.stdin.lock().await;
                let _ = stdin.write_all(&payload).await;
                let _ = stdin.flush().await;
                continue;
            }
        }

        handle_notification(&app, &server, value).await;
    }

    let mut guard = server_slot.lock().await;
    if let Some(current) = guard.as_ref() {
        if Arc::ptr_eq(current, &server) {
            *guard = None;
        }
    }
    drop(guard);

    emit(
        &app,
        Event::Error {
            text: "codex 服务已断开".to_string(),
        },
    );
    emit(
        &app,
        Event::Done {
            duration_ms: None,
            status: "failed".to_string(),
        },
    );
}

fn item_label(item: &Value) -> String {
    match item.get("type").and_then(Value::as_str).unwrap_or_default() {
        "commandExecution" => {
            let command = item.get("command").and_then(Value::as_str).unwrap_or_default();
            format!("执行命令：{}", first_line_short(command))
        }
        "mcpToolCall" => {
            let server = item.get("server").and_then(Value::as_str).unwrap_or_default();
            let tool = item.get("tool").and_then(Value::as_str).unwrap_or_default();
            format!("调用工具：{} / {}", server, tool)
        }
        "fileChange" => "修改文件".to_string(),
        "webSearch" => {
            let query = item.get("query").and_then(Value::as_str).unwrap_or_default();
            format!("搜索网页：{}", first_line_short(query))
        }
        "collabAgentToolCall" => "调度子代理".to_string(),
        "imageView" => "查看图片".to_string(),
        "imageGeneration" => "生成图片".to_string(),
        "plan" => "更新计划".to_string(),
        _ => "执行工具".to_string(),
    }
}

fn first_line_short(text: &str) -> String {
    let first = text.lines().next().unwrap_or("");
    let short: String = first.chars().take(90).collect();
    if first.chars().count() > 90 {
        format!("{}…", short)
    } else {
        short
    }
}

async fn handle_notification(app: &AppHandle, server: &Server, value: Value) {
    let method = value.get("method").and_then(Value::as_str).unwrap_or("");
    let params = value.get("params").cloned().unwrap_or(Value::Null);

    match method {
        "thread/started" => {
            let thread = params.get("thread").cloned().unwrap_or(Value::Null);
            if let Some(thread_id) = thread.get("id").and_then(Value::as_str) {
                emit(
                    app,
                    Event::ThreadStarted {
                        thread_id: thread_id.to_string(),
                        cwd: opt_str_field(&thread, "cwd"),
                        title: opt_str_field(&thread, "name").or_else(|| {
                            thread
                                .get("preview")
                                .and_then(Value::as_str)
                                .filter(|p| !p.trim().is_empty())
                                .map(str::to_string)
                        }),
                    },
                );
            }
        }
        "turn/started" => {
            let thread_id = params
                .get("threadId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let turn_id = params
                .get("turn")
                .and_then(|t| t.get("id"))
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            if !thread_id.is_empty() && !turn_id.is_empty() {
                *server.active_turn.lock().await = Some(ActiveTurn {
                    thread_id,
                    turn_id: turn_id.clone(),
                });
            }
            emit(
                app,
                Event::TurnStarted {
                    turn_id: turn_id.clone(),
                },
            );
            emit(
                app,
                Event::Status {
                    text: "Codex 正在思考…".to_string(),
                },
            );
        }
        "item/started" | "item/completed" => {
            let Some(item) = params.get("item").cloned() else {
                return;
            };
            let turn_id = params
                .get("turnId")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
            if method == "item/completed" {
                match item_type {
                    "commandExecution"
                    | "mcpToolCall"
                    | "fileChange"
                    | "webSearch"
                    | "collabAgentToolCall"
                    | "imageView"
                    | "imageGeneration" => {
                        emit(
                            app,
                            Event::Status {
                                text: item_label(&item),
                            },
                        );
                    }
                    _ => {}
                }
            }
            emit(
                app,
                Event::Item {
                    item,
                    turn_id,
                },
            );
        }
        "item/agentMessage/delta" => {
            if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                if !delta.is_empty() {
                    emit(
                        app,
                        Event::AgentDelta {
                            item_id: str_field(&params, "itemId").unwrap_or_default(),
                            text: delta.to_string(),
                        },
                    );
                }
            }
        }
        "item/reasoning/summaryTextDelta" => {
            if let Some(delta) = params.get("delta").and_then(Value::as_str) {
                if !delta.is_empty() {
                    emit(
                        app,
                        Event::ReasoningDelta {
                            item_id: str_field(&params, "itemId").unwrap_or_default(),
                            text: delta.to_string(),
                        },
                    );
                }
            }
        }
        "turn/plan/updated" => {
            emit(
                app,
                Event::Plan {
                    plan: params.get("plan").cloned().unwrap_or(Value::Array(vec![])),
                },
            );
        }
        "turn/diff/updated" => {
            if let Some(diff) = params.get("diff").and_then(Value::as_str) {
                emit(
                    app,
                    Event::Diff {
                        diff: diff.to_string(),
                    },
                );
            }
        }
        "thread/compacted" => {
            emit(app, Event::Compacted);
        }
        "thread/tokenUsage/updated" => {
            let usage = params.get("tokenUsage").cloned().unwrap_or(Value::Null);
            let used = usage
                .pointer("/last/totalTokens")
                .or_else(|| usage.pointer("/total/totalTokens"))
                .or_else(|| usage.pointer("/last/inputTokens"))
                .and_then(Value::as_u64)
                .unwrap_or(0);
            let window = usage.get("modelContextWindow").and_then(Value::as_u64);
            if used > 0 {
                emit(app, Event::Usage { used, window });
            }
        }
        "turn/completed" => {
            let turn = params.get("turn");
            let status = turn
                .and_then(|t| t.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("completed")
                .to_string();
            let message = turn
                .and_then(|t| t.get("error"))
                .and_then(|e| e.get("message"))
                .and_then(Value::as_str)
                .map(str::to_string);
            let duration_ms = turn
                .and_then(|t| t.get("durationMs"))
                .and_then(Value::as_u64);
            *server.active_turn.lock().await = None;

            if status == "interrupted" {
                emit(app, Event::Stopped);
            } else {
                if status == "failed" {
                    emit(
                        app,
                        Event::Error {
                            text: message.unwrap_or_else(|| "任务失败".to_string()),
                        },
                    );
                }
                emit(
                    app,
                    Event::Done {
                        duration_ms,
                        status,
                    },
                );
            }
        }
        "error" => {
            let will_retry = params
                .get("willRetry")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            if will_retry {
                emit(
                    app,
                    Event::Status {
                        text: "连接中断，正在重试…".to_string(),
                    },
                );
            } else {
                let text = params
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("Codex 出错");
                emit(
                    app,
                    Event::Error {
                        text: text.to_string(),
                    },
                );
            }
        }
        _ => {}
    }
}

/* ---------------- 命令 ---------------- */

#[tauri::command]
async fn pick_directory(app: AppHandle) -> Result<Option<String>, String> {
    let selected = app.dialog().file().blocking_pick_folder();
    Ok(selected
        .and_then(|p| p.into_path().ok())
        .map(|p| p.to_string_lossy().into_owned()))
}

/// 同一个 app-server 进程内按 thread 串行执行；不同会话之间不阻塞 UI。
#[tauri::command]
async fn start_chat(
    app: AppHandle,
    state: State<'_, AppState>,
    prompt: String,
    thread_id: Option<String>,
    cwd: Option<String>,
    effort: Option<String>,
    model: Option<String>,
    approval_policy: Option<String>,
) -> Result<String, String> {
    let server = ensure_server(&app, &state).await?;

    let mut params = json!({});
    if let Some(dir) = cwd.as_deref().filter(|dir| !dir.is_empty()) {
        params["cwd"] = Value::String(dir.to_string());
    }
    if let Some(policy) = approval_policy
        .as_deref()
        .filter(|value| !value.is_empty())
    {
        params["approvalPolicy"] = Value::String(policy.to_string());
    }
    if let Some(model) = model.as_deref().filter(|value| !value.is_empty()) {
        params["model"] = Value::String(model.to_string());
    }

    let existing = thread_id.as_deref().filter(|id| !id.is_empty());
    let thread = match existing {
        Some(id) => {
            let mut resume = params.clone();
            resume["threadId"] = Value::String(id.to_string());
            // 会话已存在时沿用其工作目录，避免 prompt 里的相对路径指向别处。
            if let Some(obj) = resume.as_object_mut() {
                obj.remove("cwd");
            }
            server.request("thread/resume", resume).await?
        }
        None => server.request("thread/start", params).await?,
    };
    let thread_id = thread
        .get("thread")
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .ok_or("codex 未返回会话 ID")?
        .to_string();

    emit(
        &app,
        Event::ThreadStarted {
            thread_id: thread_id.clone(),
            cwd: cwd.clone(),
            title: None,
        },
    );

    let mut turn = json!({
        "threadId": thread_id,
        "input": [{
            "type": "text",
            "text": prompt,
            "text_elements": []
        }]
    });
    if let Some(effort) = effort.as_deref().filter(|value| !value.is_empty()) {
        turn["effort"] = Value::String(effort.to_string());
    }
    if let Some(model) = model.as_deref().filter(|value| !value.is_empty()) {
        turn["model"] = Value::String(model.to_string());
    }
    server.request("turn/start", turn).await?;
    Ok(thread_id)
}

/// 回合运行中把补充消息插进当前回合，官方桌面端的「继续输入」行为。
#[tauri::command]
async fn steer_chat(state: State<'_, AppState>, prompt: String) -> Result<(), String> {
    let server = {
        let guard = state.server.lock().await;
        match guard.as_ref() {
            Some(server) => server.clone(),
            None => return Err("codex 尚未启动".to_string()),
        }
    };
    let active = server
        .active_turn
        .lock()
        .await
        .clone()
        .ok_or("没有正在运行的回合")?;
    server
        .request(
            "turn/steer",
            json!({
                "threadId": active.thread_id,
                "expectedTurnId": active.turn_id,
                "input": [{
                    "type": "text",
                    "text": prompt,
                    "text_elements": []
                }]
            }),
        )
        .await?;
    Ok(())
}

fn convert_item(item: &Value) -> Value {
    let item_type = item.get("type").and_then(Value::as_str).unwrap_or_default();
    match item_type {
        "userMessage" => json!({
            "type": "userMessage",
            "text": item
                .get("content")
                .and_then(Value::as_array)
                .map(|parts| {
                    parts
                        .iter()
                        .filter_map(|part| part.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n")
                })
                .unwrap_or_default()
        }),
        "reasoning" => {
            let summary = item
                .get("summary")
                .and_then(Value::as_array)
                .map(|parts| {
                    parts
                        .iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("\n\n")
                })
                .unwrap_or_default();
            let content = item
                .get("content")
                .and_then(Value::as_array)
                .map(|parts| {
                    parts
                        .iter()
                        .filter_map(|part| part.get("text").and_then(Value::as_str))
                        .collect::<Vec<_>>()
                        .join("\n\n")
                })
                .unwrap_or_default();
            json!({ "type": "reasoning", "text": summary, "content": content })
        }
        _ => item.clone(),
    }
}

#[tauri::command]
async fn read_thread(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<Value, String> {
    let server = ensure_server(&app, &state).await?;
    let result = server
        .request(
            "thread/read",
            json!({ "threadId": thread_id, "includeTurns": true }),
        )
        .await?;
    let thread = result.get("thread").cloned().unwrap_or(Value::Null);

    let mut turns = Vec::new();
    for turn in thread
        .get("turns")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
    {
        let items = turn
            .get("items")
            .and_then(Value::as_array)
            .map(|items| items.iter().map(convert_item).collect::<Vec<_>>())
            .unwrap_or_default();
        turns.push(json!({
            "id": turn.get("id").cloned().unwrap_or(Value::Null),
            "status": turn.get("status").cloned().unwrap_or(Value::Null),
            "durationMs": turn.get("durationMs").cloned().unwrap_or(Value::Null),
            "items": items
        }));
    }

    Ok(json!({
        "id": thread.get("id").cloned().unwrap_or(Value::Null),
        "cwd": thread.get("cwd").cloned().unwrap_or(Value::Null),
        "name": thread.get("name").cloned().unwrap_or(Value::Null),
        "preview": thread.get("preview").cloned().unwrap_or(Value::Null),
        "model": thread.get("model").cloned().unwrap_or(Value::Null),
        "reasoningEffort": thread.get("reasoningEffort").cloned().unwrap_or(Value::Null),
        "turns": turns
    }))
}

#[derive(Serialize)]
struct ThreadSummary {
    id: String,
    title: String,
    cwd: Option<String>,
    updated_at: Option<i64>,
    model: Option<String>,
    archived: bool,
}

fn thread_title(thread: &Value) -> String {
    if let Some(name) = opt_str_field(thread, "name") {
        return name;
    }
    if let Some(preview) = opt_str_field(thread, "preview") {
        return first_line_short(&preview);
    }
    "未命名对话".to_string()
}

#[tauri::command]
async fn list_threads(
    app: AppHandle,
    state: State<'_, AppState>,
    archived: Option<bool>,
    search: Option<String>,
    cursor: Option<String>,
    limit: Option<u32>,
) -> Result<Value, String> {
    let server = ensure_server(&app, &state).await?;
    let mut params = json!({
        "sortKey": "recency_at",
        "sortDirection": "desc",
        "limit": limit.unwrap_or(60),
        "archived": archived.unwrap_or(false)
    });
    if let Some(search) = search.filter(|value| !value.trim().is_empty()) {
        params["searchTerm"] = Value::String(search);
    }
    if let Some(cursor) = cursor.filter(|value| !value.is_empty()) {
        params["cursor"] = Value::String(cursor);
    }
    let result = server.request("thread/list", params).await?;
    let data = result
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let threads: Vec<ThreadSummary> = data
        .iter()
        .filter_map(|thread| {
            let id = thread.get("id").and_then(Value::as_str)?;
            if id.is_empty() {
                return None;
            }
            Some(ThreadSummary {
                id: id.to_string(),
                title: thread_title(thread),
                cwd: opt_str_field(thread, "cwd"),
                updated_at: thread
                    .get("recencyAt")
                    .or_else(|| thread.get("updatedAt"))
                    .or_else(|| thread.get("createdAt"))
                    .and_then(Value::as_i64),
                model: opt_str_field(thread, "model"),
                archived: archived.unwrap_or(false),
            })
        })
        .collect();
    Ok(json!({
        "threads": threads,
        "nextCursor": result.get("nextCursor").cloned().unwrap_or(Value::Null)
    }))
}

#[tauri::command]
async fn rename_thread(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    name: String,
) -> Result<(), String> {
    let server = ensure_server(&app, &state).await?;
    server
        .request(
            "thread/name/set",
            json!({ "threadId": thread_id, "name": name }),
        )
        .await?;
    Ok(())
}

#[tauri::command]
async fn set_thread_archived(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
    archived: bool,
) -> Result<(), String> {
    let server = ensure_server(&app, &state).await?;
    let method = if archived {
        "thread/archive"
    } else {
        "thread/unarchive"
    };
    server
        .request(method, json!({ "threadId": thread_id }))
        .await?;
    Ok(())
}

#[tauri::command]
async fn fork_thread(
    app: AppHandle,
    state: State<'_, AppState>,
    thread_id: String,
) -> Result<String, String> {
    let server = ensure_server(&app, &state).await?;
    let result = server
        .request("thread/fork", json!({ "threadId": thread_id }))
        .await?;
    result
        .get("thread")
        .and_then(|value| value.get("id"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .ok_or("codex 未返回新会话 ID".to_string())
}

#[derive(Serialize)]
struct ConfigSnapshot {
    model: Option<String>,
    model_provider: Option<String>,
    effort: Option<String>,
    approval_policy: Value,
    sandbox_mode: Option<String>,
    config_path: String,
}

#[tauri::command]
async fn read_config(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<ConfigSnapshot, String> {
    let server = ensure_server(&app, &state).await?;
    let result = server
        .request("config/read", json!({ "includeLayers": false }))
        .await?;
    let config = result.get("config").cloned().unwrap_or(Value::Null);
    let config_path = result
        .get("origins")
        .and_then(|origins| origins.get("config_toml"))
        .and_then(|value| value.get("path"))
        .and_then(Value::as_str)
        .map(str::to_string)
        .or_else(|| {
            std::env::var("CODEX_HOME")
                .map(|home| format!("{}/config.toml", home))
                .ok()
        })
        .or_else(|| {
            std::env::var("HOME")
                .map(|home| format!("{}/.codex/config.toml", home))
                .ok()
        })
        .unwrap_or_default();

    Ok(ConfigSnapshot {
        model: str_field(&config, "model"),
        model_provider: str_field(&config, "model_provider"),
        effort: str_field(&config, "model_reasoning_effort"),
        approval_policy: config
            .get("approval_policy")
            .cloned()
            .unwrap_or(Value::Null),
        sandbox_mode: str_field(&config, "sandbox_mode"),
        config_path,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelInfo {
    id: String,
    display_name: String,
    description: String,
    efforts: Vec<String>,
    effort_labels: HashMap<String, String>,
    default_effort: Option<String>,
    is_default: bool,
    provider: Option<String>,
}

#[tauri::command]
async fn list_models(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<ModelInfo>, String> {
    let server = ensure_server(&app, &state).await?;
    let result = server
        .request("model/list", json!({ "limit": 200 }))
        .await?;
    let data = result
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();

    Ok(data
        .iter()
        .filter_map(|model| {
            let id = model.get("id").and_then(Value::as_str)?;
            if model.get("hidden").and_then(Value::as_bool).unwrap_or(false) {
                return None;
            }
            let mut efforts = Vec::new();
            let mut effort_labels = HashMap::new();
            if let Some(options) = model
                .get("supportedReasoningEfforts")
                .and_then(Value::as_array)
            {
                for option in options {
                    if let Some(effort) = option.get("reasoningEffort").and_then(Value::as_str) {
                        efforts.push(effort.to_string());
                        if let Some(description) =
                            option.get("description").and_then(Value::as_str)
                        {
                            effort_labels.insert(effort.to_string(), description.to_string());
                        }
                    }
                }
            }
            Some(ModelInfo {
                id: id.to_string(),
                display_name: model
                    .get("displayName")
                    .and_then(Value::as_str)
                    .unwrap_or(id)
                    .to_string(),
                description: model
                    .get("description")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string(),
                efforts,
                effort_labels,
                default_effort: str_field(model, "defaultReasoningEffort"),
                is_default: model
                    .get("isDefault")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                provider: opt_str_field(model, "provider"),
            })
        })
        .collect())
}

#[tauri::command]
async fn write_config_value(
    app: AppHandle,
    state: State<'_, AppState>,
    key_path: String,
    value: Value,
) -> Result<(), String> {
    let server = ensure_server(&app, &state).await?;
    server
        .request(
            "config/value/write",
            json!({ "keyPath": key_path, "value": value, "mergeStrategy": "upsert" }),
        )
        .await?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PluginInfo {
    id: String,
    name: String,
    description: String,
    marketplace: String,
    marketplace_path: Option<String>,
    installed: bool,
    enabled: bool,
    version: Option<String>,
    category: Option<String>,
    developer: Option<String>,
    brand_color: Option<String>,
    icon_path: Option<String>,
    skills: Vec<String>,
}

fn collect_plugins(result: &Value, plugins: &mut Vec<PluginInfo>) {
    let Some(marketplaces) = result.get("marketplaces").and_then(Value::as_array) else {
        return;
    };
    for marketplace in marketplaces {
        let marketplace_name = marketplace
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let marketplace_path = marketplace.get("path").and_then(Value::as_str);
        let Some(items) = marketplace.get("plugins").and_then(Value::as_array) else {
            continue;
        };
        for item in items {
            let Some(id) = item.get("id").and_then(Value::as_str) else {
                continue;
            };
            if let Some(existing) = plugins.iter_mut().find(|plugin| plugin.id == id) {
                existing.installed |= item
                    .get("installed")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                continue;
            }
            let interface = item.get("interface");
            let description = interface
                .and_then(|value| value.get("shortDescription"))
                .and_then(Value::as_str)
                .or_else(|| {
                    interface
                        .and_then(|value| value.get("longDescription"))
                        .and_then(Value::as_str)
                })
                .unwrap_or_default();
            let skills = item
                .get("skills")
                .and_then(Value::as_array)
                .map(|skills| {
                    skills
                        .iter()
                        .filter_map(|skill| {
                            skill
                                .get("interface")
                                .and_then(|i| i.get("displayName"))
                                .and_then(Value::as_str)
                                .or_else(|| skill.get("name").and_then(Value::as_str))
                        })
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            plugins.push(PluginInfo {
                id: id.to_string(),
                name: item
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or(id)
                    .to_string(),
                description: description.to_string(),
                marketplace: marketplace_name.to_string(),
                marketplace_path: marketplace_path.map(str::to_string),
                installed: item
                    .get("installed")
                    .and_then(Value::as_bool)
                    .unwrap_or(false),
                enabled: item
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                version: str_field(item, "version").or_else(|| str_field(item, "localVersion")),
                category: interface
                    .and_then(|value| value.get("category"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                developer: interface
                    .and_then(|value| value.get("developerName"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                brand_color: interface
                    .and_then(|value| value.get("brandColor"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                icon_path: interface
                    .and_then(|value| value.get("logo"))
                    .and_then(Value::as_str)
                    .map(str::to_string),
                skills,
            });
        }
    }
}

#[tauri::command]
async fn list_plugins(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<PluginInfo>, String> {
    let server = ensure_server(&app, &state).await?;
    let installed = server.request("plugin/installed", json!({})).await?;
    let available = server.request("plugin/list", json!({})).await?;

    let mut plugins = Vec::new();
    collect_plugins(&installed, &mut plugins);
    collect_plugins(&available, &mut plugins);
    plugins.sort_by(|a, b| {
        b.installed
            .cmp(&a.installed)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
    Ok(plugins)
}

#[tauri::command]
async fn install_plugin(
    app: AppHandle,
    state: State<'_, AppState>,
    plugin_name: String,
    marketplace_path: Option<String>,
    marketplace_name: Option<String>,
) -> Result<(), String> {
    let server = ensure_server(&app, &state).await?;
    let mut params = json!({ "pluginName": plugin_name });
    if let Some(path) = marketplace_path.filter(|value| !value.is_empty()) {
        params["marketplacePath"] = Value::String(path);
    } else if let Some(name) = marketplace_name.filter(|value| !value.is_empty()) {
        params["remoteMarketplaceName"] = Value::String(name);
    }
    server.request("plugin/install", params).await?;
    Ok(())
}

#[tauri::command]
async fn uninstall_plugin(
    app: AppHandle,
    state: State<'_, AppState>,
    plugin_id: String,
) -> Result<(), String> {
    let server = ensure_server(&app, &state).await?;
    server
        .request("plugin/uninstall", json!({ "pluginId": plugin_id }))
        .await?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct McpServerInfo {
    name: String,
    status: String,
    auth_status: Option<String>,
    tool_count: usize,
    resource_count: usize,
    plugin_id: Option<String>,
}

#[tauri::command]
async fn list_mcp_servers(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<Vec<McpServerInfo>, String> {
    let server = ensure_server(&app, &state).await?;
    let result = server
        .request("mcpServerStatus/list", json!({}))
        .await?;
    let data = result
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(data
        .iter()
        .map(|entry| {
            let runtime = entry.get("runtimeStatus").cloned().unwrap_or(Value::Null);
            McpServerInfo {
                name: str_field(entry, "name").unwrap_or_default(),
                status: runtime
                    .get("status")
                    .or_else(|| runtime.get("type"))
                    .and_then(Value::as_str)
                    .unwrap_or("unknown")
                    .to_string(),
                auth_status: str_field(entry, "authStatus"),
                tool_count: entry
                    .get("tools")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0),
                resource_count: entry
                    .get("resources")
                    .and_then(Value::as_array)
                    .map(Vec::len)
                    .unwrap_or(0),
                plugin_id: opt_str_field(entry, "pluginId"),
            }
        })
        .collect())
}

#[tauri::command]
async fn reload_mcp_servers(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let server = ensure_server(&app, &state).await?;
    server.request("config/mcpServer/reload", json!({})).await?;
    Ok(())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SkillInfo {
    name: String,
    display_name: String,
    description: String,
    enabled: bool,
    scope: String,
}

#[tauri::command]
async fn list_skills(
    app: AppHandle,
    state: State<'_, AppState>,
    cwd: Option<String>,
) -> Result<Vec<SkillInfo>, String> {
    let server = ensure_server(&app, &state).await?;
    let mut params = json!({ "forceReload": true });
    if let Some(dir) = cwd.filter(|value| !value.is_empty()) {
        params["cwds"] = json!([dir]);
    }
    let result = server.request("skills/list", params).await?;
    let data = result
        .get("data")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let mut skills = Vec::new();
    for entry in data {
        let scope = entry
            .get("cwd")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        for skill in entry
            .get("skills")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default()
        {
            let Some(name) = skill.get("name").and_then(Value::as_str) else {
                continue;
            };
            skills.push(SkillInfo {
                name: name.to_string(),
                display_name: skill
                    .get("interface")
                    .and_then(|i| i.get("displayName"))
                    .and_then(Value::as_str)
                    .unwrap_or(name)
                    .to_string(),
                description: skill
                    .get("shortDescription")
                    .and_then(Value::as_str)
                    .or_else(|| skill.get("description").and_then(Value::as_str))
                    .unwrap_or_default()
                    .to_string(),
                enabled: skill
                    .get("enabled")
                    .and_then(Value::as_bool)
                    .unwrap_or(true),
                scope: if scope.is_empty() {
                    skill
                        .get("scope")
                        .and_then(Value::as_str)
                        .unwrap_or("user")
                        .to_string()
                } else {
                    scope.clone()
                },
            });
        }
    }
    skills.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    Ok(skills)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AccountSnapshot {
    signed_in: bool,
    account_type: String,
    email: Option<String>,
    plan: Option<String>,
    workspace: Option<String>,
    auth_mode: Option<String>,
}

#[tauri::command]
async fn read_account(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<AccountSnapshot, String> {
    let server = ensure_server(&app, &state).await?;
    let result = server.request("account/read", json!({})).await?;
    let account = result.get("account").cloned().unwrap_or(Value::Null);
    let account_type = str_field(&account, "type").unwrap_or_else(|| "none".to_string());
    let plan = account.get("planType").and_then(|value| match value {
        Value::String(text) => Some(text.clone()),
        other => other
            .as_object()
            .and_then(|object| object.get("type").and_then(Value::as_str))
            .map(str::to_string),
    });
    // 未登录的外部提供商返回 account: null；此时用 requiresOpenaiAuth 区分是否走 OpenAI 鉴权。
    let requires_openai_auth = result
        .get("requiresOpenaiAuth")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let auth_mode = str_field(&result, "authMode")
        .or_else(|| str_field(&result, "auth_mode"))
        .or_else(|| {
            if !requires_openai_auth {
                Some("provider".to_string())
            } else {
                None
            }
        });
    Ok(AccountSnapshot {
        signed_in: account_type != "none" && !account.is_null(),
        account_type,
        email: str_field(&account, "email"),
        plan,
        workspace: str_field(&account, "workspaceName"),
        auth_mode,
    })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SystemInfo {
    app_version: String,
    codex_version: String,
    codex_path: String,
}

#[tauri::command]
async fn system_info() -> Result<SystemInfo, String> {
    let output = Command::new("codex").arg("--version").output().await;
    let codex_version = match output {
        Ok(output) => String::from_utf8_lossy(&output.stdout).trim().to_string(),
        Err(error) => format!("无法读取：{}", error),
    };
    let codex_path = Command::new("sh")
        .arg("-c")
        .arg("command -v codex")
        .output()
        .await
        .ok()
        .map(|out| String::from_utf8_lossy(&out.stdout).trim().to_string())
        .unwrap_or_default();
    Ok(SystemInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        codex_version,
        codex_path,
    })
}

/// 与官方桌面端一致的退出流程：先结束当前回合，再结束 app-server。
#[tauri::command]
async fn stop_chat(state: State<'_, AppState>) -> Result<(), String> {
    let server = {
        let guard = state.server.lock().await;
        match guard.as_ref() {
            Some(server) => server.clone(),
            None => return Ok(()),
        }
    };

    let active = server.active_turn.lock().await.clone();
    if let Some(active) = active {
        server
            .request(
                "turn/interrupt",
                json!({ "threadId": active.thread_id, "turnId": active.turn_id }),
            )
            .await?;
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloseRequest {
    interrupted: bool,
}

#[tauri::command]
async fn finish_quit(
    app: AppHandle,
    state: State<'_, AppState>,
    request: CloseRequest,
) -> Result<(), String> {
    if !request.interrupted {
        let busy = {
            let guard = state.server.lock().await;
            match guard.as_ref() {
                Some(server) => server.active_turn.lock().await.is_some(),
                None => false,
            }
        };
        if busy {
            return Ok(());
        }
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.destroy();
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .manage(AppState::default())
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.emit("app-close-requested", ());
            }
        })
        .invoke_handler(tauri::generate_handler![
            pick_directory,
            start_chat,
            steer_chat,
            stop_chat,
            finish_quit,
            read_thread,
            list_threads,
            rename_thread,
            set_thread_archived,
            fork_thread,
            read_config,
            list_models,
            write_config_value,
            list_plugins,
            install_plugin,
            uninstall_plugin,
            list_mcp_servers,
            reload_mcp_servers,
            list_skills,
            read_account,
            system_info
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
