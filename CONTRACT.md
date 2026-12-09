# Cross-Skill Contract (`contractVersion: 1.0.0`)

本文件定义 `repo-lens` 仓库内两个伙伴技能——`live-diagram`（提供方）与 `repo-product-research`（消费方）——之间的稳定接口边界。两技能可独立安装或演进，但在联用时必须满足本契约。

This document defines the stable interface contract between the two companion skills in `repo-lens`: **`live-diagram`** (provider) and **`repo-product-research`** (consumer).

---

## 1. CLI Version Handshake (`cli.mjs --version`)

### Provider (`skills/live-diagram/scripts/cli.mjs`)

- Supported aliases: `--version`, `-v`, `version` (with no extra positional arguments; extra arguments exit with code `2`).
- Exit code: `0`.
- Stdout JSON schema:

```json
{
  "status": "OK",
  "skill": "live-diagram",
  "version": "1.6.1",
  "contractVersion": "1.0.0",
  "types": ["flow", "class", "lifecycle", "sequence", "scenario"]
}
```

- `types` MUST match the canonical diagram type keys exposed by `cli.mjs types`.
- Backward-compatible additive fields are allowed within major contract version `1.x`. Breaking any contract surface below requires bumping `contractVersion` major to `2.0.0`.

### Consumer (`skills/repo-product-research/scripts/check-report-browser.mjs`)

Before launching Chromium or validating report HTML, `check-report-browser.mjs` invokes `resolve(liveDiagramRoot, 'scripts', 'cli.mjs') --version` synchronously (5000 ms timeout) from the **same resolved `live-diagram` root** used to import `scripts/lib/cdp-browser.mjs`:

1. Process must complete without error/signal and exit `0`.
2. Stdout must parse as a non-null, non-array JSON object with `status === 'OK'` and `skill === 'live-diagram'`.
3. `contractVersion` must be a valid **SemVer 2.0.0** string (§§2, 9, 10, 11) with `major === 1` and precedence `>= 1.0.0` (e.g., `1.0.0`, `1.2.0`, `1.2.0+build.7` are accepted; `1.02.0`, `1.0.0-alpha`, `2.0.0` are rejected).
4. Any mismatch fails closed with exit code `2` and receipt `{ status: "UNVERIFIED", reason: "live-diagram-contract-incompatible", detail: "...", violations: [] }`.

---

## 2. Stable Internal Module Exports (`scripts/lib/cdp-browser.mjs`)

`repo-product-research` directly imports Chromium CDP utilities from `live-diagram/scripts/lib/cdp-browser.mjs`. The following **7 named exports** are part of the v1.0.0 stable surface and MUST NOT be renamed, removed, or have breaking signature changes within `contractVersion 1.x`:

1. `discoverBrowser(explicitPath)`
2. `launchBrowser(browserExe, userDataDir, timeoutMs)`
3. `CdpSession` (class)
4. `terminateBrowserAndCleanProfile(child, session, profileDir)`
5. `isSameFileIdentity(inputPath, outPath)`
6. `writeReceiptSafe(receipt, outPath, diagramPath)`
7. `evalInBrowser(htmlPath, expression, opts)`

Additionally, `scripts/lib/is-main.mjs` is kept byte-identical across both skills and checked by `tests/contract-test.mjs`.

---

## 3. Embedded Diagram `postMessage` Protocol (`rpr-*`)

Offline `file://`-safe communication between a parent report (`report-shell.html`) and embedded interactive diagram `<iframe>` elements (`render-{flow,class,lifecycle,sequence,scenario}.mjs`):

| Message `type` | Direction | Purpose |
|---|---|---|
| `rpr-diagram-ready` | Child `iframe` → Parent | Announces initial diagram mount (`diagramId`, `height`, view metadata) |
| `rpr-diagram-resize` | Child `iframe` → Parent | Reports content height updates after tab switch, step change, or `#diagram-source-index` toggle |
| `rpr-theme-change` | Parent → Child `iframe` | Syncs light/dark theme (`theme: 'light' \| 'dark'`) and audit state (`view: 'read' \| 'audit'`) |
| `rpr-view-change` | Parent ↔ Child `iframe` | Coordinates view switching / deep-link `#view-<id>` synchronization |
| `rpr-drawers-change` | Parent → Child `iframe` | Syncs the report toolbar "Expand/Collapse all drawers" state (`open: boolean`) with each embedded `#diagram-source-index` drawer and triggers `rpr-diagram-resize` (`live-diagram >= 1.6.1`; backward-compatible within `contractVersion 1.x`) |

Parent listeners MUST bind `event.source === iframe.contentWindow` and match `diagramId`, while child listeners MUST validate `event.source === window.parent` (and `typeof open === "boolean"` for `rpr-drawers-change`) so multi-diagram pages remain isolated even under `file://` (`origin === "null"`).

---

## 4. Citation Contract (`v3-strict` & `#diagram-source-index`)

- `live-diagram` defaults to `citationMode: "optional"` for standalone diagrams, and supports `citationMode: "v3-strict"` for `repo-product-research` reports.
- Under `v3-strict`, every active node/mechanism must resolve to at least one strict `v3` `a.cite` link inside `#diagram-source-index` (DOM single source of truth; `<script>` blocks MUST NOT hardcode source URL literals).
- Path validation (`validPath`) and `v3` anchor formatting between `live-diagram/scripts/lib/citation.mjs` and `repo-product-research/scripts/citation-v3.mjs` MUST stay mutually consistent (verified by `tests/contract-test.mjs`).

---

## 5. Cross-Platform `skillIdentity` Invariance

- `repo-product-research/scripts/build-check-config.mjs` computes `skillIdentity` by hashing raw file bytes of every regular file under `skills/repo-product-research/` and rejects symlinks.
- Therefore, all managed skill directories in `repo-lens` MUST contain **only regular files (zero symlinks)** and **UTF-8 (no BOM) with LF (`\n`) line endings**, enforced by `.gitattributes` and `tests/contract-test.mjs`.
