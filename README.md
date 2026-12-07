# agy-codex-sync — Antigravity ⇄ Codex Session Sync Plugin for Windows

> **反重力 (Google Antigravity) ⇄ OpenAI Codex 双向对话同步插件（Windows 原生适配 · Fork 增强版）**
>
> 本仓库 Fork 自 [Yalei888/agy-codex-sync](https://github.com/Yalei888/agy-codex-sync)，在原作者零依赖双向同步能力的基础上新增了**左侧栏快捷入口**，可一键在 Antigravity 官方右侧栏中弹出/收起同步面板。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Windows](https://img.shields.io/badge/Platform-Windows%2010%2F11-0078D6?logo=windows)](https://github.com/s17765152890-gif/agy-codex-sync)
[![Runtime: Node.js 22+](https://img.shields.io/badge/Node.js-22%2B%20(Zero%20Deps)-339933?logo=node.js)](https://nodejs.org/)

在 **Google Antigravity（反重力）** 和 **OpenAI Codex Desktop** 之间来回切换时（比如额度用完、想换模型审查代码、或者接力继续同一个开发任务），不需要再手动复制粘贴聊天记录！

**`agy-codex-sync`** 是一个专为 **Windows** 打造的 Antigravity Sidecar 侧栏插件，让你直接在反重力侧边栏中**可视化浏览、搜索、预览**本地两端的历史对话，并**一键选择双向导入**。

---

## 为什么做这个插件？ · Why This Exists

在 Windows 平台上，现有的跨 Agent 同步工具存在明显空缺：
- **`ccx`**（macOS 菜单栏工具）：仅支持 macOS 13+，依赖 Swift / `/Applications`，无法在 Windows 运行。
- **`session-sync`**：只支持从 Claude Code 单向同步到 Codex，不支持 Antigravity，也没有可视化选择界面。
- **各类 History Viewer**：仅支持只读查看，无法直接把历史会话导入对方侧边栏继续对话。

**`agy-codex-sync`** 补齐了 **Windows + Antigravity ⇄ Codex 可视化双向导入** 这块拼图，并且**零外部 npm 依赖**（直接基于 Node.js 原生 `node:sqlite` 与 Antigravity Sidecar SDK）。

---

## 核心特性 · Features

- **Claude Code 双向同步（v1.3.0 新增）**
  - 顶部一键切换 **Codex / Claude**，支持读取 `~/.claude/projects/**/*.jsonl`（流式解析，大文件零卡顿）与 `~/.claude/history.jsonl`。
  - 支持 **Claude Code ➔ 一键导入反重力**（自动按目录匹配反重力项目）以及 **反重力 ➔ 一键导入 Claude Code**（写入标准 `uuid`/`parentUuid` 链 JSONL 并更新 `history.jsonl`，可直接 `claude --resume` 续聊）。
- **左侧栏快捷入口（Fork 新增）**
  - 在 Antigravity 左侧栏「自定义」（或「Powertools」）下方自动注入 **「Codex 同步」** 快捷按钮。
  - 点击即可一键打开/切换/收起 **Antigravity 官方右侧栏**中的「反重力 ⇄ Codex 同步」面板，无需每次从 `+ → 插件` 菜单逐层点击。
- **可视化侧边栏面板（Sidecar UI · v1.2.0 升级）**
  - 采用与 Antigravity 原生暗色界面一致的**左右分栏 + 文件夹分组折叠树**布局：左侧按工作目录归类并默认折叠较早项目，右侧全高展示对话记录与导入控制栏。
  - 支持按标题 / 项目路径实时搜索，点击任意对话即可**预览最近对话内容**（自动过滤内部记忆引用标签），避免选错会话。
  - 自动过滤 Codex 后台 Subagent 记录，只展示顶层用户对话。
- **Codex ➔ 一键导入反重力（Antigravity）**
  - 自动读取 `~/.codex/sessions/**/rollout-*.jsonl` 与 `~/.codex/state_5.sqlite`（只读快照）。
  - 自动清洗 `<environment_context>`、`<skills_instructions>`、`<tools>` 等系统注入噪声，只保留真实对话内容。
  - 长对话自动按 Token 预算智能压缩（保留首轮需求、历史提问摘要和最近完整对话）。
  - **自动匹配 Antigravity 目标项目**：导入时自动按 Codex 原工作目录（含子目录向上匹配）归入对应 Antigravity 项目，也支持手动切换目标项目或指定为「暂存会话」。
  - 直接调用 Antigravity 官方本地 `ConversationService/CreateConversation` 接口，在反重力左侧栏新建一条带上下文的对话（可选 Flash / Pro / Flash Lite 模型），也支持一键复制交接上下文手动粘贴到当前对话。
- **反重力 ➔ 一键导入 Codex**
  - 自动解析 Antigravity 的 `brain/<id>/.system_generated/logs/transcript.jsonl`（无需逆向 `.pb`）。
  - 生成标准 **UUIDv7** 格式的 Codex Rollout JSONL 文件到 `~/.codex/sessions/YYYY/MM/DD/`。
  - 自动以 UTF-8 追加索引到 `~/.codex/session_index.jsonl`（解决 Windows 中文标题乱码问题）。
  - 自动读取本机 Codex 项目列表（`projects` / `project_roots`），支持自动按工作目录匹配或手动指定目标 Codex 项目，并安全注册到 `state_5.sqlite`（若 Codex 正在独占锁库则优雅跳过并提示，绝不损坏数据库）。
- **关联记录追踪（Pairs）**
  - 本地维护 `pairs.json` 记录已同步的 `Antigravity ⇄ Codex` 对话关联，清晰标示 `✓ 已关联` / `○ 未同步`，支持随时取消关联。
- **100% 本地运行 · 安全无侵入**
  - 无服务器、无账号、无遥测，所有数据仅在本机读写。
  - 读取 `state_5.sqlite` 和 `conversation_summaries.db` 时均先拷贝临时快照（含 `-wal`/`-shm`），绝不与正在运行的 Codex 或 Antigravity 发生锁冲突。

---

## 工作原理 · How It Works

```text
  Antigravity (反重力)                                OpenAI Codex (Windows)
  ├─ ConversationService (HTTP+JSON)                  ├─ ~/.codex/sessions/**/rollout-*.jsonl
  ├─ conversation_summaries.db (只读快照)              ├─ ~/.codex/session_index.jsonl (UTF-8)
  └─ brain/<id>/.system_generated/logs/transcript     └─ ~/.codex/state_5.sqlite (只读快照 / 安全注册)
                 \                                               /
                  \_____________________________________________/
                                         |
                           agy-codex-sync (Sidecar Plugin)
                           ├─ lib/codex.mjs & lib/antigravity.mjs
                           ├─ lib/sync-engine.mjs (智能压缩 + pairs.json)
                           └─ index.html (侧栏可视化选择与一键双向导入)
```

---

## 环境要求 · Requirements

- **操作系统**：Windows 10 / 11
- **运行时**：Node.js 22+（需要内置 `node:sqlite`，Antigravity 自带或系统已装均可）
- **应用**：本地已安装 **Google Antigravity** 与 **OpenAI Codex**（支持 Windows Store 版与 CLI 版）

---

## 快速安装 · Installation

### 方式一：克隆后一键安装（推荐）
在 PowerShell 中运行：

```powershell
git clone https://github.com/s17765152890-gif/agy-codex-sync.git
cd agy-codex-sync
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

安装脚本会自动将插件复制到：
`%USERPROFILE%\.gemini\config\plugins\agy-codex-sync`

安装完成后，**在 Antigravity 插件管理中启用/重载插件（或重启 Antigravity）**即可在侧边栏看到 **「反重力 ⇄ Codex 同步」** 面板；也可以在反重力聊天框中直接说：
> “打开反重力 ⇄ Codex 同步面板”

---

## 使用说明 · Usage

1. **把 Codex 对话导入反重力**：
   - 切换到 **`Codex ➔ 导入反重力`** 标签页 → 搜索并点击一条 Codex 对话预览内容 → 可自定义标题与模型档位 → 点击 **「一键导入到反重力」**。
2. **把反重力对话导入 Codex**：
   - 切换到 **`反重力 ➔ 导入 Codex`** 标签页 → 点击一条反重力对话 → 选择目标 Codex 项目（或留空自动匹配原工作目录）→ 点击 **「一键导入到 Codex」** → 刷新或重开 Codex 即可在侧边栏看到导入的会话。
3. **手动复制上下文兜底**：
   - 两个方向均提供 **「复制上下文」** 按钮，随时一键复制整理好的 Markdown 交接文本，直接粘贴到任意已有对话中续聊。

---

## 目录结构 · Project Structure

```text
agy-codex-sync/
├── plugin.json                         # Antigravity 插件清单
├── logo.svg                            # 插件图标
├── scripts/
│   └── install.ps1                     # Windows 一键安装/更新脚本
├── skills/
│   └── agy-codex-sync/
│       └── SKILL.md                    # 聊天内快捷唤起侧栏 Skill
├── sidecars/
│   └── codex_sync/
│       ├── sidecar.json                # Sidecar 侧栏配置
│       ├── server.mjs                  # Sidecar HTTP API 服务
│       ├── index.html                  # 侧栏可视化双栏交互界面
│       └── lib/
│           ├── cdp-sidebar.mjs         # 左侧栏快捷按钮注入 & 官方右侧栏联动
│           ├── paths.mjs               # Windows 路径规范化 & SQLite 安全快照工具
│           ├── codex.mjs               # Codex 会话读写与 UUIDv7 Rollout 生成器
│           ├── antigravity.mjs         # Antigravity API 客户端 & Transcript 解析器
│           └── sync-engine.mjs         # 智能上下文压缩 & pairs.json 关联管理
└── tests/
    └── sync.test.mjs                   # Node 原生单元测试
```

---

## 运行测试 · Testing

```powershell
node --test tests/sync.test.mjs
```

---

## 常见问题 · FAQ

**Q: 导入到 Codex 后，为什么侧边栏没有立刻出现？**  
A: Codex 桌面版会缓存侧边栏列表。点击刷新或重启一下 Codex 即可看到新导入的对话。如果导入时提示 `state_5.sqlite` 被占用，关闭 Codex 后再点一次导入即可完成注册，Rollout 文件本身已安全写入磁盘。

**Q: 会不会修改或删除我原有的聊天记录？**  
A: 不会。本插件对源端会话只做只读操作；目标端始终以“新建会话”方式写入，不会覆盖或删除任何已有对话。

**Q: 为什么读取 `session_index.jsonl` 在 Windows 下不会乱码？**  
A: 所有文件读写均强制指定 `utf8` 编码，并自动处理 Windows 扩展路径前缀（`\\?\C:\...`）与 `file:///` URI 规范化。

---

## License

[MIT](LICENSE)
