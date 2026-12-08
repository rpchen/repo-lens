# 状态守卫与生命周期交互图规格与几何契约（`lifecycle`）

用途：编写 `live-diagram` 的 `lifecycle` 类型 JSON 规格，经 `cli.mjs render lifecycle` 渲染为单文件离线交互 HTML，并经 `cli.mjs check lifecycle` 完成显式角色、四向自环、双挂浮窗轨迹与 390px 窄屏/嵌入态验收。

---

## 1. 状态角色、正交分域与双挂交互红线

- **显式状态角色（禁止按零出边自动推导终态）**：每个 `states[]` 项须声明 `id` 与 `title`，并按语义显式指定 `role`：
  - `"initial"`：初始状态，渲染 `Initial` 徽章与入口标识；
  - `"regular"`（默认）：常规中间状态，单边框卡片；
  - `"terminal"`：业务终态，渲染 `.node-double-ring`（外扩 `4px`，`rx: 15`）＋ `Terminal` 徽章；
  - `"observation"`：异步旁路/审计观测节点，**即使图上零出边也必须保持单边框＋`Observation` 徽章**，严禁伪造双环终态。
  - DOM 中语义角色写入 `data-state-role`，交互触发器保留无障碍 `role="button"`。
- **正交多轴与多视角模式**：
  - 沿用 `layoutMode: "tabs"`（默认，1–3 个视角）与 `"responsive"`（2–3 断点，0 可见 Tab＋严格同内容不变式，含 `minWidth: 0` 兜底与最宽档 2D 构图）互斥架构；
  - 存在正交状态轴（如主执行生命周期 vs 审批/租约/观测轴）时，使用 `zones[]` 分域框明确切分（合法 `tone`：`blue`/`slate`/`amber`/`purple`/`green`/`red`）；无头 `check lifecycle` 会按真实 `getBBox()` 校验 `zone-pill` 不得与边标签、其他 `zone-pill` 或状态卡（含 `terminal` 外扩双环）重叠、不得超出画布，且 `zone-label` 不得溢出胶囊（细线 `edge-track` 穿 `zone-pill` 仍允许）。
- **跨视图全量一致**：
  - 同一 `state.id` 在多视角复现时，`role`/`title`/`code`/`summary`/`tone`/`popover`/`citations` 必须全等；
  - 同一 `transition.id` 在多视角复现时，`from`/`to`/`certainty`/`guard`/`trigger`/`effect`/`label`/`tone`/`popover`/`citations` 必须全等（`responsive` 下额外校验各变体标签与语义完全对齐，仅坐标几何与自环方向可随布局调整）。
- **状态卡＋转换守卫双挂 WCAG 1.4.13 浮窗**：
  - `states[]` 与带有交互内容（`guard`/`trigger`/`effect`/`popover`/`citations`）的 `transitions[]` 均生成画布触发器，并在 `#diagram-source-index` 拥有唯一逻辑条目（`data-item-id`：`state:<id>` / `tr:<id>`）；
  - 浮窗支持 `preview`（悬停 `90ms` 防斜穿延时或键盘 `focusin` 预览；当触发器正持有键盘焦点 `trigFocus` 时鼠标悬停他项不抢占）→ `pinned`（`click` / `Enter` / `Space` 固定，移走指针或失焦后再次 `Tab` 回来仍保持固定）→ `closed`（`Escape` 关闭且先置 `suppressedEl` 防重开，锚点横向出屏时自动滚回可视区再还焦）；
  - **`verified` 转换确定性标签规则**：若转换声明了 `guard`/`trigger`/`effect`/`popover` 或非空 `citations` 但省略了 `label`，渲染器依次回退生成 `trigger` → `[guard]` → `effect`；若全空且仅传 `popover`/`citations` 则拒绝渲染。
  - **`unverified` 转换**：`certainty: "unverified"` 转换（含自环）**必须提供非空 `label`**（及手工坐标模式下的有效 `labelPos`），图面一律渲染 `"未证实 · <label>"` 静态点线（无箭头、无粒子）。
- **双模式引用**：
  - `citationMode: "optional"`（默认）：可省略引用或附 `{ "label": "...", "href": "..." }` 普通链接，也可混放严格 `v3` 引用；
  - `citationMode: "v3-strict"`：强制每个活跃 `state` 具备 ≥1 条有效 `v3` 引用，且凡 `certainty !== "unverified"` 并携带交互元数据（`guard`/`trigger`/`effect`/`popover`/`citations`）的转换也须具备 ≥1 条有效 `v3` 引用；`unverified` 转换允许省略 `citations`（若提供则须为合法 `v3` 锚点）。

---

## 2. 推荐尺寸、四向自环规则与几何公式

