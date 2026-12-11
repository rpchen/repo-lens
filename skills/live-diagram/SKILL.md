---
name: live-diagram
description: Generate zero-dependency, single-file offline interactive HTML diagrams (flow, class, lifecycle, sequence, scenario) with headless Chromium geometry/layout verification and optional/v3-strict source citations. 生成零外部依赖、双击离线可读的单文件交互式 HTML 图表（支持多视角动态架构流程图 flow、双语交互实体类图 class、状态-守卫-正交轴生命周期交互图 lifecycle、严格时序交互图 sequence 与固定列分步场景推演动态交互图 scenario，内置无头浏览器几何/布局硬检与可选/严格源码引用双模式）。Use when asked for interactive SVG/HTML architecture flowcharts, bilingual UML class diagrams with enum tables, state machine lifecycle diagrams with guards/self-loops/orthogonal zones, strict sequence diagrams with lifelines/activation bars/combined fragments, fixed-column step-by-step scenario walkthrough diagrams, or repo-product-research v3-strict interactive figures. Do NOT force-fit unsupported static exports (SVG/PNG/WebM), ERD, timeline, or waterfall charts into this skill.
---

# Live Diagram

零第三方依赖的单文件离线交互图引擎：由 JSON 规格确定性渲染出带明暗主题、WCAG 1.4.13 交互浮窗与无 JS 降级的独立 HTML，并通过真实无头 Chromium 完成几何与布局硬检。

## 环境前提

- **Node.js ≥ 22.4**（内置全局 `WebSocket`，版本不足时 `check` 返回 `UNVERIFIED` 退出码 `2`）
- 本机已安装 Chromium / Chrome / Edge（浏览器发现优先级：`--browser` ＞ `LIVE_DIAGRAM_BROWSER_PATH` ＞ `CHROME_PATH` ＞ `CHROMIUM_PATH` ＞ `EDGE_PATH` ＞ `RPR_BROWSER_PATH` ＞ Playwright 缓存与系统默认路径）
- 零 npm 安装，产物严禁任何远程或外链运行时资源。

## 图型路由（按需加载对应手册）

先按需求选定图型，**只加载对应图型的参考手册**，不一次性塞满上下文：

| 图型 `<type>` | 适用场景 | 必读手册 |
|---|---|---|
| `flow` | 跨主体架构主链、多视角流程（1–3 Tab）或同内容宽窄响应式布局（`layoutMode: "responsive"`，0 可见 Tab＋无 JS 自动切换）、分域框、判定菱形、流向粒子与节点机制浮窗 | [references/flow.md](references/flow.md) |
| `class` | 核心领域对象、配置契约、保留代码英文原名＋中文释义＋枚举值对照表＋正交 SVG UML 连线 | [references/class.md](references/class.md) |
| `lifecycle` | 高严谨度状态机与生命周期（`initial`/`regular`/`terminal`/`observation` 显式角色、正交状态轴、四向自环校验、状态卡＋转换守卫双挂浮窗与源码双模式） | [references/lifecycle.md](references/lifecycle.md) |
| `sequence` | 严格时序图（泳道生命线、互斥激活条、`create`/`destroy` 生灭、统一动效语义、`alt`/`opt`/`loop`/`par`/`break`/`critical` 组合片段、参与者/消息/片段三挂点浮窗与源码双模式） | [references/sequence.md](references/sequence.md) |
| `scenario` | 场景推演动态交互图（固定列拓扑、双向走廊消息胶囊、锁定高度状态/演化轨、真机制与示意场景双层分离、单键播放暂停、无 JS 完整剧本与全步无头硬检） | [references/scenario.md](references/scenario.md) |

在技能根目录可直接执行的自检命令（`bash` / `pwsh` 通用）：

```bash
node ./scripts/cli.mjs --version
node ./scripts/cli.mjs types
```

## 四步短闭环工作流

1. **选图型并读手册**：按上表阅读对应 `references/<type>.md`，确认构图红线、坐标/网格规则与最小 JSON 骨架。
2. **编写 JSON 规格**：将过程 `<spec.json>` 写至临时目录（不污染最终交付目录），根据场景选择 `citationMode`：
   - **`optional`（默认）**：适合方案设计、代码走读与架构讲解。节点/实体可省略 `citations`（自动归一化为空数组），也可附加结构化普通链接 `{ "label": "说明标题", "href": "https://...或相对路径" }`，或混放严格 `v3` 源码引用。
   - **`v3-strict`**：面向严格源码溯源或嵌入 `repo-product-research` 报告。强制每个活跃节点/实体/已证实转换至少具备 1 条严格 `v3` 引用（旧 `a.cite` 字符串、`{ html }` 包装或结构化 `{ source, path, start, end }`；Git 仅需四字段，归档默认以最终输出 HTML 目录为 `reportDir`、`process.cwd()` 为 `base`，CLI 下显式 `reportDir` 与输出目录不一致时报错拒绝）。
