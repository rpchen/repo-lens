# 场景推演动态交互图规格与几何契约（`scenario`）

用途：编写 `live-diagram` 的 `scenario` 类型声明式 JSON 规格，经 `cli.mjs render scenario` 自动排版并渲染为单文件离线交互 HTML，经 `cli.mjs check scenario` 完成全步遍历几何硬检、卡片锁定、单播放入口、三挂点浮窗、390px 窄屏、无 JS 剧本与 `rpr-*` 嵌入协议验收。

---

## 1. 适用边界与构图护栏

- **何时选 `scenario`（而非 `flow` / `sequence` / `lifecycle`）**：
  - 选 `scenario`：组件位置固定（2–4 列）、需要读者按「第 1 步 → 第 N 步」逐步看到**组件间来回发消息**的同时**各部件内部状态、句柄或上下文轨道同步演进**（如智能体派发/路由/中止、并行扇出与汇总、幂等网关状态演进）；
  - 选 `flow`：多视角 Tab 或静态架构总览；
  - 选 `sequence`：强调严格纵向时间轴、激活条与 `alt`/`opt`/`loop`/`par` 组合片段；
  - 选 `lifecycle`：单一实体状态机、守卫与四向自环；
  - 超出本技能范围：静态 SVG/PNG/WebM 导出、一页讲或代码健康分析不属于 `live-diagram` 职责，不强行套用。
- **两层分离（真机制层 vs 示意剧本层）**：
  - **真机制层（写进 `nodes`、`edges`、`mechanisms`、`citations`）**：真实组件职责、机制守卫/副作用、源码链接；
  - **示意剧本层（写进 `scenarioBadge` 与 `steps[]`）**：具体一趟推演的场景标签、消息胶囊、句柄/载荷举例、逐拍状态与轨道快照；不可把真实机制与举例场景混写。
- **前置状态不省略**：若某一拍依赖前置状态（例如「空闲态才能新建」或「必须先处于运行中才能追加注入 / 中止」），必须先显式画一拍把系统带入前置态，再展示触发。
- **独立动作编号清晰**：多个相互独立的典型操作（如「① 新建」「② 追加注入」「③ 中止」）按顺序编号并在 `shortLabel` / `title` 中明示触发边界。
- **双向流转取舍规则（禁止画机械空回包）**：
  - **必须画反向边（右 → 左）**：下游动作会回写上游状态/注册表、触发上游新决策、确认异步取消/退出（如 `acknowledge` 阶段），或把多路结果汇聚回上游时；
  - **不画反向边**：纯单向通知或仅返回无状态机械 `OK` 且不改变上游卡片任何字段时省略，保持走廊清爽。
- **多阶段异步动作分离（阶段门禁）**：涉及「发出请求 → 后台确认 → 结束收敛」的异步动作（如 Abort / 取消），须用成对的 `stage`（`request` | `acknowledge` | `finalize`）和 `stageGroup` 声明在不同 `mechanisms` 上并分布在先后不同步骤；同组允许停在 `request` 或 `acknowledge`，但**拒绝无先前 `request` 的 `acknowledge`/`finalize`、同组重复 `request` 以及同拍跨阶段**。
- **单一播放入口**：画布仅在单行横滚工具栏 `#step-toolbar` 中提供一个 `#toggle-motion`（`▶ 播放` / `⏸ 暂停`），默认暂停在 `entryStepId`；右上角 `.corner-controls` 仅保留独立打开时可见的 `#toggle-theme` 按钮，禁止出现第二处动效按钮。

---

## 2. 规模边界与核心字段契约

| 维度 | 硬上限 / 规则 |
|---|---|
| `columns` | `2–4` 列，每列声明 `{ id, title }`；节点按 `columnId` 归列 |
| `nodes` | `2–9` 张卡，每列 `1–3` 张；静态锁高锁宽（全拍尺寸漂移 `<= 0.5px`） |
| `zones` | 可选，包裹连续列范围 `columnIds`；跨域连线经过域框处自动裁口 |
| `edges` | 总数 `1–32` 条；仅允许**相邻列正向/反向边**（每条相邻列走廊最多 `8` 条物理边）或**同列上下相邻卡片竖向边**（同一对相邻卡正反合计最多 `1` 条）；禁止跨列长飞线、同列隔卡边与自环；所有已声明边须至少被一拍使用 |
| `steps` | `2–10` 拍，每拍 `0–4` 条 `hops`（允许某拍零 `hop` 表示基线或内部状态演进） |
| `hop.capsule` | 每条胶囊文案 `<= 28` 显示单位（中文约 `1.85` 单位，ASCII 约 `1.0` 单位），禁止换行 |

### 关键结构约定

