# repo-lens

> **源码驱动的产品深度研究 + 零依赖离线交互架构图 + 跨工具 Agent 协作规范**
>
> *Source-driven repository product research, zero-dependency offline interactive HTML diagrams, and cross-tool AI agent workflow rules.*
>
> [中文说明](./README.md) · [English README](./README.en.md) · [在线交互画廊 / Live Gallery](https://rpchen.github.io/repo-lens/) · [完整报告壳示例 / Report Demo](https://rpchen.github.io/repo-lens/gallery/report-demo.html) · [跨技能契约 / CONTRACT.md](./CONTRACT.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

---

## 效果预览 / Preview

> GitHub 不直接渲染交互式 HTML，请访问 **[GitHub Pages 交互画廊](https://rpchen.github.io/repo-lens/)** 或 **[完整五图报告壳示例](https://rpchen.github.io/repo-lens/gallery/report-demo.html)** 在线体验悬停浮窗、枚举表、明暗同步、动效暂停与固定提交源码跳转。

### 交互画廊（浅色 / 深色）

<p>
  <img src="./docs/assets/gallery-light.png" alt="repo-lens Interactive Gallery (Light)" width="49%" />
  <img src="./docs/assets/gallery-dark.png" alt="repo-lens Interactive Gallery (Dark)" width="49%" />
</p>

### 离线报告阅读壳（内嵌五类交互图 + 阅读态/证据审计态切换）

<p>
  <img src="./docs/assets/report-light.png" alt="repo-lens Embedded Report Shell Demo" width="98%" />
</p>

---

## 包含的三项核心资产

| 资产路径 | 定位与核心能力 | 独立使用 |
|---|---|---|
| [`skills/live-diagram/`](./skills/live-diagram/) | **零依赖单文件离线交互图引擎**（`v1.6.1`，`contractVersion: 1.0.0`）：支持 **5 类图型**（`flow` 动态架构流 / `class` 双语实体类图 / `lifecycle` 状态机 / `sequence` 严格时序 / `scenario` 场景推演），内置无头 Chromium 几何/防碰撞/窄屏/无 JS 验收与 `cli.mjs --version` 契约握手 | 可完全独立安装使用 |
| [`skills/repo-product-research/`](./skills/repo-product-research/) | **源码产品深度调研与离线 HTML 报告工作流**（`v10.7.0`）：按「顺 → 深 → 真」三关、四阶段按需加载、内联独立只读双审兜底条款、`v3` 固定提交源码引用审计及双视口浏览器机械验收产出离线阅读包 | 依赖同仓 `live-diagram`（推荐同步双装） |
| [`rules/agent-workflow.md`](./rules/agent-workflow.md) | **可选跨工具 Agent 通用协作规范**：涵盖主从分层、只读审核边界、3 轮收敛熔断、第 1–4 级分歧处置与验证诚信；跨平台薄指针接入模板见 [`rules/README.md`](./rules/README.md) | 可选参考范本（不装也可完整使用两项技能） |

---

## 运行前提 / Prerequisites

- **Node.js ≥ 22.4**（`live-diagram check` 与 `check-report-browser.mjs` 使用内置全局 `WebSocket` 进行无头浏览器 CDP 校验；版本不足报 `UNVERIFIED`）
- **本机 Chromium / Chrome / Edge**（自动发现系统默认安装路径，也可通过 `--browser <exe>` 或 `LIVE_DIAGRAM_BROWSER_PATH` / `CHROME_PATH` 指定）
- **Python 3**（用于 `repo-product-research` 的 `delivery-audit.py` 交付闭包与重复 ID 审计）

---

## 安装方式 / Installation

### 1. 推荐：通过 `skills` CLI 一次安装两个伙伴技能

```bash
npx skills add rpchen/repo-lens
```

> 说明：`npx skills add` 安装 `skills/` 下的 `live-diagram` 与 `repo-product-research` 两个技能（默认落在同一父目录，自动通过同级 `../live-diagram` 互相发现）。若跨层安装（例如项目级与全局级分离），可通过 `--live-diagram <path>` 或环境变量 `LIVE_DIAGRAM_ROOT` 显式指定路径。

### 2. 手动按工具目录安装

将仓库克隆后，将 `skills/live-diagram` 与 `skills/repo-product-research` 复制（或链接）到对应 AI 编程工具的技能目录：

| 工具 | 技能目录 |
|---|---|
| **Codex / OpenCode / Pi** | `~/.agents/skills/` |
| **Claude Code** | `~/.claude/skills/` |
| **Antigravity** | 在 `~/.gemini/config/skills.json` 的 `entries` 中登记本仓 `skills/` 的绝对路径 |

如需一并启用可选的跨工具通用协作规范 [`rules/agent-workflow.md`](./rules/agent-workflow.md)，请按 [`rules/README.md`](./rules/README.md) 将薄指针加入各工具全局指令文件。

---

## 60 秒自检 / 60-Second Self-Check

克隆本仓后，在仓库根目录直接运行以下三条命令即可验证本地 Node、Chromium 与两项技能的完整契约链路：

```bash
# 1. 核对 live-diagram CLI 版本与契约版本
node ./skills/live-diagram/scripts/cli.mjs --version

# 2. 运行根级跨技能契约测试（零浏览器启动，约 2 秒）
node ./tests/contract-test.mjs

# 3. 用无头浏览器对仓库自带的交互画廊样例执行一次真实几何与协议检查
node ./skills/live-diagram/scripts/cli.mjs check flow ./docs/gallery/diagrams/flow.html
```

若第 3 条输出 `"status": "PASS"` 且退出码为 `0`，说明你的本机 Node ≥ 22.4 与 Chromium 环境已完全就绪。

---

## 仓库结构 / Repository Layout

```text
repo-lens/
├── skills/
│   ├── live-diagram/             # 5 类零依赖单文件交互图渲染与无头校验技能
│   └── repo-product-research/    # 源码深度调研与离线 HTML 阅读包工作流技能
├── rules/
│   ├── agent-workflow.md         # 可选跨工具通用协作规范
│   └── README.md                 # 跨平台薄指针接入指南
├── tests/
│   └── contract-test.mjs         # 跨技能契约一致性与卫生门禁测试
├── docs/                         # GitHub Pages 在线画廊与 README 截图
│   ├── index.html
│   ├── assets/
│   └── gallery/
│       ├── report-demo.html      # 报告阅读壳五图联动示例
│       └── diagrams/             # flow / class / lifecycle / sequence / scenario
├── CONTRACT.md                   # 两技能间版本握手、导出面与 postMessage 契约
├── CHANGELOG.md
└── LICENSE                       # MIT
```

---

## 开源协议 / License

本项目采用 **[MIT License](./LICENSE)** 开源。画廊示例图基于公开开源仓库 [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code/commit/cba2f06bc7fcaf14eb6a43754a03415ba9652c5f) 固定提交静态源码分析生成，仅用于交互展示。