3. **渲染并运行无头浏览器验收**：
   - 具体图型调用示例（`bash` / `pwsh` 通用；在技能根目录运行，需先在 `./tmp/demo.spec.json` 备好真实输入规格）：
     ```bash
     node ./scripts/cli.mjs render flow ./tmp/demo.spec.json ./tmp/demo.html
     node ./scripts/cli.mjs check  flow ./tmp/demo.html
     ```
   - 通用语法说明（替换尖括号占位符后执行，勿将占位符原样粘贴到 PowerShell）：
     `node <skill-root>/scripts/cli.mjs render <flow|class|lifecycle|sequence|scenario> <spec.json> <output.html>`
     `node <skill-root>/scripts/cli.mjs check  <flow|class|lifecycle|sequence|scenario> <output.html> [--browser <exe>] [--out <receipt.json>]`
   - `render` 退出码：`0` 成功（stdout 输出 JSON 摘要：`flow` / `lifecycle` / `sequence` 含逐视图 `layoutMetrics[]`（含 `width` 与 `minReadableWidth`）及结构化非阻断 `INFO` `advisories[]`；`scenario` 含单对象 `layoutMetrics` 与字符串 `advisories[]`（宽 `> 1360u` 时提示）；`advisories` 均不影响退出码）｜`1` 规格或渲染期几何校验失败｜`2` 参数或文件读写错误。
   - `check` 退出码：`0` `PASS`（`flow` / `lifecycle` 附 `views[].layoutMetrics`、`sequence` 附 `panels[].layoutMetrics`，三者顶层附结构化非阻断 `INFO` `advisories[]`，不影响退出码；`class` / `scenario` 回执不含这两字段）｜`1` `FAIL`（按返回的 `violations[]` 定点修 `spec.json` 后重渲染重检）｜`2` `UNVERIFIED`（无浏览器、字体异常、契约缺失、`--out` 与输入同文件/别名或写盘失败）。
   - 多图可用 `node <skill-root>/scripts/cli.mjs check-batch --item flow a.html --item sequence b.html [--browser <exe>] [--out <receipt.json>] [--concurrency <1-5>]`，回执按输入顺序保留每张图的检查结果。
   - 批量退出码优先级为 2（参数、读写或任一项 UNVERIFIED）> 1（至少一项 FAIL）> 0（全 PASS）。
   - 批量默认最多 3 并发。普通图全部查完后，lifecycle 和 sequence 在同一浏览器内按输入顺序逐张独占检查。`--concurrency 1` 和 `LIVE_DIAGRAM_HOST=cold` 均按输入顺序串行检查。
   - **禁止手工修改渲染后的 HTML 补脚本或坐标**；任何调整一律回改 `<spec.json>` 重新 `render` ＋ `check`。
4. **目检后交付**：在浏览器实看明暗双主题与目标视口宽度（独立全屏 / 嵌入窄宽），确认中文排版清晰、浮窗与枚举/链接正确后再向用户交付 HTML 路径。

## 契约边界与验证诚信

- **生产者 vs 报告消费者边界**：`live-diagram` 负责严格语法校验、安全转义重建锚点、单图自包含、几何/布局/嵌入态 `iframe` 自适配（含零 15px 残留滚动条槽与短内容回缩）及 `flow` / `lifecycle` / `sequence` / `scenario` 390px 窄屏保底可读宽与局部横滚验收，并完整保留 `data-geometry-contract="1"`、`data-diagram-kind`、`#diagram-source-index` 与 `rpr-*` `postMessage` 嵌入协议；消费端的真实源清单 `inspect` 绑定校验与宿主版心硬门禁仍由 `repo-product-research` 负责。`flow` / `lifecycle` / `sequence` 在 JS 嵌入态（`data-embedded="1"`）且视口 `>= 640px` 时自动将 `.diagram-shell` 水平内边距收至 `12px`（独立打开、`390px` 移动嵌入与无 JS 态均维持 `20px`），使 `1022px` 桌面嵌入舞台净宽对齐 `scenario` 的 `998px`；`minReadableWidth > 998px` 时仅产出非阻断 `INFO`（`desktop-embedded-width`，`responsive` 模式仅针对 `1022px` 实际生效变体判定），不阻断独立宽图。当前下游 `repo-product-research` 的 `check-v3.schema.json` 及配套静态/浏览器检查器已全量支持 `flow` / `class` / `lifecycle` / `sequence` / `scenario`（含身份摘要保留、逐拍机制归属与双视口无 JS 读本校验）。对既有旧版渲染 HTML，若用新版 `check` 命中新增几何门禁（如 `zone-pill` 压盖/越界或 `zone-label-overflow`）须按违例调整原 `<spec.json>`（如移位或精简标题）后重渲染；若仅需更新桌面嵌入内边距与宽度回执，直接用新版 `cli.mjs render` 从原 `<spec.json>` 重渲染即可。
- **跨技能稳定契约面**：对外承诺三项稳定接口，破坏性变更须升 `contractVersion` 主版本号：
  1. `cli.mjs --version`（同义 `-v` / `version`）：返回退出码 `0` 及 JSON `{ status: "OK", skill: "live-diagram", version, contractVersion: "1.0.0", types }`；
  2. `scripts/lib/cdp-browser.mjs` 稳定具名导出：`discoverBrowser`、`launchBrowser`、`CdpSession`、`terminateBrowserAndCleanProfile`、`isSameFileIdentity`、`writeReceiptSafe`、`evalInBrowser`；
  3. 嵌入与引用契约：`data-geometry-contract="1"`、`data-diagram-kind`、`data-citation-mode`、`#diagram-source-index` 与 `rpr-*` `postMessage` 协议。
- **机检盲区声明**：`check` PASS 仅代表几何坐标、布局防溢出/防重叠与交互契约通过，**不代替**人工目检语义准确性、构图主次与暗色主题可读性；未目检时须如实说明“已通过自动化检查，尚未人工目检”。