1. **卡片 `blocks`（4 类固定高度内容块）**：
   - `text`：`{ id, kind: "text", label?, text }` — 静态说明块；
   - `slots`：`{ id, kind: "slots", role?, items: [{ id, kicker?, title, desc?, monoTitle?, tone?, mechanismId? }] }`（`2–4` 项）— 静态入口/策略槽位，支持按拍 `highlightSlots` 高亮并点击弹出 `mech:<mechanismId>`；
   - `fields`：`{ id, kind: "fields", layout?: "rows"|"summary", items: [{ key, label, style?: "pill"|"text" }] }` — 投影全局共享状态键（与卡片头部可选 `headBadge: { key }` 共用键空间）；
   - `track`：`{ id, kind: "track", heading?, slotCount: 2|3 }` — 固定槽数演化轨（如对话轮次 / 上下文历史），每个槽呈 `kept` / `active` / `empty` 三态。
2. **共享状态与轨道更新（确定性归约，无隐式初值）**：
   - `initialFields`：对象，**声明全图所有共享状态键及初值** `{ "<key>": { "text": "...", "tone"?: "slate|blue|green|amber|purple|red" } }`；所有 `fields` 块与 `headBadge` 只读投影其中键；每拍 `fieldDeltas` 为 `[{ key, text, tone? }]`，未知键或同拍重复写同一键直接报错。
   - `initialTracks`：可选对象 `{ "<nodeId>.<blockId>": [{ kind, tone?, tag, text, sub? }] }`，按 `<nodeId>.<blockId>` 精确定位（支持多张卡各有名为 `history` 的局部轨道）；省略初值的轨道自动用 `slotCount` 个 `empty` 占位槽初始化；每拍 `trackUpdates` 为 `[{ nodeId, blockId, slots }]` **整轨替换**，槽数须等于 `slotCount`，同拍重复更新同一轨道拒绝。
3. **步内编排 `hops`、`after` 与唯一引用归属**：
   - 每个 `hop` 声明 `{ id, edgeId, mechanismId?, capsule, handle?, payload?, tone?, after? }`；
   - `mechanismId` 若显式给出，**必须属于本拍 `step.mechanismIds`**（省略时默认取 `step.mechanismIds[0]`）；
   - `after[]` 仅引用**本拍唯一**的先前 `hop.id`，须无环且满足端点衔接（前一跳 `to ===` 当前跳 `from`，允许分叉、汇聚与反向回流）；渲染器按拓扑深度自动错拍呈现；
   - **唯一来源所有者**：胶囊点击/索引解析遵循 `edge` 若自带非空 `citations` → `edge:<edgeId>`，否则 → `mech:<hop.mechanismId>`；每个所有者在 `#diagram-source-index` 中有且仅有一篇 `<article data-item-id>`，句柄与载荷作为本拍示意单独展示在浮窗中。
4. **双模式引用（`citationMode`）**：
   - `"optional"`（默认）：可省略 `citations`，或附 `{ "label": "...", "href": "..." }` 或严格 `v3` 引用；
   - `"v3-strict"`：**所有 `nodes[]` 与 `mechanisms[]` 必须具备 ≥ 1 条严格 `v3` 引用**（禁止 `ref-link`）；`edges[]` 可省略 `citations`（由绑定机制承担来源），若提供则逐条执行严格 `v3` 校验。

---

## 3. 最小完整骨架（3 列 4 步 `optional`，可直接 `cli.mjs render scenario`）

