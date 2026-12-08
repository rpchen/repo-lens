# 图示制作、交互与几何契约（Figures）

用途：承接 [design.md](design.md) 已选定的图示载体，规范五类合法原生交互图（**外部 `live-diagram` 的 `flow` / `class` / `lifecycle` / `sequence` / `scenario`**）的报告端硬约束、外部 CLI 映射、原生检测边界与回执对接。**无契约手绘图不属合法交付形态。**

---

## 1. 核心流程动态架构图（`interactiveDiagrams` ＋ 外部 `live-diagram` `flow`）

- **遵循当前已安装 `live-diagram` 合同**（以当前环境 `live-diagram/SKILL.md` 与 `references/flow.md` 为唯一权威源，包含网格坐标公式、五色色调枚举、渲染期穿卡/共线拦截、`layoutMetrics` 留白与宽度提示、无头几何修法与动效/WCAG 1.4.13 浮窗细节，不在此双份复写；以下仅说明本 skill 的报告端硬约束与接口映射）。
- **报告端必填硬约束：`"citationMode": "v3-strict"`**（`live-diagram` 默认 `"optional"` 允许无引用或普通参考链接，但本报告消费端 `check-report.mjs` 强制每个活跃图节点具备有效严格 `v3` 引用——漏写 `"citationMode": "v3-strict"` 产生的无引用图会被 `check-report.mjs` fail-closed 拦截）。每个活跃节点须含 ≥1 条严格 `v3` 引用：支持 `scripts/citation-v3.mjs` 生成的 `a.cite` 字符串（含旧 `{ html }` 包装）或结构化对象 `{ source, path, start, end }`（Git 源 4 字段即可；归档子图默认以最终输出 HTML 所在目录为 `reportDir`、`process.cwd()` 为 `base`，显式传入不一致 `reportDir` 时 CLI 报错拒绝）。`<script>` 严禁硬编码源码 URL 字面量。
- **标准外部 CLI 调用**（`<live-diagram-cli>` 为已安装 `live-diagram` 技能的 `scripts/cli.mjs`，如 `~/.agents/skills/live-diagram/scripts/cli.mjs`；`<spec.json>` 归过程件放 `.tmp/`，不进阅读包）：
  ```
  node <live-diagram-cli> render flow <spec.json> <output.html>
  node <live-diagram-cli> check  flow <output.html> [--browser <exe>] [--out <receipt.json>]
  ```
  1. 浏览器发现优先级：`live-diagram` 按 `--browser > LIVE_DIAGRAM_BROWSER_PATH > CHROME_PATH > CHROMIUM_PATH > EDGE_PATH > RPR_BROWSER_PATH > 自动发现`；若报告任务需强制覆盖通用浏览器环境变量，显式传 `--browser <exe>`；
  2. **禁止手工修改渲染后的 HTML 补脚本或坐标**；任何调整一律回改 `<spec.json>` 重跑 `render flow` ＋ `check flow`（浏览器/字体异常返回 `UNVERIFIED` 退出码 `2`）。
- **报告专属构图红线与嵌入契约**：
  - **1–3 关联视角与首视角红线**：多视角顶部出分段 Tab 并联动主副标题；**默认首视角必须直呈主推常态主干链路与改变决策的核心守卫/边界**，严禁把红线藏进次级 Tab 或浮窗，禁把无关子系统拼成大杂烩。
  - **视角直达深链**：跨章复用副视角时（如第 3 章直达视角 `resume`），公开 `view.id` 统一用 ASCII 标识符 `[A-Za-z0-9_-]+`，主报告链接指向 `<relative-path>.html#view-<viewId>`，保证有/无 JS 均精准命中同一面板并过跨文件锚点检查。
  - **二维拓扑、机制深度与反空洞红线**：完整产品须用二维分域 `<svg>` 拓扑（淡彩虚线分组框标驻留侧/信任域、判定菱形 `diamond`、双环重点卡 `double` 或闭环回流），4 节点及以上须用多套合法语义色（`blue`/`amber`/`purple`/`green`/`red`，勿填 `orange`）；仅 3–5 节点紧凑单流可设 `compactLinear: true`。**严禁拿议论文评语充当节点**；未证实关系默认撤线，确需示意候选关系时显式设 `certainty: "unverified"` 并附非空 `label` 与有限 `labelPos`。
  - **文案、跨视图一致性与离线自包含**：节点标题、边标签与纯文本 `popover.body`/`summary` 守 [writing.md](writing.md) 平实人话（禁 HTML/Markdown 标签）；跨视图复用同 `node.id` 语义字段须一致；单文件离线零外部运行时依赖，父子页均禁 `<base href>`（含 `<noscript>` 内）。
