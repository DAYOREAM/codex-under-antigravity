<div align="center">

<img src="./assets/logo.svg" alt="Codex CLI logo" width="84" />

# codex-under-antigravity（Codex CLI）

**在 Google Antigravity 中调用并监控本地官方 OpenAI Codex CLI 的轻量级原生插件。**

**版本：`v1.0`（`1.0.0`）** · **协议：[MIT License](./LICENSE)**

</div>

> [!IMPORTANT]
> **项目来源说明**：本项目改自开源项目 **`antigravity-whip-codex`**（原仓库：[kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex)），基于 MIT 协议进行二次开发与精简优化，并发布为开源项目 `codex-under-antigravity` v1.0。

---

## v1.0 主要改动（相较原版 `antigravity-whip-codex`）

- **统一显示名称为 `Codex CLI`**：将插件在 Antigravity 插件管理页、侧边栏入口及监控面板中的显示名称统一更新为 **Codex CLI**。
- **完整保留单会话多轮返工历史**：修复返工后首轮回复不可见的问题；在「实时事件 / Codex 回复 / Git Diff / 派活指令」标签栏与下方内容区之间新增**单行轮次选择条**，可一键切换查看每一轮的事件流、Codex 回复、Diff 与派活指令（单任务最多保留 20 轮，每轮独立保留事件上限，互不挤占）。
- **精简侧边监控界面**：
  - 移除龙言龙语（Dragon-Speak）相关功能与文案；
  - 移除协作黑板（Blackboard）功能，同时保留顶部「任务监控」标题栏便于后续扩展；
  - 移除冗余的第二块任务监控列表及批量清空功能，保留面向当前选中会话的单条任务删除操作。

---

## 核心特性

- **主从协同开发与交叉审查**：在 Antigravity 对话中由主 Agent 梳理上下文并派发任务给本地官方 Codex，完成后独立检查 `git diff` 与测试结果，不满意时沿用原线程继续返工。
- **零日常打扰**：不注入常驻 `rules/AGENTS.md` 或 `hooks.json`，平时不提及 Codex 时完全静默，插件管理页支持一键开关。
- **侧边监控台（MCP App）**：支持查看账号额度、动态同步可用 Codex 模型、切换思考强度（`low` / `medium` / `high` / `xhigh` / `max` / `ultra`）与沙箱上限（`只读审查` / `工作区可写` / `完全权限`），支持运行中一键急停。
- **按轮次透明追踪**：按会话隔离任务，支持单任务多轮切换查看实时事件、Codex 回复、`git diff` 和派活指令，并可按需调用 `codex_trace` 分页回溯命令执行轨迹。
- **事件触发式等待 & Worktree 隔离**：内置 `scripts/wait-job.mjs` 监听本地完成信号；支持多任务并行与 `worktree: true` 独立 detached git worktree 隔离。

---

## 前置要求

1. **Google Antigravity**（支持本地自定义插件与 MCP Apps 侧边栏）；
2. **Node.js ≥ 20**（需在 `PATH` 中可用）；
3. **新版 OpenAI Codex CLI 或 Codex Desktop**（需支持官方原生 `codex app-server --stdio` 协议，并已完成本机账号登录）。
   - 可通过环境变量 `CODEX_BINARY_PATH` 指定 Codex 可执行文件路径；Windows 下会自动探测 Codex Desktop 内置 `codex.exe` 并回退到 `PATH` 中的 `codex`。
4. **Git**（用于克隆仓库、获取 Git Diff 与 worktree 隔离）。

---

## 快速安装

将仓库克隆到 Antigravity 的全局插件目录 `~/.gemini/config/plugins/` 下并构建前端页面（目录名可自定义，Antigravity 会按目录名自动分配 MCP 命名空间）：

### Windows (PowerShell)

```powershell
$pluginDir = Join-Path $HOME '.gemini\config\plugins\codex-under-antigravity'
git clone https://github.com/DAYOREAM/codex-under-antigravity.git "$pluginDir"
Set-Location -LiteralPath $pluginDir
npm.cmd ci --no-audit --no-fund
npm.cmd run build:ui
```

### macOS / Linux / Git Bash

```bash
plugin_dir="$HOME/.gemini/config/plugins/codex-under-antigravity"
git clone https://github.com/DAYOREAM/codex-under-antigravity.git "$plugin_dir"
cd "$plugin_dir"
npm ci --no-audit --no-fund
npm run build:ui
```

安装完成后，Antigravity 会自动发现该插件：

- 在 **Customizations / 插件管理页** 找到 **Codex CLI** 即可启用或停用；
- 在右侧辅助栏点击 **`+` → Codex CLI**（或左侧导航栏的 **Codex CLI**）即可打开侧边监控与设置面板。

---

## 使用方式

在 Antigravity 对话中直接点名 Codex（或使用 `/codex-overseer`）即可触发：

- **派发开发任务**：
  > 「让 codex 实现 xxx 功能，完成后你帮我审查 git diff 并跑测试验收」
- **只读 Code Review**：
  > 「让 codex 只读 review 一下刚才改的这几个文件，找找潜在 bug 和边界问题」
- **临时调整思考强度**：
  > 「这次用 `xhigh` 强度让 codex 排查一下这个并发问题」

在 **Codex CLI** 侧边栏面板中可以：

- 配置默认子代理模型、思考强度与权限沙箱上限（保存后下一单生效）；
- 选择当前会话与任务，通过单行轮次条切换查看每一轮的 **实时事件 / Codex 回复 / Git Diff / 派活指令**；
- 在任务底部输入批注，点击 **「发回对话抽鞭子」** 让主 Agent 沿用原线程要求 Codex 返工，或直接删除当前选中会话的记录。

---

## 项目结构

```text
.
├── LICENSE                         # MIT 开源协议（保留上游版权声明）
├── README.md                       # 项目说明文档
├── plugin.json                     # Antigravity 插件清单（显示名称 Codex CLI，v1.0.0）
├── mcp_config.json                 # 本地 MCP Proxy Server 配置
├── package.json                    # Node.js 依赖与构建脚本
├── package-lock.json               # npm 依赖锁文件
├── assets/
│   └── logo.svg                    # 插件图标
├── src/
│   ├── server.mjs                  # MCP Proxy（对接 codex app-server、异步信号、worktree、会话与多轮存储）
│   └── ui/
│       ├── index.html              # 侧边栏 UI 模板
│       └── app.ts                  # MCP App 前端交互与多轮实时监控逻辑
├── scripts/
│   ├── build-ui.mjs                # esbuild 单文件打包与 ESM 语法校验
│   └── wait-job.mjs                # 基于 fs.watch 的单/多任务事件触发等待器
└── skills/
    └── codex-overseer/
        └── SKILL.md                # 按需触发的 Codex 协作 SOP
```

---

## 隐私与本地数据

- 任务历史（含多轮指令、事件与回复）、默认设置、信号文件与临时 worktree 均保存在 Antigravity 分配的 `${PLUGIN_DATA}` 本地目录。
- 模型请求与账号鉴权完全由本机官方 Codex 处理，本插件不额外上传任何数据。

---

## 致谢与开源协议

- 感谢上游项目 **`antigravity-whip-codex`**（[kingrichsound/agy-whip-codex](https://github.com/kingrichsound/agy-whip-codex)）提供的原始架构与基础实现。
- 本项目基于 [MIT License](./LICENSE) 开源。
