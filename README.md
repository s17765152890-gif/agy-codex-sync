# agy-codex-sync (`agy&codex同步`) — Antigravity ⇄ Codex / Claude Code & Dual-Boot Session Sync

> **Antigravity（反重力）⇄ Codex / Claude Code 跨工具双向同步 + 本机双系统（Windows ⇄ macOS）SQLite 会话自同步插件**
>
> 本仓库 Fork 自 [Yalei888/agy-codex-sync](https://github.com/Yalei888/agy-codex-sync)，在原作者零依赖双向同步能力的基础上持续进化：新增**左侧栏一键入口**、**Claude Code 双向同步**、**macOS 全功能适配**，并在 `v2.0` 起内置**双系统（Windows ⇄ macOS）Antigravity SQLite 双向自同步引擎**。

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform: Windows & macOS](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS-0078D6)](https://github.com/s17765152890-gif/agy-codex-sync)
[![Runtime: Node.js 22+](https://img.shields.io/badge/Node.js-22%2B%20(Zero%20Deps)-339933?logo=node.js)](https://nodejs.org/)
[![npm](https://img.shields.io/npm/v/%40baixiangguo%2Fagy-codex-sync)](https://www.npmjs.com/package/@baixiangguo/agy-codex-sync)

---

## 核心特性 · Features

- **本机双系统自同步：Windows ⇄ macOS（v2.0.1 新增）**
  - 顶部一键切换 **`Codex | Claude | 双系统`**，自动探测本机挂载的对端 `.gemini` 目录与盘符映射（也可在面板「配置与备份」中自定义并保存，无任何硬编码用户名）。
  - **SHA-256 步骤内容精确比对**：逐条校验 `steps` 序号、类型、状态、格式、子任务标记与正文哈希，精准识别 `对端独有`、`对端领先（严格前缀快进）`、`本机独有`、`本机领先`、`双端分叉冲突` 与 `已同步`。
  - **跨配置档保护**：若对端 `antigravity-ide` 或 `antigravity-cli` 中存在同 ID 记录或摘要异常，自动标记为「已保护」并禁止跨档误覆盖；同时明确披露未参与比较的旧版 `.pb` 文件数量。
  - **双向无损结构化重写**：支持 Windows `file:///e%3A/...` 与 macOS `file:///Volumes/DataE/...` 双向无损转换（覆盖中文、空格、`&` 编码、项目 JSON、`raw_summary` 与 `trajectory_metadata_blob` 指定 Protobuf 字段），保留未知 Protobuf 字段，绝不修改聊天正文；全文搜索索引（FTS5）纳秒时间戳全程采用 `BigInt` 保持无损精度。
  - **严格写入与回滚安全**：
    - 拉取到本机时先登记待处理计划并支持取消，退出 Antigravity 复核无活跃语言服务后再原子合入数据库；
    - 推回对端强制要求勾选确认 + 二次弹窗确认，检测目标非空 WAL/热日志时拒绝写入，写入前自动备份并保留异常回退；
    - 回滚前校验文件写入后哈希，避免覆盖同步之后新产生的聊天记录。
- **Claude Code 双向同步（v1.3.0）**
  - 顶部一键切换 **Codex / Claude**，支持流式读取 `~/.claude/projects/**/*.jsonl` 与 `~/.claude/history.jsonl`。
  - 支持 **Claude Code ➔ 一键导入反重力** 与 **反重力 ➔ 一键导入 Claude Code**（生成标准 `uuid`/`parentUuid` 链 JSONL，可直接 `claude --resume` 续聊）。
- **Codex ⇄ Antigravity 双向同步**
  - 读取 `~/.codex/sessions/**/rollout-*.jsonl` 与 `state_5.sqlite`（只读快照），自动清洗系统注入噪声、按 Token 预算智能压缩、自动匹配 Antigravity 目标项目，直接调用官方本地 `ConversationService/CreateConversation` 建会话。
  - 反向解析 `brain/<id>/.system_generated/logs/transcript.jsonl`，生成标准 UUIDv7 Rollout JSONL、UTF-8 写入 `session_index.jsonl` 并安全注册到 `state_5.sqlite`。
- **左侧栏快捷入口 & 跨平台支持**
  - 在 Windows 与 macOS 的 Antigravity 左侧栏自动注入 **「agy&codex同步」** 快捷按钮，一键打开/切换/收起官方右侧栏同步面板。
  - 100% 本地运行、零外部 npm 依赖（基于 Node.js 22+ 原生 `node:sqlite` 与 Antigravity Sidecar SDK）。

---

## 环境要求 · Requirements

- **操作系统**：Windows 10 / 11 或 macOS（双系统自同步需对端分区已挂载，如 macOS 侧通过 macFUSE + NTFS-3G 挂载 Windows 分区）
- **运行时**：Node.js 22+（内置 `node:sqlite`）
- **应用**：本地已安装 **Google Antigravity**（可选配合 **OpenAI Codex** / **Claude Code**）

---

## 快速安装 · Installation

### Windows（PowerShell）

```powershell
git clone https://github.com/s17765152890-gif/agy-codex-sync.git
cd agy-codex-sync
powershell -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

### macOS（zsh / bash）

```bash
git clone https://github.com/s17765152890-gif/agy-codex-sync.git
cd agy-codex-sync
bash ./scripts/install.sh
```

安装完成后，在 Antigravity 插件管理中启用/重载 **`agy&codex同步`**（或重启 Antigravity），点击左侧栏按钮或在聊天框输入「打开 agy&codex同步 面板」即可使用。

---

## 目录结构 · Project Structure

```text
agy-codex-sync/
├── package.json
├── plugin.json                         # Antigravity 插件清单 (agy&codex同步)
├── logo.svg                            # 插件图标
├── scripts/
│   ├── install.ps1                     # Windows 一键安装/更新脚本
│   └── install.sh                      # macOS 一键安装/更新脚本
├── skills/
│   └── agy-codex-sync/
│       └── SKILL.md                    # 聊天内快捷唤起侧栏 Skill
├── sidecars/
│   └── codex_sync/
│       ├── sidecar.json                # Sidecar 侧栏配置
│       ├── server.mjs                  # Sidecar HTTP API 服务
│       ├── index.html                  # 侧栏可视化交互界面 (Codex / Claude / 双系统)
│       ├── lib/
│       │   ├── cdp-sidebar.mjs         # 左侧栏快捷按钮注入 & 官方右侧栏联动
│       │   ├── paths.mjs               # 跨平台路径规范化 & SQLite 安全快照
│       │   ├── codex.mjs               # Codex 会话读写与 UUIDv7 Rollout 生成器
│       │   ├── claude.mjs              # Claude Code 会话读写与 JSONL 链生成
│       │   ├── antigravity.mjs         # Antigravity API 客户端 & Transcript 解析
│       │   ├── sync-engine.mjs         # 跨工具智能压缩 & pairs.json 关联管理
│       │   ├── dualboot.mjs            # 双系统双向 SQLite 自同步核心引擎
│       │   ├── dualboot-files.mjs      # 原子临时文件替换、WAL 保护与异常回退
│       │   └── dualboot-finalize-worker.mjs # 独立脱离进程树的退出后复核合入器
│       └── test/
│           └── dualboot.test.mjs       # 双系统双向隔离测试（8 项全隔离用例）
└── tests/
    └── sync.test.mjs                   # 跨工具同步单元测试
```

---

## 运行测试 · Testing

```bash
npm test
```

---

## License

[MIT](LICENSE)
