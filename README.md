<div align="center">

# 🧩 Skill & MCP Manager (`smm`)

**One-Click Multi-Agent Skill & MCP Studio — Powered by an Autonomous AI Assistant**

**专为 Claude Code / Codex / Cursor / Antigravity / Gemini CLI / Windsurf / OpenCode 打造的一键式 Skill & MCP 统一管理台**

[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22.12-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-4f46e5?style=flat-square)](./LICENSE)
[![Cross-Platform](https://img.shields.io/badge/OS-Windows%20%7C%20macOS%20%7C%20Linux-0ea5e9?style=flat-square)](#)

[快速开始](#-快速开始) · [核心特性](#-核心特性) · [AI 助理与多协议](#-内置-ai-助理6-大协议--自主工具箱) · [1MCP 网关](#-可选-1mcp-本地聚合网关) · [架构设计](#-架构设计) · [CLI 命令](#-cli-速查)

</div>

---

## ✨ 为什么做这个工具？

如果你同时在用 **Claude Code、OpenAI Codex、Cursor、Antigravity、Gemini CLI、Windsurf、OpenCode** 中的任意两三个，你一定受够了这些日常折磨：

- 🗂️ **配置碎片化**：JSON / JSONC / TOML 格式各异，目录散落在 `~/.claude`、`~/.codex`、`~/.cursor`、`~/.gemini`、`~/.codeium` 到处都是；
- 🔁 **重复造搬运工**：装一个 Skill 或 MCP 要在 4 个客户端里重复复制粘贴，改一个环境变量又要全改一遍；
- 🧠 **心智负担爆炸**：装了几十个 Skill 和 MCP 之后完全分不清谁是谁、哪些功能重复、哪些已经坏掉；
- 💥 **上下文膨胀 & 误改风险**：MCP 全开拖垮 Token 上下文，手改 `config.toml` 或 `mcp.json` 一不小心丢注释甚至改坏配置。

**Skill & MCP Manager (`smm`)** 的理念极其克制：**只管 Skill 和 MCP**，把搬运、同步、备份交给**确定性原子引擎**，把分类、查证、诊断、修复、万能导入交给**内置 AI 助理**——人工只需要做极简的一键开关与确认。

---

## 🚀 核心特性

| 能力模块 | 说明 |
| :--- | :--- |
| **🎛️ 多端独立矩阵开关** | 一页管理 **7 大主流 Agent**（Claude Code、Codex、Cursor、Gemini CLI、Antigravity、Windsurf、OpenCode）+ 项目级适配器；每个客户端独立目录软链（Windows 自动用免管理员权限 **Junction** + 占用退避重试），关掉谁就彻底隔离谁，绝不串台 |
| **🤖 自主查证与修复的 AI 助理** | 内置 `search_catalog`、`web_search`、`fetch_url`、`check_path`、`probe_mcp`、`read_skill`、`preview_github_skill` 通用 Agent 工具箱；支持**一键中文分类整理、重复清理、配置体检、勾选问题并确认 AI 修复、粘贴 GitHub 链接或零散片段万能导入** |
| **🔌 6 大 AI 协议开箱即用** | **Codex SDK**（本机免配）、**OpenAI Chat**（`/v1/chat/completions`）、**OpenAI Responses**（`/v1/responses`）、**Claude Messages**（`/v1/messages`）、**Google Gemini**（`/v1beta/...:generateContent`）、**Azure OpenAI**，内置 DeepSeek / OpenRouter / SiliconFlow / 通义 / 智谱 / Kimi / Ollama 一键预设 |
| **🛡️ 无损编辑 + 时光机回滚** | JSONC（`jsonc-parser`）与 TOML（`toml-eslint-parser`）精准局部 patch，**完整保留原有注释与非受管配置**；每次写入前自动快照 + WAL 崩溃恢复 + 外部修改冲突检测，卸载/修改随时一键回滚 |
| **🔐 凭据自动脱敏隔离** | 扫描时自动把敏感 Token / API Key 抽离至 `~/.agents/.smm/.env.local`（`${ENV_VAR}` 引用），喂给 AI 的索引与报错全程脱敏，**明文密钥永不进入模型上下文** |
| **📖 Skill 内容阅读** | 在资产矩阵点击「查看内容」，阅读本地 `SKILL.md` 正文，或切换到「原文」查看 YAML 文件头和全部指令。只读，不调用 AI，也不执行指令或加载外部图片。 |
| **🌐 MCP 双模架构** | 默认**原生配置同步**（零常驻进程）；MCP 过多时可一键接入 **`1mcp` 本地聚合网关**，所有客户端只连 1 个入口并按矩阵标签动态过滤工具 |
| **🎨 双主题 Studio UI** | 现代浅色 / 深色（Linear / Raycast 风格）一键切换，粘性资产列、场景 Profile 一键切换、实时 MCP 握手验活、零外部 CDN（严格 CSP） |

---

### AI 发现与安装

在「导入资产 → AI 发现与安装」描述用途。助理从 skills.sh、GitHub、官方 MCP Registry 和 npm 目录筛选，最多显示 5 条推荐。Smithery、PulseMCP 和 Glama 的公开索引用于补充比对。也可以打开「热门精选速览」，查看 skills.sh 榜单和官方 Registry 精选，无需调用 AI。

点击「选择并安装」后，可审阅实际 MCP 命令、URL 和环境变量，或查看 Skill 的固定提交与目录。安装后进入「新添加」，客户端默认全部关闭。可以在那里手动分发、确认 AI 分类建议、手动归类或卸载。MCP 连通性探测需要单独勾选或点击。它可能执行审阅过的本地命令。手动启用资产时，原生模式按客户端约定渲染配置，管理器的资产定义保留环境变量引用。

凭据库使用独立的本地 `vault.key` 加密 `.env.local`。旧版 dotenv 文件仍可读取，并在下次写入凭据时转为加密格式。跨机器迁移可重新录入凭据。请将 `.env.local` 和 `vault.key` 都排除在版本控制外。

### 查看 Skill 原文

在资产矩阵找到要了解的 Skill，点击 **「查看内容」**。默认的「阅读」模式会排版标题、列表、表格和代码块；要核对文件头、链接地址或具体指令，请切换到 **「原文」**。停用的 Skill 也可以查看，无需先开启或配置 AI。

阅读器按需读取资产库里的 `SKILL.md`，不是 AI 摘要，也不展示目录中的其他文件。超过 15 万字符时直接显示原文；超过 2 MB 的文件或非普通文件不予读取。

### 同名 MCP 与客户端独立配置

同一个 MCP 在不同客户端可以有不同的启动方式。例如，Claude 使用 `cmd` 启动，Codex 使用 `node.exe` 并设置独立的环境变量和超时时间，不必手动把两份配置改成一样。

| 资产矩阵提示 | 如何处理 |
| --- | --- |
| **待接管** | 客户端已有同名配置，但管理器还没有接管。点击提示可单独确认，或用「扫描本机」批量识别。 |
| **独立配置** | 已保留该客户端的独立定义。关闭再开启时会恢复该端的原生配置，包括超时等选项。网关按实际配置分组；探测和 AI 配置修复针对默认定义。 |
| **核对差异** | 已接管的配置与上次记录不同。点击查看变更字段，确认后只更新该客户端的管理记录，不改写客户端文件。取消则保留现状。 |

遇到 `Codex MCP 冲突：名称` 时，先刷新资产矩阵，搜索该名称并查看上表对应的提示。确认配置来源后再重试原操作，不必先卸载 MCP。

### 扫描、同步与冲突处理

- **扫描本机**重新读取客户端。已收编的资产在某个客户端被删除时，只取消该端的启用状态，保留资产库记录；配置无法解析时不会当作删除。
- **同步预览**和 `list` 不写入配置。旧版 Skill 迁移会在扫描或实际同步时随操作一起提交。Web 端应用同步前会再次比对预览，如内容已变动，需要重新预览。含 `.git` 的本地工作目录不会被当作普通 Skill 目录替换。
- **项目隔离**：使用 `--project` 时，资产库仍共享，项目级开关和配置归属按项目路径区分。升级后若已有项目级记录，请先用原项目路径执行一次 `scan`，以便为旧客户端 ID 绑定正确的项目。其他项目可继续使用 `cursor-project`、`claude-project` 等 CLI 别名。卸载前请先在其他关联项目中关闭该资产。
- **AI 修复**只处理选中问题。确认后执行，成功时关闭对应原问题，失败或没有可执行方案时保留原问题。切换 AI 服务地址到不同来源时，请重新输入密钥或先清除旧密钥。

## ⚡ 快速开始

> 需要 **Node.js >= 22.12**（支持 Windows / macOS / Linux）。

```bash
# 1. 克隆并安装依赖
git clone https://github.com/lkshjd/skill-mcp-manager.git
cd skill-mcp-manager
npm ci

# 2. 构建后端与 Web Studio
npm run build

# 3. 启动本地管理台（仅监听 127.0.0.1，自动打开浏览器）
node dist/cli.js ui
```

> **从旧版升级**：先在运行管理台的终端按 `Ctrl+C` 停止旧服务，再依次运行 `git pull --ff-only`、`npm ci`、`npm run build` 和 `node dist/cli.js ui`。如果同时开过多个管理台，请关闭旧实例，打开新服务打印的地址。新页面可能由旧后台提供；若看到「后台版本过旧，已暂停操作」或接口不存在（404），仅刷新网页不会更新后台。

打开页面后只需 **3 步**：
1. 点击 **「扫描本机」**：自动探测并收编本机所有客户端现有的 Skill 和 MCP（写入变更时自动生成快照）。
2. 打开 **「AI 设置」**：默认直接复用本机 Codex SDK；也可以 10 秒切到你常用的 OpenAI / Responses / Claude / Gemini / DeepSeek / Ollama 接口。
3. 打开 **「AI 助理」**：点一下 **「一键分类整理」** 或 **「MCP 配置体检」**，审阅提案卡片后点击 **「采纳」** 即可。

---

## 🤖 内置 AI 助理（6 大协议 + 自主工具箱）

遵循 **Harness-First** 设计：AI 可以自主调用工具查证并验活，但**绝不绕过确认直接改盘**——所有变更统一产出结构化提案卡片，确认后由确定性引擎原子落盘并记入时光机。

### 支持的 AI 协议
- **Codex SDK**：直接调用 `@openai/codex-sdk`（复用 `~/.codex` 登录态或自定义端点）。
- **OpenAI Chat**（`/v1/chat/completions`）：兼容官方 OpenAI、DeepSeek、OpenRouter、SiliconFlow、通义千问、智谱 GLM、Kimi、Ollama 及各类 OneAPI / NewAPI 中转。
- **OpenAI Responses**（`/v1/responses`）：原生支持 GPT-5.x / Codex 专用 Responses 协议，自动兼容 JSON 与强制 SSE 流式中转。
- **Claude Messages**（`/v1/messages`）：兼容 Anthropic 官方（`x-api-key`）及第三方中转（自动兼容 `Bearer` 回退）。
- **Google Gemini**（`/v1beta/models/{model}:generateContent`）：原生支持 Gemini 2.5 / 3.x。
- **Azure OpenAI**：支持 `api-key` 鉴权与 Deployment 自动拼接。

### 自主调查与修复闭环
「开始分析」用于体检和生成提案。单条 **「让 AI 查证并修复」** 和批量 **「AI 修复已选」** 走独立流程，每次最多选 30 条：

1. 已有配置修复或去重方案直接进入审阅，不再调用模型。风险提示只针对选中目标查证，不延续分析对话，也不追加新风险卡片。没有可执行方案时，原因显示在原卡片上。
2. 核对实际命令、地址、凭据引用或停用目标；批量时逐项勾选同意，再点 **「确认修复」**。导入、卸载等操作仍需单独采纳。
3. MCP 配置修复会先运行经确认的命令或连接远程服务，握手成功后才写入并同步；验证的是连通性，不代表所有工具的业务行为都正常。去重只停用指定重复项，不卸载资产。
4. 每条方案独立提交，成功后关闭对应问题，可在时光机回滚。如果去重目标均已停用，确认后只关闭对应提案，不改资产配置，也不计为修复失败。
5. 验证失败、资产已变更或同步冲突时，原问题会保留，其他已确认方案继续执行。提示框会显示首条失败原因；多条失败时，可在提案列表上方查看 **「本次修复未完成的原因」**。

---

## 🌐 可选 1MCP 本地聚合网关

当本机 MCP 数量较多导致客户端上下文膨胀时，可在侧边栏一键切换至 **1MCP 网关模式**（或使用 CLI）：

```powershell
# 1. 将各客户端同步为单一本地网关入口
node dist/cli.js gateway on --port 3050

# 2. 在独立终端启动 1MCP 服务（支持热重载与按矩阵标签过滤工具）
$status = node dist/cli.js gateway status | ConvertFrom-Json
npx --package=@1mcp/agent@0.40.4 1mcp serve --transport http --host 127.0.0.1 --port $status.port --config $status.config --enable-config-reload --no-enable-env-substitution
```

随时可在侧边栏点击 **「切回原生模式」** 或执行 `node dist/cli.js gateway off` 一键恢复各客户端原生直连。

---

## 🏗️ 架构设计

```mermaid
flowchart TB
    UI["Web Studio / CLI<br/>资产矩阵 · 场景 Profile · 时光机 · AI 助理抽屉"]

    subgraph Core["确定性核心引擎 (Hard Invariants)"]
        SSOT["私有真源 ~/.agents/.smm/<br/>skills/ · registry/ · .env.local · snapshots/"]
        Sync["原子事务 & 同步引擎<br/>FIFO 队列锁 · WAL 崩溃恢复 · JSONC/TOML 无损 Patch"]
    end

    subgraph AI["AI 助理层 (6 大协议 + 通用工具箱)"]
        Models["Codex SDK / OpenAI Chat & Responses / Claude / Gemini / Azure"]
        Tools["read_skill · check_path · probe_mcp · web_search · fetch_url · preview_github_skill"]
        Proposals["单一事实提案流 proposals.jsonl"]
    end

    UI <--> Core
    UI <--> AI
    AI -->|"只出提案，不直接改盘"| Proposals
    Proposals -->|"人工确认采纳"| Sync
    Sync -->|"独立目录 Junction/Symlink + 原生 JSON/TOML 或 1MCP"| Agents["Claude Code · Codex · Cursor · Antigravity · Gemini CLI · Windsurf · OpenCode"]
```

### 存储目录结构（`~/.agents/.smm/`）

```text
~/.agents/.smm/
├── skills/                 # Skill 私有实体真源（各客户端通过独立目录软链引用，100% 隔离）
├── registry/
│   ├── skills.meta.json    # Skill 分类、标签、摘要与同步矩阵
│   ├── mcps.registry.json  # 默认定义、各端独立定义与加密保存的原生配置
│   ├── profiles.json       # 场景 Profile 套件
│   ├── adapters.json       # 声明式客户端适配表
│   ├── ai.json             # AI 助理协议、端点与模型配置（不含密钥）
│   └── gateway.json        # 1MCP 网关模式状态
├── .env.local              # 本机加密凭据库（0600 权限）
├── vault.key               # 本机凭据解密密钥（0600 权限）
├── snapshots/              # 每次变更自动记录的时光机快照
└── workspace/              # AI 助理只读工作区（inventory.json / previews.json / proposals.jsonl）
```

> **多机同步技巧**：将 `~/.agents/.smm/skills/` 与 `~/.agents/.smm/registry/` 托管到你的私有 Git 仓库（忽略 `.env.local` 和 `vault.key`），换新机器拉取后需补填密钥。停用或切换网关时保存的原生配置使用原机 `vault.key` 加密，请另行安全备份并恢复该密钥，不要提交到 Git。

---

## 💻 CLI 速查

除了 Web Studio，所有核心操作均可通过 CLI 完成：

```bash
node dist/cli.js ui [--port 4173] [--no-browser]   # 启动本地 Web Studio
node dist/cli.js scan                              # 扫描并收编本机全部客户端资产
node dist/cli.js list                              # 查看当前资产矩阵
node dist/cli.js sync --check                      # 预览待同步差异（Dry Run）
node dist/cli.js sync                              # 应用同步到各客户端
node dist/cli.js toggle <skill|mcp> <id> <agent> <on|off>
node dist/cli.js remove <skill|mcp> <id>           # 安全卸载并删除（支持回滚）
node dist/cli.js profile <name> [--save]           # 保存或切换场景 Profile
node dist/cli.js probe-mcp <id>                    # 真实握手探测 MCP 连通性与工具列表
node dist/cli.js assist "<你的需求>"                # 唤起 AI 助理生成提案
node dist/cli.js proposals                         # 查看待处理提案
node dist/cli.js apply --low                       # 一键采纳所有低风险提案
node dist/cli.js history                           # 查看时光机快照列表
node dist/cli.js rollback [snapshot-id]            # 一键回滚到指定快照之前
```

支持环境变量：
- `SMM_HOME`：隔离测试/自定义主目录
- `SMM_ROOT`：覆盖 `.agents` 根目录
- `SMM_SKILL_COPY=1`：在不支持链接的环境下强制使用目录复制模式
- `--project <绝对路径>`：启用 Claude / Cursor 的项目级适配器

---

## 🧪 测试与开发

```bash
npm test          # 运行自动化测试（Skill 原文读取、MCP 独立配置、同步、回滚、脱敏、AI 定向修复、MCP 握手等）
npm run build     # TypeScript 类型检查 + Vite 前端打包
```

---

## 🤝 致谢与灵感来源

本项目在设计与实现中吸收了社区多个优秀开源项目的理念：
- [farion1231/cc-switch](https://github.com/farion1231/cc-switch) & [mode-io/skill-manager](https://github.com/mode-io/skill-manager) — 多端矩阵同步体验
- [dyoshikawa/rulesync](https://github.com/dyoshikawa/rulesync) & [x0c/agentsync](https://github.com/x0c/agentsync) — 多客户端适配规范与预览/回滚范式
- [1mcp-app/agent](https://github.com/1mcp-app/agent) — 本地 MCP 聚合网关与标签过滤方案
- [@openai/codex-sdk](https://github.com/openai/codex) & [@modelcontextprotocol/sdk](https://github.com/modelcontextprotocol/typescript-sdk) — 官方 Agent 与 MCP 协议底座

---

## 📄 License

[MIT](./LICENSE) © 2026
