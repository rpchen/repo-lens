# HTML 阅读包交付与机检契约（HTML & Tooling）

用途：约束 HTML 正式阅读包的**版式体验（顺）、迁址离线交付与机检工具链（真）**。非 HTML 任务整份跳过本文件。

---

## 1. 纯净阅读壳与长文版式基线（服务“顺”）

正式报告为**零外部运行依赖、双击离线可读**的单一入口 HTML 阅读包（无 CDN 字体/脚本/polyfill）。优先直接基于内置纯净基线壳 [assets/report-shell.html](../assets/report-shell.html) 装配（静态基线壳，非模板编译器），保证以下开箱即用的体验底线：

- **统一主内容版宽与插图限宽**：正文、标题、列表、边界卡、判定块、`<details>` 抽屉、轻卡片、表格与图示右缘齐平（如 `--measure: 64rem`）；**强制包含 `figure img { max-width: 100%; height: auto; }`**，防止大尺寸插图按自然像素撑破主栏或窄屏。章节间用慷慨留白与细分割线区隔，不给整章套重边框盒子；行高 `1.75–1.85`，行内 `<code>` 只用于真实标识符、路径、标志与路由。
- **可访问分形状组件与目录**：宽矩阵表保留原生 `<table>` 与 `th[scope]` 并放进可键盘聚焦 `<div tabindex="0" role="region" aria-label="...">` 横滚容器（内置壳按列数为 3 列及以上表格施加最小宽与单元格最小列宽，确保 390px 窄屏在容器内横向滚动而非把列压塌，2 列短表不触发多余横滚）；卡片网格采用 `minmax(min(100%, ...), 1fr)` 防窄屏溢出，卡片/边界卡/判定块与内容结构对齐；目录语义分组、**严禁把浏览器默认 `<ol>` 编号与既有章节号叠加造成双重编号**，不挤占主栏宽、窄屏平滑折起，高亮不只靠颜色，且内置壳支持页底触底兜底与点击/锚点即时同步高亮（短末节附录亦准确切换）。
- **渐进增强工具栏与无 JS 降级**：JS 专属控件在原始 HTML 中默认隐藏（直到脚本设置 `html[data-js="1"]` 才显示，无 JS 零死按钮）：
  1. **阅读态 ↔ 证据审计态**：原始 HTML 严禁预先静态隐藏 `.cite-id`/`.cite-rest` 或锁死 `data-view="read"`——无 JS 时所有引用自然折行显示完整标签。增强态下阅读态将 `.cite-id` 以无障碍视觉隐藏（禁 `display: none`）收为安静上标（如 `↗`），悬停/聚焦即刻高亮；审计态恢复完整高对比 `sourceId` 徽章（实线/虚线区分源码与文档）并高亮 `.ev-note` 与子图源码索引链接，**不自动展开抽屉以免滚跳**。
  2. **全部展开/收起抽屉**：一键切换全部原生 `<details>` 并用 `document` 捕获阶段 `toggle` 事件同步 `aria-expanded`；`<summary>` 内不放标题标签。
  3. **两态明/暗切换**：`<meta name="color-scheme" content="light dark">`＋头部微脚本防闪白，切换同步全部交互图 `iframe`（`rpr-theme-change`）。
- **引用上标与 WCAG 1.4.13 浮层**：使用 `scripts/citation-v3.mjs` 生成标准 `a.cite`（`span.cite-id` 紧接 `span.cite-rest` 零空白文本节点，不手改结构与文本），运行时从锚点文本动态构造 `position: fixed` 非裁切 `role="tooltip"`（视口钳制、正文抬高防遮本行、完整折行不截断），满足**可 `Escape` 关、指针可慢移入不消失、焦点与悬停双态持久**；触屏/无悬停设备提供就地可读方式。在文首/导览处用一句交代视图切换与上标交互。
- **结构合法性**：`<figure>`、提示卡、段落不得作 `<table>` 直接子元素；菜单/目录链接与目标标题一致；标注外链，区分阅读闭包本地依赖与外部源码链接。

---

## 2. 最终位置迁址交付门禁与主报告浏览器实测

复制、移动、改名或调整目录结构后，**原路径的 PASS 立即失效**，因为相对路径与清单/证据定位绑定物理位置：