```json
{
  "diagramId": "agent-dispatch-walkthrough",
  "title": "主控派发、复用路由与异步中止推演",
  "subtitle": "点击节点、槽位或走廊消息胶囊查看底层机制说明",
  "scenarioBadge": "示意场景：研究任务派发与中止",
  "citationMode": "optional",
  "entryStepId": "s1-idle",
  "columns": [
    { "id": "caller", "title": "主控侧" },
    { "id": "router", "title": "调度注册表" },
    { "id": "worker", "title": "后台子代理" }
  ],
  "zones": [
    { "id": "z-ctrl", "label": "控制面（主控 + 调度）", "tone": "blue", "columnIds": ["caller", "router"] },
    { "id": "z-exec", "label": "隔离执行域", "tone": "green", "columnIds": ["worker"] }
  ],
  "nodes": [
    {
      "id": "parent",
      "columnId": "caller",
      "title": "主控会话",
      "code": "ParentSession",
      "tone": "blue",
      "headBadge": { "key": "sessionState" },
      "blocks": [
        {
          "id": "entry-slots",
          "kind": "slots",
          "items": [
            { "id": "slot-spawn", "kicker": "① 新建", "title": "派发子代理", "desc": "首次分配独立句柄", "tone": "green", "mechanismId": "M1" },
            { "id": "slot-abort", "kicker": "② 中止", "title": "发起异步取消", "desc": "携带句柄请求收敛", "tone": "red", "mechanismId": "M2" }
          ]
        }
      ],
      "popover": { "body": "主控会话负责发起派发与中止请求，并通过共享注册表视图感知子代理状态。" }
    },
    {
      "id": "registry",
      "columnId": "router",
      "title": "会话路由表",
      "code": "AgentRegistry",
      "tone": "purple",
      "blocks": [
        {
          "id": "reg-fields",
          "kind": "fields",
          "layout": "rows",
          "items": [
            { "key": "sessionState", "label": "子代理状态", "style": "pill" },
            { "key": "activeHandle", "label": "绑定句柄", "style": "text" }
          ]
        }
      ],
      "popover": { "body": "维护句柄到后台执行实例的映射，并同步状态变更。" }
    },
    {
      "id": "runner",
      "columnId": "worker",
      "title": "子代理执行器",
      "code": "WorkerLoop",
      "tone": "green",
      "blocks": [
        {
          "id": "ctx-track",
          "kind": "track",
          "heading": "执行轮次上下文",
          "slotCount": 2
        }
      ],
      "popover": { "body": "在隔离上下文中运行工具循环，响应取消信号并回传终态。" }
    }
  ],
  "edges": [
    { "id": "e-spawn", "from": "parent", "to": "registry", "fromSlot": "slot-spawn", "action": "请求派发", "tone": "green" },
    { "id": "e-boot", "from": "registry", "to": "runner", "action": "启动循环", "tone": "green" },
    { "id": "e-abort-req", "from": "parent", "to": "registry", "fromSlot": "slot-abort", "action": "投递中止", "tone": "red" },
    { "id": "e-abort-sig", "from": "registry", "to": "runner", "action": "下发信号", "tone": "red" },
    { "id": "e-abort-ack", "from": "runner", "to": "registry", "action": "回传已中止", "tone": "amber" }
  ],
  "mechanisms": [
    {
      "id": "M0",
      "title": "基线待命检查",
      "tone": "slate",
      "guard": "无活跃子代理句柄",
      "effect": "注册表保持 idle，等待首次派发"
    },
    {
      "id": "M1",
      "title": "创建并绑定子代理",
      "tone": "green",
      "guard": "并发配额未满且句柄未占用",
      "effect": "签发句柄并启动独立 WorkerLoop"
    },
    {
      "id": "M2",
      "title": "投递异步中止信号",
      "tone": "red",
      "stage": "request",
      "stageGroup": "abort-flow",
      "guard": "目标子代理处于 running",
      "effect": "注册表标记 cancelling 并向执行器发送 AbortSignal"
    },
    {
      "id": "M3",
      "title": "执行器安全退出回写",
      "tone": "amber",
      "stage": "acknowledge",
      "stageGroup": "abort-flow",
      "guard": "检查点捕获取消信号",
      "effect": "清理工具句柄并回传 cancelled 写回注册表"
    }
  ],
  "initialFields": {
    "sessionState": { "text": "idle", "tone": "slate" },
    "activeHandle": { "text": "—", "tone": "slate" }
  },
  "steps": [
    {
      "id": "s1-idle",
      "shortLabel": "1. 待命",
      "title": "前置基线：系统空闲",
      "tone": "slate",
      "mechanismIds": ["M0"],
      "caption": "主控尚未派发子代理，注册表处于 idle，执行器上下文为空槽。",
      "activeNodes": { "registry": "slate" },
      "hops": []
    },
    {
      "id": "s2-spawn",
      "shortLabel": "2. 新建",
      "title": "① 派发子代理并启动执行",
      "tone": "green",
      "mechanismIds": ["M1"],
      "caption": "主控调用派发入口，注册表签发句柄后拉起后台子代理进入第一轮任务。",
      "activeNodes": { "parent": "green", "registry": "green", "runner": "green" },
      "highlightSlots": ["slot-spawn"],
      "hops": [
        { "id": "h1", "edgeId": "e-spawn", "mechanismId": "M1", "capsule": "① 派发研究任务", "handle": "agent#01", "payload": "检索日志", "tone": "green" },
        { "id": "h2", "edgeId": "e-boot", "mechanismId": "M1", "capsule": "拉起子代理循环", "handle": "agent#01", "tone": "green", "after": ["h1"] }
      ],
      "fieldDeltas": [
        { "key": "sessionState", "text": "running", "tone": "green" },
        { "key": "activeHandle", "text": "agent#01", "tone": "blue" }
      ],
      "trackUpdates": [
        {
          "nodeId": "runner",
          "blockId": "ctx-track",
          "slots": [
            { "kind": "active", "tone": "green", "tag": "Turn 1", "text": "扫描日志索引" },
            { "kind": "empty", "tone": "slate", "tag": "Turn 2", "text": "待后续指令" }
          ]
        }
      ]
    },
    {
      "id": "s3-abort-req",
      "shortLabel": "3. 请求中止",
      "title": "② 发出异步中止请求（未立即退出）",
      "tone": "red",
      "mechanismIds": ["M2"],
      "caption": "主控发起中止后，系统先进入 cancelling 态并下发取消信号，不强杀执行线程。",
      "activeNodes": { "parent": "red", "registry": "red", "runner": "amber" },
      "highlightSlots": ["slot-abort"],
      "hops": [
        { "id": "h3", "edgeId": "e-abort-req", "mechanismId": "M2", "capsule": "② 请求中止 agent#01", "handle": "agent#01", "tone": "red" },
        { "id": "h4", "edgeId": "e-abort-sig", "mechanismId": "M2", "capsule": "下发 AbortSignal", "tone": "red", "after": ["h3"] }
      ],
      "fieldDeltas": [
        { "key": "sessionState", "text": "cancelling", "tone": "amber" }
      ]
    },
    {
      "id": "s4-abort-ack",
      "shortLabel": "4. 确认退出",
      "title": "后台捕获取消并反向回写终态",
      "tone": "amber",
      "mechanismIds": ["M3"],
      "caption": "子代理在检查点安全停止并反向回传确认，注册表与主控头徽同步更新为 cancelled。",
      "activeNodes": { "runner": "amber", "registry": "amber", "parent": "slate" },
      "hops": [
        { "id": "h5", "edgeId": "e-abort-ack", "mechanismId": "M3", "capsule": "确认退出 · cancelled", "handle": "agent#01", "tone": "amber" }
      ],
      "fieldDeltas": [
        { "key": "sessionState", "text": "cancelled", "tone": "red" }
      ],
      "trackUpdates": [
        {
          "nodeId": "runner",
          "blockId": "ctx-track",
          "slots": [
            { "kind": "kept", "tone": "slate", "tag": "Turn 1", "text": "扫描日志索引（已截断）" },
            { "kind": "active", "tone": "amber", "tag": "Exit", "text": "释放句柄并收口" }
          ]
        }
      ]
    }
  ]
}
```

