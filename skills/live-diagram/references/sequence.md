# `sequence` 严格时序图编写指南

面向 **时序严格顺序、调用激活期、参与者生灭与条件/并发组合片段** 的零外部依赖单文件交互式 SVG/HTML 时序图。渲染产物含三阶段自稳自动布局、泳道激活条遮罩、三挂点 WCAG 1.4.13 悬浮浮窗、双模式源码索引（`optional` / `v3-strict`）与 `rpr-*` 嵌入协议，且由无头 Chromium 与共享几何引擎联合硬检。

## 1. 适用与分流

- **何时用 `sequence`**：需要严格表达自上而下的时间偏序、同步/异步/自调用/返回语义、激活条生命周期、`create`/`destroy` 参与者生灭，或 `alt`/`opt`/`loop`/`par`/`break`/`critical` 组合片段（含嵌套与虚线操作数分隔）。
- **何时不用 `sequence`**：
  - 跨节点/分层拓扑架构图 → `flow`
  - 实体类/结构体/枚举对照表 → `class`
  - 单实体状态变迁与四向自环 → `lifecycle`
  - 静态 SVG/PNG/WebM 导出或 ERD/瀑布图：超出 `live-diagram` 支持范围，不强行套用本技能

## 2. 顶层规格与双视图模式

```json
{
  "diagramId": "tool-approval-seq",
  "title": "多方工具审批与恢复严格时序",
  "subtitle": "泳道生命线 + 激活条 + 编号消息 + alt 组合片段",
  "defaultTheme": "light",
  "citationMode": "optional",
  "layoutMode": "tabs",
  "views": [
    {
      "id": "overview",
      "tabLabel": "主链路（含审批片段）",
      "title": "完整审批与执行时序",
      "participants": [],
      "messages": [],
      "activations": [],
      "fragments": []
    }
  ]
}
```

- `layoutMode`: `"tabs"`（默认，多视角顶部标签页切换）或 `"responsive"`（每个 view 声明单调递增 `minWidth`，首个为 `0`，配合 CSS `@media` 无 JS 降级）。
- `citationMode`: `"optional"`（默认，支持任意位置按需附带 `citations`）或 `"v3-strict"`（所有参与者、有元信息的交互片段，以及所有非 `unverified` 且具交互元信息的消息均须提供至少一条有效 `v3` 源码引用；`unverified` 消息可省略引用，若填写仍须为有效 `v3` 引用）。

## 3. 参与者与生命周期（`participants[]`）

| 字段 | 必填 | 说明 |
|---|---|---|
| `id` | 是 | 唯一标识，供消息 `from`/`to` 与激活条引用 |
| `title` | 是 | 顶卡主标题（自动估算最小安全列距，禁止裁切） |
| `code` | 否 | 副标题 / 类名 / 标识符 |
| `role` | 否 | 职责角色说明（参与 `code · role` 副行与浮窗徽章） |
| `kind` | 否 | `actor \| service \| store \| queue \| external`（默认 `"service"`，映射顶杠色带与圆角徽章） |
| `tone` | 否 | `blue \| amber \| purple \| green \| red`（默认 `"blue"`；`>= 4` 参与者须至少 2 种色调，除非 `compactMonochrome: true`） |
| `showBottomMirror` | 否 | 默认 `true`；销毁参与者不渲染底镜像 |
| `summary` | 否 | 悬浮卡片主体说明 |
| `popover` | 否 | `{ title?, body, pills? }` 覆盖默认卡片文案 |
| `citations` | 条件 | `v3-strict` 必填；可选模式按需填写 |

- **创建（`kind: "create"`）**：该参与者顶卡下移至创建消息纵坐标居中位置，创建消息从入射侧直接命中**头框侧边**，生命线自头框底边（`headerBottom`）起向下延伸；此前不得出现任何该参与者的消息或激活条。
- **销毁（`kind: "destroy"`）**：该消息为最后接触点，生命线终止于红色销毁叉（`destroy-mark`），且**不渲染底部镜像头卡**；销毁步骤之后禁止再出现任何涉及该参与者的消息、激活或相关联片段。
- **未证实消息隔离**：`certainty: "unverified"` 的消息**不得**执行 `create`/`destroy`，也不得触发隐式 `activate`/`deactivate`。

## 4. 消息类型、动效契约与标签（`messages[]`）