1. **重建最终位置闭包**：从当前定稿资产装配新版本目录（勿整目录照抄历史产物，过程回执与旧截图留在包外）；重算全部本地 `href`、`src`、`srcset`、`object[data]`、`data-src`、`data-light`、`data-dark`，并刷新清单与证据中的路径、SHA-256 与字节数。
2. **最终位置四机检（新编 `v3` 报告）**：在目标工作目录运行 `delivery-audit.py`、`check-report.mjs`（按适用口径带 `--check-active-ids`）、`check-package.mjs`，以及主报告浏览器机械检查 `check-report-browser.mjs`（输出至包外过程目录：`--out <process-dir>/report-browser.json`，显式传 `--config <check.json>` 对账报告、配置与实际声明资产的文件哈希；历史旧格式复核见文末附录）。
3. **机械核验与最终隔离实开职责切分（消除百步手写 CDP 重复探测）**：将实际阅读闭包复制到独立空目录后，以下三方各自承接对应必验项、互不遗漏：
   - **单图原生检查（`live-diagram check <flow|class|lifecycle|sequence|scenario>`）**：承接单图几何、坐标防撞、`390px` 窄屏最小可读宽、各自浮窗与 `#toggle-motion` 暂停（`check scenario` 亦覆盖逐拍卡片锁高宽及 `prefers-reduced-motion`/`visibilitychange` 停播；详细覆盖范围与例外见 [figures.md](figures.md) §1–§5）；
   - **主报告浏览器机械回执（`check-report-browser.mjs --config <check.json>`）**：承接桌面（`1440×900`）与窄屏（`390×844`）双视口下整页及展开 `<details.drawer>` 后 `scrollWidth <= clientWidth`、宽表列防塌缩与横滚容器未裁切、桌面左侧目录滚到底与点击末节同步高亮、交互 `iframe` `260..2400px` 自然高贴合/`2400px` 滚到底/桌面零 15px 纵向残留槽、**桌面（`1440×900`）JS 开启态校验全部内嵌交互图可见舞台（含 `.svg-stage`、类图 `.stage-wrap`、折叠抽屉展开态补测、多 Tab 全量遍历与精确复位、`responsive` 仅查可见活跃面板，以及既有切步/索引动作复测，`1px` 容差，超限报 `interactive-iframe-stage-horizontal-overflow`；移动与无 JS 视口不触发此门禁）**、真实报告内多帧按实例零串扰逐 Tab 切换、场景切步与 `#diagram-source-index` 伸缩、主题切换与审计态同步（含切审计关主报告 `#cite-tooltip`、不误开抽屉且 `scenario` 保持不误播）、主报告可见 `a.cite` 键鼠分离路径＋滚动重定位、主/子页独立加载 JS-on 零 HTTP/WS 外链及零 JS 异常、以及主/子页无 JS 冷加载全视角/完整剧本读本与索引可读；
   - **作者最终装配位与视觉实看兜底**：作者在独立空目录打开成品实看补齐机检不代替的 5 项——① 跨章 `#view-<id>` 深链实际跳转点击可用；② OS `prefers-reduced-motion` 下动态交互图动画表现；③ `class` 图枚举值对照表中文排版可读性；④ 非首枚特殊位 `a.cite` 触屏/窄屏读感抽查；⑤ 交互图实际主栏嵌入位的明暗视觉零裁切、零双滚动条与自然观感。

---

## 3. 内置脚本速查与合并机检节律（全仓唯一权威源）

- **运行环境前提**：Node.js **≥ 22.4**（外部 `live-diagram` CLI `check` 验收使用全局 `WebSocket`；版本不足报 `UNVERIFIED`）、Python 3、本机 Chromium/Chrome/Edge；Windows 下用平台原生命令（不假定 Bash），写出清单/配置文件统一 **UTF-8 ＋ LF（`newline='\n'`）**，逐行读路径时显式 `strip()` 去 `\r`；脚本替换断言命中次数，复杂脚本写入 `.tmp/` 独立文件而非多层引号嵌套。

| 脚本（`<skill-root>/scripts/`） | 职责与标准调用 |
|---|---|
| `citation-v3.mjs` | 生成标准 `v3` `a.cite` 锚点：`node .../citation-v3.mjs <check.json> <sourceId> <path> <start> <end>`（子目录归档源调导出函数 `citation()` 传子目录） |
| `build-check-config.mjs` | 根据显式路径清单自动算哈希与 `skillIdentity`，以 UTF-8 LF 重建 `v3` `check.json`（禁目录盲扫）：`node .../build-check-config.mjs <manifest-input.json> <out-check.json>` |
| `check-report.mjs` | 主契约机检（源码行段、v3 引用、链接闭包、五类交互图自包含与索引/引用绑定、工作区材料身份）：`node .../check-report.mjs <check.json> [--check-active-ids]` |
| `check-report-browser.mjs` | 主报告浏览器机械验收（绑定 `check.json` 报告、配置与实际声明资产哈希，一次性测桌面+`390px` 溢出/无槽/桌面内嵌舞台全 Tab 横溢/收缩/主题同步/引用浮层/离线与无 JS）：`node .../check-report-browser.mjs <report.html> --config <check.json> [--out <receipt.json>]` |
| `check-package.mjs` | 只读包与声明回执身份机检（禁符号链接、防陈旧回执）：`node .../check-package.mjs <check.json>` |
| `delivery-audit.py` | 最终位置本地引用、惰性感知重复 ID 与清单/证据绑定审计：`python .../delivery-audit.py <report.html> [--manifest <m.json> --evidence <e.json>]` |

