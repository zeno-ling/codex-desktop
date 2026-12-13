# Codex Desktop

Codex 编码代理的本地桌面客户端。后端启动本机已安装的 `codex` CLI（`codex app-server`），
前端展示思考摘要、命令执行、文件修改和最终答复，并支持会话续接、插话、插件与技能查看。

## 依赖

- 本机已安装并配置好的 `codex` CLI（`codex --version` 可用）
- 需要使用 ChatGPT 账号或 API Key 时，直接在本机 Codex 配置中完成；应用本身不要求登录
- 打包需要 Node.js、Rust，以及 Tauri 在 Linux 上的系统依赖（webkit2gtk-4.1、libappindicator 等）

## 打包

```bash
npm run tauri build
```

产物：

- `src-tauri/target/release/bundle/deb/*.deb`
- `src-tauri/target/release/bundle/appimage/*.AppImage`

## 安装

```bash
paru -U src-tauri/target/release/bundle/deb/codex-desktop_0.1.0_amd64.deb
```

安装后可从应用菜单搜索 “Codex” 启动，不需要终端。卸载使用 `paru -R codex-desktop`。

AppImage 可直接双击运行，不需要安装。

## 开发

```bash
npm run tauri dev
```

## 验证

```bash
npx tsc --noEmit
npm run build
cargo build --manifest-path src-tauri/Cargo.toml
```
