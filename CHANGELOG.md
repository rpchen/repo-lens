# Changelog

All notable releases of `repo-lens` are documented in this file.

## [v1.0.1] - 2026-12-09

Bug-fix & interaction polish release.

### Fixed & Improved
- **`skills/live-diagram` (`v1.6.1`, `contractVersion: 1.0.0`)**:
  - Allow explicit user click on `#toggle-motion` ("Resume / Play") to restore dashed flow and glowing particle animations across `flow`, `lifecycle`, `sequence`, and `scenario` diagrams even when OS `prefers-reduced-motion: reduce` is active, while keeping default load paused and immediately pausing if the OS switches to reduced motion at runtime.
  - Add backward-compatible `rpr-drawers-change` (`{ type: 'rpr-drawers-change', open: boolean }`) `postMessage` support across all 5 diagram renderers (validating `event.source === window.parent` and `typeof open === 'boolean'`) to toggle `#diagram-source-index` and trigger height re-reporting without breaking `rpr-view-change: 'audit'` invariants.
- **`skills/repo-product-research`**:
  - Update `assets/report-shell.html` so the toolbar "Expand / Collapse all drawers" button toggles both report body drawers (`details.drawer`) and embedded diagram source-index drawers via `rpr-drawers-change`, including late-loading `iframe` replay on `rpr-diagram-ready` and diagram-only reports.
  - Extend `check-report-browser.mjs` and `test-interactive-diagrams.mjs` to verify cross-`iframe` drawer synchronization and height recovery at desktop (`1440x900`) and mobile (`390x844`) viewports.
- **Docs & Contract**:
  - Document `rpr-drawers-change` and `live-diagram >= 1.6.1` pairing in `CONTRACT.md`.
  - Regenerate the GitHub Pages interactive gallery (`docs/gallery/diagrams/*.html` and `docs/gallery/report-demo.html`) with the updated renderers and report shell.

## [v1.0.0] - 2026-12-08

Initial public open-source release (MIT License).

### Included Assets
- **`skills/live-diagram` (`v1.6.0`, `contractVersion: 1.0.0`)**: Zero-dependency, single-file offline interactive HTML diagram renderer and headless Chromium geometry/layout verifier supporting 5 diagram types (`flow`, `class`, `lifecycle`, `sequence`, `scenario`), `cli.mjs --version` contract handshake, and stable `lib/cdp-browser.mjs` exports.
- **`skills/repo-product-research` (`v10.7.0`)**: Source-driven repository product research & offline HTML report workflow with inline standalone review/acceptance guardrails, `live-diagram` contract handshake, v3 citation auditing, and multi-viewport browser checks.
- **`rules/agent-workflow.md`**: Optional cross-tool AI agent collaboration workflow reference rule with portable thin-pointer setup templates in `rules/README.md`.
- **Verification & Showcase**: Root `CONTRACT.md`, cross-skill `tests/contract-test.mjs`, GitHub Actions CI, and sanitized GitHub Pages interactive gallery (`docs/`) featuring all 5 diagram types and an embedded report shell demo built from public [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code) source.
