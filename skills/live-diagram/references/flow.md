# 动态架构流程图规格与几何契约（`flow`）

用途：编写 `live-diagram` 的 `flow` 类型 JSON 规格，经 `cli.mjs render flow` 渲染为单文件离线交互 HTML，并经 `cli.mjs check flow` 完成真实渲染几何、分区胶囊与嵌入/窄屏验收。

---

## 1. 设计边界（渲染器已内置视觉/动效/WCAG，作者管好拓扑与内容）

- **两种多面板模式（`layoutMode` 二选一，互斥）**：
  - **`layoutMode: "tabs"`（默认，省略即此模式）**：1–3 个不同语义视角，多视角在顶部生成分段 Tab 并联动主副标题，单视角不显示 Tab 栏。默认首视角必须直呈核心主链路与改变决策的关键守卫/边界；公开 `view.id` 用 ASCII 标识 `[A-Za-z0-9_-]+`，直达深链为 `<file>.html#view-<viewId>`。
  - **`layoutMode: "responsive"`（同内容响应式宽窄布局）**：同一流程的 2–3 套宽/窄屏排版变体，DOM 中**不渲染任何读者可见 Tab**（`.tab-btn`/`[role="tab"]` 为 0），由容器/视口宽度唯一决定当前面板（`#view-*` hash 不覆盖宽度选择，`#diagram-source-index` 保持可达）；关闭 JS 时依靠级联纯 CSS `@media (min-width: ...)` 自动切换。硬约束：
    1. 每个变体必须声明唯一非负整数 `minWidth`，升序排列为 `0 = b_0 < b_1 < ... < b_{k-1}`（必含 `minWidth: 0` 兜底，其余正断点均 `≥ 320`），定义无断档半开区间 `[b_i, b_{i+1})`（最宽档 `[b_{k-1}, ∞)`）；`tabLabel` 可选；
    2. **严格同内容不变式**：所有断点变体必须具备完全一致的 `node.id` 集合（含跨视图节点语义字段全等），且每条边必须具备有效 `from`/`to`、`edge.label` 仅允许省略/`null` 或字符串（拒绝 `0`/`false` 等非字符串）且非空 `label` 必须配有限 `[x, y]` `labelPos`，各变体规范化边语义多重集 `{ from, to, tone, certainty, label }` 必须完全一致（保留平行重边，允许 `points`/`radius`/`labelPos`/`dur`/`delay` 随布局调整）；
    3. 仅对最宽变体保留 2D 多列与 `width >= 480` 约束，非最宽窄屏变体允许单列竖排与 `width >= 320`。
- **二维拓扑与五色语义分色**：常规 `tabs` 视角与 `responsive` 最宽变体在 4 节点及以上必须使用 2D 构图（仅 3–5 节点极简线性流设 `"compactLinear": true` 或 `responsive` 非最宽窄屏变体允许单列竖排）；所有变体（含 `responsive` 窄屏变体）在 4 节点及以上仍须至少使用 2 种语义色调（显式 `"compactLinear": true` 除外）。
  - 合法节点/边 `tone` 枚举：`blue`（核心主链）/ `amber`（审批、工具与守卫）/ `purple`（外部服务与原生分支）/ `green`（持久化与闭环回流）/ `red`（阻断与异常）。**切勿填写 `orange`**。
  - 合法分域 `zones[].tone` 枚举：上述 5 色外额外支持 `slate`（中性域，默认）。
  - 合法节点 `shape`：`card`（常规节点）、`double`（双环重点边界卡）、`diamond`（判定菱形）。节点须是真实部件、状态或机制落点，避免空洞评语充当节点。
