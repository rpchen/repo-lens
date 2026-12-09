# repo-lens

> **Source-driven repository product research, zero-dependency offline interactive HTML diagrams, and cross-tool AI agent collaboration rules.**
>
> [中文说明](./README.md) · [English README](./README.en.md) · [Live Interactive Gallery](https://rpchen.github.io/repo-lens/) · [Embedded Report Demo](https://rpchen.github.io/repo-lens/gallery/report-demo.html) · [Cross-Skill Contract](./CONTRACT.md)

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

---

## Preview

GitHub does not execute interactive HTML inline. Explore the **[Live GitHub Pages Gallery](https://rpchen.github.io/repo-lens/)** and the **[5-Diagram Report Shell Demo](https://rpchen.github.io/repo-lens/gallery/report-demo.html)** for interactive hover/keyboard popovers, bilingual enum tables, light/dark sync, pauseable signal motion, and fixed-commit source anchors.

<p>
  <img src="./docs/assets/gallery-light.png" alt="repo-lens Interactive Gallery (Light)" width="49%" />
  <img src="./docs/assets/gallery-dark.png" alt="repo-lens Interactive Gallery (Dark)" width="49%" />
</p>

<p>
  <img src="./docs/assets/report-light.png" alt="repo-lens Embedded Report Shell Demo" width="98%" />
</p>

---

## Included Assets

| Path | Role & Capabilities | Standalone? |
|---|---|---|
| [`skills/live-diagram/`](./skills/live-diagram/) | **Zero-dependency single-file offline interactive HTML diagram engine** (`v1.6.1`, `contractVersion: 1.0.0`): renders & verifies 5 diagram types (`flow`, `class`, `lifecycle`, `sequence`, `scenario`) with headless Chromium geometry/collision/responsive checks and a `cli.mjs --version` contract handshake | Yes |
| [`skills/repo-product-research/`](./skills/repo-product-research/) | **Evidence-based repository product research & offline HTML report workflow** (`v10.7.0`): staged source reading, inline standalone review/acceptance guardrails, fixed-commit `v3` citation auditing, and dual-viewport browser verification | Depends on `live-diagram` (install both together) |
| [`rules/agent-workflow.md`](./rules/agent-workflow.md) | **Optional cross-tool AI agent collaboration rule**: read-only review boundaries, 3-round convergence breakers, tiered disagreement handling, and verification integrity. Portable setup templates in [`rules/README.md`](./rules/README.md) | Optional reference |

---

## Prerequisites

- **Node.js ≥ 22.4** (uses built-in global `WebSocket` for zero-dependency headless Chromium CDP verification)
- **Local Chrome / Chromium / Edge** (auto-discovered, or override via `--browser <exe>` / `LIVE_DIAGRAM_BROWSER_PATH` / `CHROME_PATH`)
- **Python 3** (used by `delivery-audit.py` for offline bundle & duplicate-ID audits)

---

## Installation

### Recommended (`skills` CLI)

```bash
npx skills add rpchen/repo-lens
```

Both skills are installed side-by-side so `repo-product-research` discovers `../live-diagram` automatically. For split global/project installs, pass `--live-diagram <path>` or set `LIVE_DIAGRAM_ROOT`.

### Manual Cross-Tool Install

Copy `skills/live-diagram` and `skills/repo-product-research` into your tool's skills folder:

- **Codex / OpenCode / Pi**: `~/.agents/skills/`
- **Claude Code**: `~/.claude/skills/`
- **Antigravity**: register the absolute path to `skills/` in `~/.gemini/config/skills.json`

To optionally adopt `rules/agent-workflow.md`, see [`rules/README.md`](./rules/README.md).

---

## 60-Second Self-Check

From the cloned repository root:

```bash
# 1. Check live-diagram CLI version & contract handshake
node ./skills/live-diagram/scripts/cli.mjs --version

# 2. Run the root cross-skill contract test (~2s, no browser launch)
node ./tests/contract-test.mjs

# 3. Run headless Chromium geometry & protocol verification on a bundled sample diagram
node ./skills/live-diagram/scripts/cli.mjs check flow ./docs/gallery/diagrams/flow.html
```

---

## Contract & License

- Cross-skill interface guarantees (CLI version handshake, `cdp-browser.mjs` stable exports, `rpr-*` `postMessage` protocol, `v3-strict` citations, and LF `skillIdentity` invariance) are documented in [`CONTRACT.md`](./CONTRACT.md).
- Released under the **[MIT License](./LICENSE)**. Sample gallery diagrams are derived from static source analysis of public [`pingdotgg/t3code @ cba2f06bc`](https://github.com/pingdotgg/t3code/commit/cba2f06bc7fcaf14eb6a43754a03415ba9652c5f).