- **主报告成对嵌入结构与 `check.json` 声明**（统一主栏宽，禁 `srcdoc`，禁放 `<template>` 内；`check.json` 的 `interactiveDiagrams[]` 中 `kind` 可省略或写 `"flow"`）：
  ```html
  <figure class="interactive-diagram-figure" data-diagram-id="core-flow">
    <iframe src="diagrams/core-flow.html" title="核心流程动态架构图" height="580" data-diagram-id="core-flow"></iframe>
    <figcaption class="diagram-bar">
      <span>核心流程动态架构图（悬停或键盘聚焦节点查看机制与源码）</span>
      <span class="diagram-actions">
        <a class="audit-source-link" href="diagrams/core-flow.html#diagram-source-index" target="_blank" rel="noopener noreferrer">节点源码索引 ↗</a>
        <a href="diagrams/core-flow.html" target="_blank" rel="noopener noreferrer">独立全屏打开 ↗</a>
      </span>
    </figcaption>
  </figure>
  ```
- **桌面嵌入舞台零横滚红线（五类交互图共享）**：在 `1440×900` 桌面阅读栏（`--measure: 64rem`）JS 开启态下，五类内嵌交互图可见舞台（`flow`/`lifecycle`/`sequence`/`scenario` 的 `.svg-stage` 与 `class` 的 `.stage-wrap`，含全部 Tab、`responsive` 当前可见档及折叠抽屉展开态）不得出现横向溢出（`scrollWidth - clientWidth > 1` 即由 `check-report-browser.mjs` 判 `FAIL`；移动与无 JS 视口仍保留局部横滚）。超限时须调整原 `<spec.json>` 重跑单图与报告机检（若旧版临界图仅缺新版 `998px` 嵌入净宽，可直接用当前通过契约握手的 `live-diagram` 从原规格重渲并重绑哈希）。
- **交付前必做人工与浏览器核查**：`check flow` 实测单图无头几何、Tab 切换收缩、`responsive` `@media` 无 JS 切换、`#diagram-source-index` 开合伸缩、`#view-<id>` 打开、`390px` 窄屏与 `#toggle-motion` 暂停（注意其暂停检验测的是 `#toggle-motion` 开关，不替代 OS `prefers-reduced-motion` 检查）。交付前须过 `check-report-browser.mjs`，并在明暗双主题与桌面/窄屏实看嵌入位，核对真实执行主体、OS `prefers-reduced-motion` 表现与跨章 `#view-<id>` 直达可用性。

---

## 2. 交互式实体类图（`interactiveDiagrams` ＋ 外部 `live-diagram` `class`）

适用场景：深读章的**实体视图**（立清核心领域对象、前置配置、枚举值对照表、关键动作与 UML 归属关系），兼得“保留源码真实英文标识符”与“悬停/点击即看中文释义、枚举值与固定版本源码”，并随 `interactiveDiagrams[]` 纳入 `check-report.mjs` 与 `check-package.mjs` 全套契约校验。

- **遵循当前已安装 `live-diagram` 合同**（以当前环境 `live-diagram/SKILL.md` 与 `references/class.md` 为唯一权威源，包含自动行列网格、正交 SVG UML 连线、≤1120px 窄宽防断词与浮窗细节；以下仅说明报告端硬约束与 CLI 映射）。
- **报告端必填硬约束：`"citationMode": "v3-strict"`**：强制每个实体（或其成员）至少具备 1 条严格 `v3` 引用（支持 `citation-v3.mjs` 生成的 `a.cite` 字符串或结构化对象 `{ source, path, start, end }`，归档子图规则同 §1），拒绝普通文本、非 `cite` 锚点与任意 HTML；阅读态浮窗仅显示简洁 `查看源码 ↗` 而不平铺路径，主报告切审计态（`rpr-view-change: audit`）才展开完整路径；实体有自有引用时类卡仅展示自身引用（不堆叠下属成员引用），省略自有引用时回退展示成员引用。
- **实体聚焦与克制**：每张图聚焦本章 **3–6 个核心实体**（2–3 列，每卡 2–4 个关键属性、1–3 个关键动作）；`label`/`name`/`type` 保留源码真实英文标识符，`zhName`/`zhLabel` 用简短中文标明业务含义；关键枚举字段必附 `enumValues: [{ value, zh }]`；水平关系胶囊控制在 2–5 个汉字防挤占列间距。
- **标准外部 CLI 调用与主报告嵌入**（`<spec.json>` 归过程件放 `.tmp/`）：
  ```
  node <live-diagram-cli> render class <spec.json> <output.html>
  node <live-diagram-cli> check  class <output.html> [--browser <exe>] [--out <receipt.json>]
  ```
  1. 主报告沿用 §1 同一 `<figure class="interactive-diagram-figure">` 成对嵌入，并在 `check.json` 的 `interactiveDiagrams[]` 中**显式声明 `"kind": "class"`**；
  2. 产出后必过 `check class` 在 **960px（报告内嵌宽，含 `#diagram-source-index` 开合伸缩）与 1360px（独立全屏宽）** 双视口验证零横向溢出、零卡片/胶囊重叠、点击弹出含 `a.cite` 浮窗、`Escape` 焦点归还及零未捕获 JS 异常；注意 `check class` 测浮窗与键盘但**不判断枚举值对照表文字是否紧凑易懂**，须在主报告实际嵌入位实看明暗主题与枚举表中文可读性。