- **推荐状态卡尺寸**：常规/终态/观测卡片建议 `w: 190`–`220`、`h: 88`–`96`（含 `Initial`/`Terminal`/`Observation` 右上徽标时须为徽标预留右宽，`Observation` 徽标宽约 `78u`＋右边距 `10u`，6–7 字中文标题建议 `w >= 210` 并保证标题与徽标净距 `>= 2u`；若卡片需挂 `left`/`right` 自环，卡片高度须满足扣除上下圆角与 `6u` 余量后直边可用长度 `>= 44u`，即常规卡片 `h >= 80`、`terminal` 卡片 `h >= 78`）。
- **自环合法组合与默认方向**：
  - `from === to` 视作自环转换：允许省略 `selfLoop`（默认 `{ side: "top" }`）、`selfLoop: true`（同默认 `side: "top"`），或 `{ side: "top" | "bottom" | "left" | "right", bulge?: number, span?: number }`；
  - `from !== to` 时若设置非 `false`/`undefined` 的 `selfLoop` 将直接报错拒绝；
  - 同一节点同侧存在多条自环时须显式错开 `span` / `bulge` 防止共线重叠。
- **可见外轮廓双分离端口与自环净距契约**：
  - 设状态卡可见外轮廓为 `V = nodeVisibleRect(state)`（`terminal` 在 `node` 外扩 `4u`、`rx: 15`；其余 `rx: 12`）。自环在指定 `side` 平直边对称取两端口 `P_start`、`P_end`（`span >= 44u`、距 `V` 圆角起止点 `>= 6u`），向外延展 `bulge >= 34u` 后平滑圆角折回落入 `P_end`；
  - `verified` 自环须将 `<marker>` `refX` 与尖端对齐使实算 `arrowTip` 落在 `P_end`（距 `V <= 2.5u`）且胶囊距 `arrowTip` `d_tip >= 8u`；`unverified` 自环无箭头，仅验两端点贴合与分离；
  - 默认胶囊中心按真实 `(pw, ph)`、`strokeWidth` 与采样容差 `0.8u` 自动计算外偏 `offset = Math.ceil(((side === 'left' || side === 'right') ? pw : ph) / 2 + sw / 2 + 0.8 + 8)`（满足 `d_edge - sw / 2 - 0.8 >= 6u` 且原始外缘距离 `d_edge <= 28u`）；手传 `labelPos` 违反上述区间则在渲染期直接失败。
- **桌面嵌入参考净宽与布局度量**：`render` 与 `check` 均在逐视图 `layoutMetrics` 输出 `width` 与 `minReadableWidth`；`>= 640px` 嵌入态 `12px` 水平内边距（`1022px` 嵌入净宽 `998px`）及 `> 998px` 非阻断 `INFO`（`desktop-embedded-width`）公共规则见 [SKILL.md](../SKILL.md)。

---

## 3. 最小规格骨架（可直接 `cli.mjs render lifecycle`）

```json
{
  "diagramId": "task-run-lifecycle",
  "title": "TaskRun 状态守卫与双轴协同",
  "subtitle": "悬停或点击状态卡与转换标签查看守卫条件与源码",
  "citationMode": "optional",
  "views": [{
    "id": "main",
    "tabLabel": "主运行周期",
    "title": "执行主轴与正交审批/观测轴",
    "subtitle": "显式标注 Initial / Terminal / Observation",
    "width": 840,
    "height": 420,
    "zones": [
      { "label": "执行主轴", "tone": "blue", "x": 24, "y": 24, "w": 792, "h": 220 },
      { "label": "正交协调与观测轴", "tone": "amber", "x": 24, "y": 266, "w": 792, "h": 130 }
    ],
    "states": [
      {
        "id": "queued", "title": "等待派工", "code": "status: queued", "role": "initial",
        "tone": "blue", "x": 48, "y": 96, "w": 170, "h": 88,
        "summary": "落持久化队列待调度",
        "popover": { "body": "仅当通过配额与幂等守卫后才允许派发进入 running。" }
      },
      {
        "id": "running", "title": "执行中", "code": "status: running", "role": "regular",
        "tone": "blue", "x": 334, "y": 96, "w": 180, "h": 88,
        "summary": "持有沙箱租约与心跳"
      },
      {
        "id": "completed", "title": "已完成", "code": "status: completed", "role": "terminal",
        "tone": "green", "x": 604, "y": 96, "w": 180, "h": 88,
        "summary": "结果落盘并释放租约"
      },
      {
        "id": "telemetry", "title": "审计快照已记录", "code": "TelemetryFlushed", "role": "observation",
        "tone": "purple", "x": 584, "y": 292, "w": 212, "h": 88,
        "summary": "零出边旁路观测（非终态）"
      }
    ],
    "transitions": [
      {
        "id": "acquire", "from": "queued", "to": "running", "tone": "blue",
        "label": "派发准入", "trigger": "dispatch()", "guard": "quotaAvailable",
        "points": [[218, 140], [334, 140]], "labelPos": [276, 140],
        "popover": { "body": "校验并发配额并签发独占租约。" }
      },
      {
        "id": "heartbeat", "from": "running", "to": "running", "tone": "blue",
        "selfLoop": { "side": "top", "bulge": 38, "span": 64 },
        "label": "续租心跳", "guard": "leaseValid",
        "popover": { "body": "周期续约防止工作区被后台回收。" }
      },
      {
        "id": "finish", "from": "running", "to": "completed", "tone": "green",
        "label": "结果落盘", "points": [[514, 140], [600, 140]]
      },
      {
        "id": "observe", "from": "completed", "to": "telemetry", "tone": "purple",
        "label": "异步观测", "points": [[694, 188], [694, 292]]
      }
    ]
  }]
}
```