---

## 4. 进阶片段：并行扇出 / 同列流转 / 反向汇聚与 `v3-strict` 引用

### 4.1 步内扇出、同列竖向边与反向汇聚（`hops` + `after`）

```json
{
  "hops": [
    { "id": "h-fan1", "edgeId": "e-coord-w1", "mechanismId": "M2", "capsule": "派发子任务 A", "tone": "green" },
    { "id": "h-fan2", "edgeId": "e-coord-w2", "mechanismId": "M2", "capsule": "派发子任务 B", "tone": "green" },
    { "id": "h-vert", "edgeId": "e-w1-w2", "mechanismId": "M2", "capsule": "同列共享检查点", "tone": "blue", "after": ["h-fan1"] },
    { "id": "h-join", "edgeId": "e-w2-coord", "mechanismId": "M3", "capsule": "反向汇总结果", "tone": "purple", "after": ["h-fan2", "h-vert"] }
  ]
}
```

### 4.2 `v3-strict` 源码引用格式

开启 `"citationMode": "v3-strict"` 后，每个 `nodes[]` 与 `mechanisms[]` 须提供至少 1 条严格 `v3` 引用（`edges[]` 可省略，提供时同样严格校验）：

```json
{
  "citationMode": "v3-strict",
  "mechanisms": [
    {
      "id": "M1",
      "title": "创建并绑定子代理",
      "guard": "并发配额未满",
      "effect": "签发句柄并启动独立循环",
      "citations": [
        {
          "source": { "kind": "git", "id": "core", "repoWeb": "https://github.com/org/repo", "revision": "0123456789abcdef0123456789abcdef01234567" },
          "path": "src/orchestrator/spawn.ts",
          "start": 42,
          "end": 88
        }
      ]
    }
  ]
}
```

---

## 5. 渲染与无头验收命令

```powershell
node <skill-root>/scripts/cli.mjs render scenario <spec.json> <output.html>
node <skill-root>/scripts/cli.mjs check  scenario <output.html> [--browser <exe>] [--out <receipt.json>]
```

- `render` 退出码：`0` 成功｜`1` 规格校验、阶段门禁、容量或布局几何失败｜`2` 参数、JSON 解析或读写错误。
- `check` 退出码：`0` `PASS`｜`1` `FAIL`（逐拍几何、卡片锁高/宽、对比度、单播放入口、动效/中断、浮窗/链接对账、390px、无 JS 或 `rpr-*` 失败）｜`2` `UNVERIFIED`（文件缺失、契约标记缺失/损坏或浏览器不可用）。