---

## 3. 交互式生命周期状态机图（`interactiveDiagrams` ＋ 外部 `live-diagram` `lifecycle`）

适用场景：深读章的**状态视图**或独立状态守卫机制，以显式状态角色（`initial`/`regular`/`terminal`/`observation`，不靠零出边误推终态）、正交分域、四向自环与状态/转换双挂源码浮窗讲清状态流转。

- **遵循当前已安装 `live-diagram` 合同**（以 `live-diagram/SKILL.md` 与 `references/lifecycle.md` 为唯一权威源，不在此复写节点/自环/浮窗/动效细节；以下仅说明报告端硬约束）。
- **报告端必填硬约束：`"citationMode": "v3-strict"` 与 `"kind": "lifecycle"`**：
  1. `check.json` 的 `interactiveDiagrams[]` 须显式声明 `"kind": "lifecycle"`，且图舞台须明确输出 `data-citation-mode="v3-strict"`（省略或 `"optional"` 即使塞满 `a.cite` 仍会被 `check-report.mjs` fail-closed 拦截）；
  2. 所有状态（`state:*`）与已证实可交互转换（`tr:*`，`certainty !== "unverified"`）须具备 `>= 1` 条严格 `v3` `a.cite` 引用；仅显式声明 `certainty: "unverified"` 的可交互转换允许省略引用，但**索引 `<article>` 内严禁出现普通参考链接（如无 `#L` 的 `a.ref-link`）或未标记链接**；`tabs` / `responsive` 跨面板同 ID 的状态角色与证实状态须一致。
- **标准外部 CLI 与原生检查边界**：
  ```
  node <live-diagram-cli> render lifecycle <spec.json> <output.html>
  node <live-diagram-cli> check  lifecycle <output.html> [--browser <exe>] [--out <receipt.json>]
  ```
  - 沿用 §1 同一 `<figure class="interactive-diagram-figure">` 成对嵌入。`check lifecycle` 覆盖双挂浮窗、四向自环净距、`390px` 窄屏、嵌套宿主 `2400px` 双分支、`responsive` `@media` 无 JS 切换与 `#diagram-source-index` 锚点；嵌入式主报告 Tab/索引无串扰伸缩与独立页全视角无 JS / JS-on 零外链由 `check-report-browser.mjs` 统一承接，语义主次与明暗主题观感仍须人工实看。

---

## 4. 严格时序交互图（`interactiveDiagrams` ＋ 外部 `live-diagram` `sequence`）

适用场景：多参与者按时间先后严格交错、含激活期（淡色填充描边激活条）、参与者生灭（`create`/`destroy`）与 `alt`/`opt`/`loop`/`par`/`break`/`critical` 组合片段的核心链路深读。

- **遵循当前已安装 `live-diagram` 合同**（以 `live-diagram/SKILL.md` 与 `references/sequence.md` 为唯一权威源，不在此复写布局/生灭/激活栈/组合片段/统一粒子规则；以下仅说明报告端硬约束）。
- **报告端必填硬约束：`"citationMode": "v3-strict"` 与 `"kind": "sequence"`**：
  1. `check.json` 的 `interactiveDiagrams[]` 须显式声明 `"kind": "sequence"`，且图舞台须明确输出 `data-citation-mode="v3-strict"`（省略或 `"optional"` 仍被 `check-report.mjs` 拒收）；
  2. 全部参与者（`part:*`）、交互组合片段（`frag:*`）与已证实可交互消息（`msg:*`，`certainty !== "unverified"`）须具备 `>= 1` 条严格 `v3` `a.cite` 引用；仅显式声明 `certainty: "unverified"` 的消息允许省略引用（但索引 `<article>` 内同样**严禁普通链接或未标记链接**，且跨面板同 ID 证实状态须与索引 `<article>` 一致）；
  3. `check-v2.mjs` 仅对唯一可解析 `<script id="sequence-meta" type="application/json">` 中匹配已验索引 `a.cite` 的 `expectedLinks` 开窄例外，可执行 `<script>` 与其他 JSON 字段仍零例外扫描源码 URL 字面量。
