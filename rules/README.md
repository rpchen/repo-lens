# `rules/` — Optional Cross-Tool Agent Collaboration Rule

本目录提供可选伴随规范 [`agent-workflow.md`](./agent-workflow.md)：一套适用于多工具 AI 编程环境（Claude Code、Codex、OpenCode、Pi、Antigravity 等）的通用协作、只读审核、收敛熔断与验证诚信参考范本。

> **独立安装说明**：`npx skills add rpchen/repo-lens` 仅安装 `skills/` 下的两个技能，不会自动安装本规则文件。`repo-product-research` 已在 `references/review.md` 内联了独立生效的核心协作兜底条款，因此不装本规则也能完整使用两项技能；如果你希望让日常编程与多会话任务也共享同一套协作纪律，可按下方方式按需接入。

---

## 1. 推荐放置位置（跨平台）

将 [`rules/agent-workflow.md`](./agent-workflow.md) 复制或链接到你的用户级统一规则路径：

- **macOS / Linux**：`~/.agents/rules/agent-workflow.md`
- **Windows (PowerShell)**：`%USERPROFILE%\.agents\rules\agent-workflow.md`

### 示例复制命令

```bash
# macOS / Linux
mkdir -p ~/.agents/rules
cp rules/agent-workflow.md ~/.agents/rules/agent-workflow.md
```

```powershell
# Windows (PowerShell)
New-Item -ItemType Directory -Force "$HOME\.agents\rules" | Out-Null
Copy-Item .\rules\agent-workflow.md "$HOME\.agents\rules\agent-workflow.md"
```

---

## 2. 各工具全局入口薄指针模板

为避免在多个工具中重复复制整份长规则，建议在各工具的全局指令文件中仅写入一段 6–8 行的**薄指针（Thin Pointer）**，指向统一的 `~/.agents/rules/agent-workflow.md`：

| 工具 | 常见全局入口路径 |
|---|---|
| **Claude Code** | `~/.claude/CLAUDE.md` |
| **Codex** | `~/.codex/AGENTS.md`（若设置了 `CODEX_HOME`，则为 `$CODEX_HOME/AGENTS.md`） |
| **OpenCode** | `~/.config/opencode/AGENTS.md` |
| **Pi** | `~/.pi/agent/AGENTS.md` |
| **Antigravity** | `~/.gemini/GEMINI.md` |

### 通用薄指针片段（可按需替换绝对路径）

```markdown
<!-- AGENT_WORKFLOW_POINTER:START -->
## Global Collaboration Workflow

Before starting non-trivial tasks, read `~/.agents/rules/agent-workflow.md`
(on Windows, replace `~` with your actual absolute home path, e.g. `C:/Users/<you>/.agents/rules/agent-workflow.md`).

- If that file cannot be read, report the read failure explicitly and do not pretend it was read.
- Even before reading it, always keep these baselines: never discard others' changes, never alter/skip existing tests to force green results, never report unverified work as complete, and default to a single execution loop unless complexity warrants splitting.
<!-- AGENT_WORKFLOW_POINTER:END -->
```

---

## 3. 设计参考

[`agent-workflow.md`](./agent-workflow.md) 吸收了 Anthropic 文章 [Building agents: When to fold subagents into your main agent loop](https://claude.com/resources/articles/building-agents-when-to-fold-subagents-into-your-main-agent-loop) 的共享上下文、按需加载与按上下文边界拆分原则；具体边界、只读审核与收敛熔断条款以 [`agent-workflow.md`](./agent-workflow.md) 正文为准。