- **已证实边 vs 未证实边**：默认 `certainty: "verified"`（起点圆点＋终点实心箭头＋发光流向粒子）。需示意候选/未证实关系时显式设 `certainty: "unverified"` 并提供非空 `label` 与有限 `[x, y]` `labelPos`，渲染器自动呈中性静态点线（无箭头/无粒子/不参与聚焦加粗）。
- **跨视图节点语义一致**：同一 `node.id` 在多个视角复现时，`title` / `code` / `summary` / `tone` / `popover` / 归一化后的 `citations` 必须一致，仅允许坐标几何与形态不同。
- **窄屏保底可读宽与局部横滚（渲染器自动内置）**：渲染器按每视图真实 SVG 字号（辅文 `≥ 7.8px`、主标题 `≥ 9.2px` 设计下限）与 `viewBox.width` 连续推导 `data-min-readable-width` 与 `--svg-min-w`（当最小字为 `11px` 时，`380/480/960/1280/1360/1600` 画布保底宽依次为 `270/341/681/908/965/1135px`），并在 `layoutMetrics` 中输出 `width` 与 `minReadableWidth`。窄屏（如 `390px`）或桌面较窄容器宽度小于保底宽时，仅在 `.svg-stage` 内启用局部横向滚动与可发现提示（无 JS 态由 `.view-panel` 容器查询 `@container` 自动对齐舞台实际宽，扣除任意 15px 纵槽），保持根页面零横溢、`responsive` 窄档零多余横滚，并随 `.svg-stage` 横滚联动浮窗重定位/滚离自动关闭与 `Escape` 可见还焦；桌面嵌入 `>= 640px` 内边距收窄至 `12px`（`1022px` 嵌入参考净宽 `998px`）及 `> 998px` 非阻断 `INFO`（`desktop-embedded-width`）规则见 [SKILL.md](../SKILL.md)。
- **纯文本浮窗与双模式引用**：
  - `popover.body` 与 `summary` 按纯文本渲染，不解析 Markdown 或 HTML（勿写 `**` 或 `<b>`）。
  - `citationMode` 默认 `"optional"`：节点可省略 `citations`（归一化为空数组，浮窗自动隐藏来源区），可传结构化普通链接 `{ "label": "架构设计说明", "href": "https://..." }`（`href` 仅允许非空主机 `http(s)://` 或无 scheme 相对路径，浮窗直接展示 `label`），也可传或混放严格 `v3` 引用（浮窗展示“查看源码 ↗”，同一节点混放两类链接均保留）。
  - `citationMode: "v3-strict"`：强制每个节点至少 1 条严格 `v3` 引用（支持旧 `a.cite` 字符串、`{ html }` 包装或结构化 `{ source, path, start, end }`；Git 仅四字段必填；归档默认 `reportDir` 为最终输出 HTML 目录、`base` 为 `process.cwd()`，CLI 下显式 `reportDir` 与输出目录不一致时直接报错），并保留完整 `#diagram-source-index` 与 `rpr-*` `postMessage` 嵌入契约。

---

## 2. 标准网格坐标约定与端口中点公式（降低反复改几何的试错成本）

规划 2D 布局时直接按统一网格落坐标，可一次性避开绝大多数几何报错：

- **推荐节点尺寸**：
  - 常规卡片 / 双环卡：`w: 220`, `h: 88`（最多 2 行短摘要；双环卡可视外框额外向外扩 `4px`）
  - 判定菱形：`w: 170`, `h: 88`（文本尽量 1–2 行短词，防止斜边溢出）
- **推荐网格步长**：
  - 列起点 `x(c) = 48 + c * 290`（两列卡之间净距 `70px`，足以容纳 2–5 字水平胶囊）
  - 行起点 `y(r) = 56 + r * 144`（两行卡之间净距 `56px`，足以走正交折线与垂直胶囊）
  - 分域框 `zone`：包裹内部节点时，左/右外扩 `22px`，上外扩 `34px`（给顶部 `zone-pill` 留空），下外扩 `22px`；画布 `width` / `height` 在最外侧元素基础上再留 `28–36px` 边距。
- **端口连接点公式**（确保 `endpoint-attachment` ≤ `2.5px`）：
  - 卡片右端口 `[x + w, y + h / 2]`，左端口 `[x, y + h / 2]`，下端口 `[x + w / 2, y + h]`，上端口 `[x + w / 2, y]`
  - 双环卡连接外环或内框均可（校验器取较近轮廓），推荐直接连卡片外边或外扩 `4px`
  - 菱形四顶点：上 `[x + w / 2, y]`、右 `[x + w, y + h / 2]`、下 `[x + w / 2, y + h]`、左 `[x, y + h / 2]`
- **边标签 `labelPos` 放置**：
  - 优先放在最长无交叉水平段中点 `[(x1 + x2) / 2, y1]`，确保胶囊中心距自有边 ≤ `12px`、且不碰起终点节点轮廓和其他边。
  - 多条平行边走不同通道时，中心线间距至少保持 `≥ 12px`（避免触发 `edge-collinear-overlap` ≤ `2.2u` 阈值）。

---

## 3. 最小规格骨架（可直接 `cli.mjs render flow`）

### 3.1 默认 `optional` 模式（无引用 ＋ 普通参考链接）