> **外部制图 CLI 对接**：`live-diagram` 五类交互图（`flow` / `class` / `lifecycle` / `sequence` / `scenario`）的渲染及单图无头浏览器几何/布局验收统一调用外部 `live-diagram` CLI（`node <live-diagram-cli> render|check <flow|class|lifecycle|sequence|scenario> ...`，报告规格必填 `"citationMode": "v3-strict"`，详见 [figures.md](figures.md) §1–§5）。

- **`--check-active-ids` 与无图紧凑报告口径**（对应 [design.md](design.md)）：新编完整多章与紧凑 HTML 报告在概览落位、批末/送审前与最终位置必传 `--check-active-ids`；窄范围局修按影响范围决定并声明；历史复核省略（v2 或未知旗标退出码 2）。经设计认定采用纯分步结构、不配图的小型紧凑 CLI/SDK HTML 报告，在 v3 `check.json`（及 `build-check-config.mjs` 输入）显式声明 `"allowNoDiagrams": true` 后通过 `check-report` 与 `check-package`（默认不声明仍 fail-closed 拦漏图）。
- **合并机检节律**（所有材料变更统一走此顺序，严禁只跑 `check-package`）：
  1. 概览首次落最终布局时，对当前切片跑 `check-report`（适用带 `--check-active-ids`）＋ `check-package` ＋ `delivery-audit.py <report.html>`（不传不存在的元数据旗标）＋ 对所有新增或变更交互图跑 `node <live-diagram-cli> check <flow|class|lifecycle|sequence|scenario> <output.html>`；
  2. 批末、送审前或修改任何 `workspaceMaterials`（设计书、偏离登记等）后：**先保存全部改动 → 用脚本重建 `check.json`（`interactiveDiagrams[]` 按图型声明 `"kind": "flow"|"class"|"lifecycle"|"sequence"|"scenario"`，`flow` 可省略）→ 重跑 `check-report` ＋ `check-package` ＋ 对变更交互图重跑 `live-diagram check` ＋ 在最终位置（或冻结前）对新编报告跑 `check-report-browser.mjs --config check.json --out <process-dir>/report-browser.json` → 再冻结**；若再次修改须重走本序。
- **送审只读清单**：冻结包身份给独立审核时，用脚本生成只读 SHA-256 清单（记路径基、覆盖范围、字节数与清单摘要）并在任务书引用，勿手抄 64 位哈希；盲读首读阶段仅给不含已知问题的干净视图。
- **机检盲区声明（fail-closed 但不替人验收）**：上述脚本只验证机械链接、自包含声明、几何坐标与文件身份，**绝不能**证明引用代码块真支撑主张语义、图是否一眼看懂、报告是否读得顺或产品运行表现；任何“脚本 PASS”均不得冒充可读/深度/语义验收通过。`citation-v3.mjs` 拦截正文与未标记链接中形似真实路径/常见文件名的裸行号（放行 `attempts: 0` 等普通键值，但对极少形似文件路径的写法如 `linux/amd64: 2` 宁严勿漏，正文避开歧义形态即可）。自定义剥离 `a.cite` 的统计脚本须用 DOM 解析器匹配 `cite` class（`href` 先于 `class` 输出）。

---

## 附录：历史版本兼容（仅历史复核按需加载）

- 新编报告一律采用 `contractVersion: 3`（v3 中 `evidence` 字段已改为可选兼容，仍由解析 HTML 自动提取覆盖）；`contractVersion: 2`（`schemas/check-v2.schema.json`）与无版本号 legacy 引擎（`legacy-check.mjs` / `legacy-convert.mjs`）仅用于显式标注的历史复核。
- 历史纯 Archify v3 报告（含旧 `diagrams[]` 静态图、`data-light`/`data-dark` 主题同步与声明资产哈希对账，无 `interactiveDiagrams`、含旧 5 字段 `expectedIdentity`）与历史旧版 Core-Flow 图（无 `data-geometry-contract="1"` 元数据）均按原合同保持向后兼容，不追溯补动态图或新几何元数据，复核时不传 `--check-active-ids`。
- 用新版 skill/检查器对历史 v3 报告做兼容回归时，须将原身份基线与衍生兼容配置分离（衍生配置仅刷新 `skillIdentity` 及 `expectedIdentity` 中的 `checkerSha256`/`skillPackageSha256`，保留历史报告/源码/图/回执原字节，于原工作目录运行）。
- `test-interactive-diagrams.mjs` 与 `test-delivery-audit.py` 属于 **skill 自身的脚本回归单测**，在迭代修改本 skill 脚本时必跑，不属于日常产品调研报告的交付动作。