| `kind` | 线型 | 箭头 | 动效（已证实） | 典型语义 |
|---|---|---|---|---|
| `sync` | 实线 | 实心箭头 | 错峰流光粒子 | 同步阻塞请求 / RPC 调用 |
| `self` | 实线右侧 U 形回环 | 实心箭头 | 错峰流光粒子 | 参与者内部自调用（外凸 ≥ `28u`、跨度 ≥ `28u`） |
| `create` | 实线 | 实心箭头 | 错峰流光粒子 | 动态创建目标参与者（指向目标头框侧边） |
| `destroy` | 实线 | 实心箭头 | 错峰流光粒子 | 销毁目标参与者（生命线收束于 `X`） |
| `async` | 虚线 | 开放箭头 | 流动虚线（`seqFlow`）+ 粒子 | 异步消息 / 事件投递 / 挂起等待 |
| `reply` | 虚线 | 开放箭头 | 流动虚线（`seqFlow`）+ 粒子 | 响应返回 / 回调 |

- **`certainty`**：`"verified"`（默认）或 `"unverified"`。`unverified` 强制渲染为**静态点线**，无箭头、无粒子、无虚线位移动画，且显示标签自动加前缀 `未证实 · <label>`。
- **消息字段**：`{ id, from, to, kind, label, seqLabel?, certainty?, tone?, activate?, deactivate?, summary?, popover?, citations? }`。`seqLabel` 默认自 `"1"` 起递增；标签采用「圆形序号徽章 + 无边框透明碰撞衬垫文字」，静默时无边框干扰、悬停/聚焦显露外框；跨多列消息由三阶段布局器自动挑选无生命线与激活条穿插的列间空隙居中落位。

## 5. 激活条规则（按参与者互斥二选一）

同一参与者在一个视图中**只能二选一**，混用会在渲染阶段直接报错拒绝：

1. **消息快捷方式**（`activate` / `deactivate`）：
   - 取值支持 `boolean`、`"from"`、`"to"` 或参与者 ID 数组 `string[]`。在消息上声明 `activate`: `true` 默认激活**接收端 `to`**（`from === to` 时激活 `[from]`）；`deactivate`: `true` 默认关闭**发送端 `from`**。`certainty: "unverified"` 消息严禁声明 `activate`/`deactivate`。
   - 单步执行严格分三阶段：`Phase A` 处理 `activate` 入栈 → `Phase B` 计算消息起止端点（`create` 目标端优先连头框侧边，`destroy` 同一步内先结束再画销毁叉）→ `Phase C` 处理 `deactivate` 退栈。
   - 视图/销毁结束仍未关闭的栈帧自动收束于该参与者可见末尾下方。
2. **显式区间数组（`activations[]`）**：
   - 每条声明 `{ id, participant, startMsg, endMsg, level?, tone? }`，需与消息时序严格对齐且区间要么真包含嵌套、要么互斥，禁止部分交叉。
   - `level > 0` 的嵌套激活条自动向右偏移 `+6u` 并使用深一阶底色（`--*-tint-deep`）。

## 6. 组合片段（`fragments[]`）

- 支持 `kind`: `alt` | `opt` | `loop` | `par` | `break` | `critical`（仅 `alt`/`par` 允许多个 `operands`，其余恰好 `1` 个）。
- `operands`: `[{ guard?, messageIds }]`，其中 `messageIds` 必须覆盖**连续递增的消息步骤**，多操作数间也必须紧邻无断档。
- 嵌套片段的成员集合必须是外层**某个单一操作数**成员的**严格真子集**，不允许跨越操作数分隔线或部分相交。
- 所有外框（≥ `8u` 内边距）、五边形操作符角标、分隔虚线与 `[guard]` 胶囊纵横向空间均由自动布局统一分配与避让；带有 `summary` / `popover` / `citations` 的片段其左上角五边形即自动成为可点击/可聚焦的第三类浮窗挂点（`frag:<id>`）。

## 7. CLI 与校验命令

```bash
# 渲染 HTML（在 spec.json 顶层设 "citationMode": "v3-strict" 开启严格引用模式）
node skills/live-diagram/scripts/cli.mjs render sequence <spec.json> <output.html>

# 无头 Chromium + 共享几何 + 动效 + WCAG 浮窗 + 390px + rpr-* 联合校验
node skills/live-diagram/scripts/cli.mjs check sequence <output.html> [--browser <path>] [--out <receipt.json>]
```

校验输出退出码：`0` = `PASS`，`1` = `FAIL`（真布局/契约违例），`2` = `UNVERIFIED`（输入/契约缺失或本地缺少 Chromium/Edge）。`render`（`layoutMetrics[]`）与 `check`（`panels[].layoutMetrics`）均逐视图输出 `width` 与 `minReadableWidth`，并在桌面嵌入超参考净宽时附非阻断 `INFO`（`desktop-embedded-width`，不影响退出码；`>= 640px` 嵌入 `12px` 水平内边距、`998px` 桌面参考净宽与 `responsive` 仅判 `1022px` 生效变体的公共规则见 [SKILL.md](../SKILL.md)）。