```json
{
  "diagramId": "order-pipeline",
  "title": "订单履约动态架构流程图",
  "subtitle": "展示受理、风控判定与履约落库主链（悬停或点击节点查看机制）",
  "citationMode": "optional",
  "views": [{
    "id": "main",
    "tabLabel": "主链与判定",
    "title": "订单履约主链与风控分支",
    "subtitle": "核心受理、风控守卫与异步落库路径",
    "width": 940,
    "height": 340,
    "zones": [
      { "label": "网关与风控域", "tone": "blue", "x": 26, "y": 28, "w": 574, "h": 276 },
      { "label": "履约与持久化域", "tone": "green", "x": 636, "y": 28, "w": 278, "h": 276 }
    ],
    "nodes": [
      {
        "id": "ingress", "title": "订单受理", "code": "POST /orders", "summary": "幂等校验后入队",
        "tone": "blue", "shape": "double", "x": 48, "y": 72, "w": 220, "h": 88,
        "popover": { "body": "校验请求签名与幂等键，避免重复扣款。" },
        "citations": [{ "label": "接口契约文档", "href": "https://example.com/docs/orders" }]
      },
      {
        "id": "risk", "title": "风控判定", "code": "checkRisk",
        "tone": "amber", "shape": "diamond", "x": 388, "y": 72, "w": 170, "h": 88,
        "popover": { "body": "按额度与频次规则决定直通或拦截。" }
      },
      {
        "id": "fulfill", "title": "履约落库", "code": "commitOrder", "summary": "事务写入并派发库存",
        "tone": "green", "shape": "card", "x": 664, "y": 72, "w": 220, "h": 88,
        "popover": { "body": "写主订单表并投递库存扣减事件。" }
      },
      {
        "id": "reject", "title": "风控拒单", "code": "403 Blocked", "summary": "记录审计事件后返回",
        "tone": "red", "shape": "card", "x": 363, "y": 204, "w": 220, "h": 80,
        "popover": { "body": "命中高危规则时立即终止，不触发下游履约。" }
      }
    ],
    "edges": [
      { "id": "e1", "from": "ingress", "to": "risk", "tone": "blue", "points": [[272, 116], [388, 116]], "label": "风控检查", "labelPos": [330, 116] },
      { "id": "e2", "from": "risk", "to": "fulfill", "tone": "green", "points": [[558, 116], [664, 116]], "label": "放行", "labelPos": [611, 116] },
      { "id": "e3", "from": "risk", "to": "reject", "tone": "red", "points": [[473, 160], [473, 204]], "label": "拦截", "labelPos": [473, 182] }
    ]
  }]
}
```

### 3.2 `v3-strict` 模式补充说明

将 `"citationMode": "v3-strict"` 置于顶层，并为每个节点提供至少 1 条严格 `v3` 引用（支持 `<a ... class="cite">` 字符串、`{ "html": "<a ...>" }` 或结构化 `{ "source": {...}, "path": "src/a.ts", "start": 1, "end": 12 }`）。

### 3.3 同内容响应式宽窄布局最小骨架（`layoutMode: "responsive"`）

```json
{
  "diagramId": "order-responsive",
  "title": "订单履约主链（宽窄自适应）",
  "subtitle": "宽屏横排、窄屏竖排，按容器宽度自动切换且零多余 Tab",
  "layoutMode": "responsive",
  "views": [
    {
      "id": "narrow", "minWidth": 0, "width": 360, "height": 540,
      "nodes": [
        { "id": "a", "title": "受理", "tone": "blue", "x": 70, "y": 40, "w": 220, "h": 88 },
        { "id": "b", "title": "风控", "tone": "amber", "shape": "diamond", "x": 95, "y": 210, "w": 170, "h": 88 },
        { "id": "c", "title": "落库", "tone": "green", "x": 70, "y": 380, "w": 220, "h": 88 }
      ],
      "edges": [
        { "id": "e1", "from": "a", "to": "b", "tone": "blue", "points": [[180, 128], [180, 210]], "label": "校验", "labelPos": [180, 169] },
        { "id": "e2", "from": "b", "to": "c", "tone": "green", "points": [[180, 298], [180, 380]], "label": "放行", "labelPos": [180, 339] }
      ]
    },
    {
      "id": "wide", "minWidth": 680, "width": 920, "height": 240,
      "nodes": [
        { "id": "a", "title": "受理", "tone": "blue", "x": 48, "y": 76, "w": 220, "h": 88 },
        { "id": "b", "title": "风控", "tone": "amber", "shape": "diamond", "x": 376, "y": 76, "w": 170, "h": 88 },
        { "id": "c", "title": "落库", "tone": "green", "x": 652, "y": 76, "w": 220, "h": 88 }
      ],
      "edges": [
        { "id": "e1", "from": "a", "to": "b", "tone": "blue", "points": [[268, 120], [376, 120]], "label": "校验", "labelPos": [322, 120] },
        { "id": "e2", "from": "b", "to": "c", "tone": "green", "points": [[546, 120], [652, 120]], "label": "放行", "labelPos": [599, 120] }
      ]
    }
  ]
}
```

