# Codex Desktop 设计

## 意图

为官方 Codex CLI 做一个本地桌面客户端，让用户在图形界面中完成「选择工作目录 → 发起提问 → 流式查看回复 → 续接会话」，避免命令行操作。

## 目标

- 最小可用：会话列表、聊天界面、工作目录配置、发送消息、流式显示、停止生成。
- 使用本机已安装的 `codex` CLI（当前 0.175.0），复用其鉴权与配置。
- 通过 `codex exec --json` 获取 JSONL 事件，Rust 解析后 emit 给前端。

## 非目标

- 不做审批交互、多引擎、账号管理、diff 视图、文件树。
- 不实现完整的会话历史解析；列表只存 `thread_id` 与首条提问。
- 不打包 Codex CLI；运行时依赖用户本机已安装并登录。

## 约束

- 技术栈：Tauri 2 + React 19 + TypeScript + Vite。
- 平台：首版验证 Linux，配置保持跨平台。
- 每个用户消息启动一次 `codex exec --json`；续接使用 `codex exec resume <thread_id>`。
- 子进程生命周期由 Rust 侧管理，前端只发送指令和监听事件。
- 子进程 stdin 必须关闭，否则 CLI 进入「等待 stdin 附加输入」状态。

## 方案

- 方案 A：`codex exec --json` 子进程。改动面小，事件流清晰，回滚成本低。
- 方案 B：`codex app-server` 实验协议。能力更强，但协议不稳定，不适合最小可用。

选择方案 A。理由：首版只需发送、流式显示、续接，exec 模式已覆盖全部需求。

## 实现要点

Rust 侧：
- `start_chat(prompt, session_id, cwd)` 命令：启动子进程，关闭 stdin，后台任务读取 stdout 行，解析 JSON，按事件 emit `codex-event`。
- `stop_chat()` 命令：终止当前进程，emit 停止事件。
- `pick_directory()` 命令：调用 `tauri-plugin-dialog` 选择目录。
- 状态用 `Arc<Mutex<Option<Child>>>` 保护当前子进程。

前端侧：
- 左侧会话列表：localStorage 保存 `{ id, title, cwd }`。
- 右侧聊天区：消息列表、流式 agent_message 增量渲染、状态提示。
- 顶部工作目录按钮；发送按钮；停止按钮。
- 监听 `codex-event` 与 `codex-stopped` 事件。

## 失败模式与回滚

- CLI 未安装或未登录：Rust 捕获 spawn 失败，前端显示错误。
- 进程卡住：用户点停止，Rust kill 子进程；前端恢复可输入状态。
- 回滚：项目目录为全新创建，删除 `/home/eve/codex-desktop` 即恢复原状。

## 待验证

- V0：`cargo check`、`npm run build`。
- V1：启动应用，选择工作目录，发送「请只回复 hello」，观察流式事件与最终回复。
- V2：会话续接、停止生成、错误提示。