- **标准外部 CLI 与原生检查边界**：
  ```
  node <live-diagram-cli> render sequence <spec.json> <output.html>
  node <live-diagram-cli> check  sequence <output.html> [--browser <exe>] [--out <receipt.json>]
  ```
  - 沿用 §1 同一 `<figure class="interactive-diagram-figure">` 成对嵌入。`check sequence` 覆盖三挂浮窗、`390px` 窄屏滚离与还焦、`960 -> 390 -> 960` 嵌套宿主与 `2400px` 双分支、`responsive` 模式 `@media` 规则存在性与 `#diagram-source-index` 自动展开；主报告内嵌同步、独立页双视角无 JS 冷加载与 JS-on 离线检测由 `check-report-browser.mjs` 承接，长片段可读性与明暗对比仍须人工实看。

---

## 5. 场景推演动态交互图（`interactiveDiagrams` ＋ 外部 `live-diagram` `scenario`）

适用场景：深读章按需增配的**场景推演视图**，在 2–4 列固定部件拓扑下分步演练先后多条独立指令的跨部件双向流转、前置状态分叉、异步请求/确认两阶段收敛及各部件内部状态、句柄与上下文轨道的因果演进（**不替代全局 `flow` 过程图**）。

- **遵循当前已安装 `live-diagram` 合同**（以 `live-diagram/SKILL.md` 与 `references/scenario.md` 为唯一权威源，不在此复写列/走廊/锁高块/阶段门禁/`after` DAG 细则；以下仅说明报告端硬约束）。
- **报告端必填硬约束：`"citationMode": "v3-strict"`、`"kind": "scenario"` 与两层诚实分离**：
  1. `check.json` 的 `interactiveDiagrams[]` 须显式声明 `"kind": "scenario"`，且图舞台须明确输出 `data-diagram-kind="interactive-scenario"`、`data-diagram-id`（与 `check.json` 登记 `id` 一致）、`data-geometry-contract="1"` 与 `data-citation-mode="v3-strict"`（省略或 `"optional"` 即使塞满 `a.cite` 仍会被 `check-report.mjs` fail-closed 拦截）；
  2. 全部节点（`node:*`）、全部系统机制（`mech:*`）及声明了自有引用的边（`edge:*`）均须具备 `>= 1` 条通过来源清单与行段实查的严格 `v3` `a.cite` 引用（**无 `unverified` 0 引用豁免**）；索引 `<article>` 内严禁普通链接（如 `a.ref-link`）或未标记链接；仅允许位于 `#diagram-source-index` 内 `<ol class="reader-steps"> <li class="reader-step">` 中的无引用标记 `<a class="reader-mech-link" href="#idx-...">` 指向同索引对应步的 `mech:*` `<article>`，索引外禁放带引用标记的锚点或普通 `http(s)` 外链；
  3. `check-v2.mjs` 仅对唯一可解析 `<script id="scenario-meta" type="application/json">` 中按 owner 精确匹配已验索引 `a.cite` 的 `expectedLinksByOwner` `href` 开窄例外，`label`/其余 JSON 字段、`#scenario-runtime` 与可执行 `<script>` 均零例外扫描 Git 与归档相对路径型源码行链；
  4. **真机制层 × 示意剧本层诚实分离**：真实部件职责与机制守卫归 `nodes`/`mechanisms`/`#diagram-source-index`，示意场景标签（`scenarioBadge`）、句柄、载荷与步骤快照归推演剧本，严禁把示意句柄/载荷写成源码常量，亦不得拿单趟示意剧本掩盖硬边界；`scenario` 为单拓扑单时间轴，**不套用 `flow` 的 `#view-<id>` 视角深链**。
- **标准外部 CLI 与原生检查边界**：
  ```
  node <live-diagram-cli> render scenario <spec.json> <output.html>
  node <live-diagram-cli> check  scenario <output.html> [--browser <exe>] [--out <receipt.json>]
  ```
  - 沿用 §1 同一 `<figure class="interactive-diagram-figure">` 成对嵌入。`check scenario` 覆盖逐拍几何与胶囊净空、卡片锁高宽、单播放控制与单行工具栏、粒子/虚线动效及 `prefers-reduced-motion`/`visibilitychange` 中断、三挂点浮窗、390px 窄屏、无 JS 读本与 `rpr-*` 宿主夹具；主报告真实嵌入切步/索引伸缩零串扰、主题/审计同步不误播、双视口禁用 JS 读本与 JS-on 零外链由 `check-report-browser.mjs` 统一承接；剧本因果真实性、反向边取舍（禁画机械空 OK）与主栏明暗视觉观感仍须人工实看。