---

## 4. 无头几何校验、分区胶囊、响应式断点与嵌入态滚动条验收

`cli.mjs check flow <diagram.html>` 在真实无头 Chromium 中检验以下 SVG 几何规则（`render` 阶段已前置快检 `edge-crosses-node` 与 `edge-collinear-overlap`；胶囊、分区标题与文本边界仅在无头检查期按真实 `getBBox()` 验收），并自动执行嵌入态 `iframe` 自适配与零滚动条验收（对齐 `260–2400px` 宿主限高）：

| 检查项 | 含义 | 常见定点修法 |
|---|---|---|
| `pill-overlap` | 边标签胶囊互相重叠 | 拉开相邻边通道或错开 `labelPos` 的 X/Y |
| `pill-obscures-unrelated-edge` | 边标签胶囊盖住其他边（含半线宽） | 将 `labelPos` 挪到本边另一空白段 |
| `pill-far-from-own-edge` | 边标签胶囊距自有边 > `12u` | 将 `labelPos` 对齐回本边某段坐标上 |
| `pill-overlaps-node` | 边标签胶囊压到节点（含双环与菱形） | 增大列距/行距或缩短边标签至 2–5 字 |
| `zone-pill-overlaps-edge-pill` / `zone-pill-overlaps-zone-pill` / `zone-pill-overlaps-node` | 分区标题胶囊与边标签、其他分区胶囊或节点（含双环与菱形）重叠（细线 `edge-track` 穿 `zone-pill` 仍允许） | 调整 `zone.x`/`zone.y`、挪开 `labelPos` 或加大节点与分域顶边留白 |
| `canvas-bounds` / `text-overflow` / `pill-text-overflow` / `zone-label-overflow` | 元素（含 `zone-pill`）出画布或文字超出卡片/菱形/胶囊/分区标题胶囊 | 调大 `view.width`/`height`、拉宽节点或精简标题文字（单改 `zone.w` 不加宽按标题估算的 `zone-pill`） |
| `endpoint-attachment` / `endpoint-graze` | 边端点脱节或擦边（> `2.5u`） | 用 §2 端口中点公式把首尾点精确落到轮廓上 |
| `edge-crosses-node` | 边穿过无关节点或深切自身内部 | 改走节点外侧通道并加正交拐点 |
| `edge-collinear-overlap` | 两条边正长度共线重叠或同边 180° 折返 | 为并行边分配不同 X/Y 轨道（间距 ≥ `12px`） |
| `responsive-*` | 响应式模式混入可见 Tab、断点断档、边界切版错误或无 JS `@media` 失效 | 由新版 `render flow` 重新渲染，勿手改 HTML |
| `iframe-scrollbar-gutter` / `iframe-vertical-overflow` / `iframe-horizontal-overflow` / `iframe-shrink-failed` | 嵌入 `iframe`（满宽自然高 `≤ 2400px`）残留 15px 滚动条槽、溢出或短内容未回缩（超 `2400px` 截顶时另验可滚到底或完整可见且零横向溢出） | 若为旧版 v1.0.1/v1.1.0 预渲染 HTML，使用新版 `cli.mjs render flow` 从原 `<spec.json>` 重渲染即可 |
| `narrow-svg-font-too-small` / `narrow-min-width-mismatch` / `narrow-stage-*` / `narrow-scroll-hint-*` / `narrow-popover-*` / `narrow-root-horizontal-overflow` | 390px 独立或嵌入态 SVG 实际渲染字号低于下限（全量 `< 7.2px` 或主标题 `< 8.8px`）、保底宽契约不符、局部横滚/提示失效、根横溢或浮窗与舞台横滚联动异常 | 若为旧版 v1.1.0 宽图 HTML，用新版 `cli.mjs render flow` 从原 `<spec.json>` 重渲染即可；切勿手改渲染后 HTML |
