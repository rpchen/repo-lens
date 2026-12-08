# 双语交互实体类图规格与布局契约（`class`）

用途：编写 `live-diagram` 的 `class` 类型 JSON 规格，经 `cli.mjs render class` 渲染为单文件离线交互 HTML，并经 `cli.mjs check class` 完成双视口布局与 WCAG 1.4.13 交互验收。

---

## 1. 设计边界与实体克制原则

- **实体聚焦与克制**：每张图聚焦 **3–6 个核心领域对象**（`columns` 取 `2` 或 `3`，允许 `1–6`；`row` 为非负整数，`col` 支持整数或 `.5` 半格偏移居中）。每张类卡放 **2–4 个关键属性**、**1–3 个关键动作/方法**，避免把整张数据库表抄成巨型卡片。
- **双语并存（原名不丢、中文易懂）**：
  - `label` / `name` / `type` / `signature` 保留真实代码英文标识符；
  - `zhName` / `zhLabel` 用简短中文标明业务含义；
  - 关键枚举字段填写 `enumValues: [{ value, zh }]`，悬停/点击即弹出完整中文对照表。
- **合法枚举**：
  - `types[].kind`：`class` / `record` / `interface` / `enum` / `abstract`
  - `types[].tone`（可选）：`blue` / `amber` / `purple` / `green` / `red`
  - `relationships[].kind`：`dependency`（依赖）/ `association`（关联）/ `composition`（组合）/ `aggregation`（聚合）/ `realization`（实现）/ `inheritance`（继承）
  - `relationships[].fromSide` / `toSide`（可选）：`top` / `right` / `bottom` / `left`
  - 水平关系胶囊标签控制在 **2–5 个汉字**，防止挤占列间距触发 `pill-overlaps-card`。
- **双模式引用（`optional` vs `v3-strict`）**：
  - `citationMode: "optional"`（默认）：实体与成员均可省略 `citations`（无引用时浮窗自动隐藏来源区、仍完整显示中文释义与枚举表），也可传 `{ "label": "设计文档", "href": "https://...或相对路径" }` 普通链接，或混放严格 `v3` 引用。
  - `citationMode: "v3-strict"`：强制每个实体（或其下属成员）至少具备 1 条严格 `v3` 引用。支持预生成 `<a ... class="cite">` 字符串或结构化对象：
    - **Git 源**：仅 `{ source, path, start, end }` 四字段必填（可省略 `reportDir`/`base`）；
    - **归档源**：`{ source, path, start, end }` 必填，`reportDir` 默认取最终输出 HTML 目录 `dirname(resolve(outPath))`（编程 API 无 `outPath` 回退 `'.'`），`base` 默认 `process.cwd()`；CLI 下若显式传入 `reportDir` 与最终输出目录不一致将直接报错拒绝。
  - 类卡只展示自身引用，不自动堆叠下属成员引用（仅当类卡自身省略 `citations` 时才回退汇总成员引用）。

---

## 2. 最小规格骨架（可直接 `cli.mjs render class`）

### 2.1 默认 `optional` 模式（含枚举值表、普通参考链接与无引用成员）

```json
{
  "diagramId": "approval-entities",
  "title": "审批策略与运行记录（双语交互类图）",
  "subtitle": "悬停或点击类卡、字段、枚举值或方法查看中文释义",
  "citationMode": "optional",
  "columns": 2,
  "types": [{
    "id": "policy", "label": "ApprovalPolicy", "zhName": "审批策略",
    "kind": "record", "tone": "purple", "row": 0, "col": 0,
    "summary": "运行创建时冻结，决定哪些工具调用必须停等",
    "explanation": "在任务启动前固化快照，运行中途改全局配置不影响当前实例。",
    "citations": [{ "label": "策略设计文档", "href": "https://example.com/docs/policy" }],
    "attributes": [{
      "name": "approvalMode", "type": "ApprovalMode", "zhLabel": "审批模式",
      "explanation": "决定遇到敏感工具时的默认处理动作。",
      "enumValues": [
        { "value": "manual", "zh": "人工确认（默认）" },
        { "value": "auto-allow", "zh": "自动放行" },
        { "value": "deny", "zh": "直接拒绝" }
      ]
    }],
    "methods": [{
      "name": "shouldIntervene", "signature": "(tool, args)", "zhLabel": "判定是否停等",
      "explanation": "按工具名与参数规则判断是否触发人工审批。"
    }]
  }, {
    "id": "operation", "label": "AgentOperation", "zhName": "运行记录",
    "kind": "class", "tone": "blue", "row": 0, "col": 1,
    "summary": "驱动单次执行、停等唤醒与结果收尾的主实体",
    "explanation": "创建时绑定一份不可变的 ApprovalPolicy 快照。",
    "attributes": [{
      "name": "operationId", "type": "string", "zhLabel": "运行唯一编号",
      "explanation": "贯穿派工、审批回调与日志审计的关联主键。"
    }]
  }],
  "relationships": [{
    "id": "r1", "from": "policy", "to": "operation",
    "kind": "dependency", "label": "冻结策略", "explanation": "运行创建时一次性快照绑定。"
  }]
}
```

### 2.2 `v3-strict` 模式 Git 四字段结构化引用示例

```json
{
  "citationMode": "v3-strict",
  "types": [{
    "id": "policy", "label": "ApprovalPolicy", "zhName": "审批策略",
    "kind": "record", "tone": "purple", "row": 0, "col": 0,
    "citations": [{
      "source": {
        "id": "demo",
        "kind": "git",
        "revision": "0123456789abcdef0123456789abcdef01234567",
        "repoWeb": "https://example.com/org/demo"
      },
      "path": "src/policy.ts",
      "start": 1,
      "end": 18
    }]
  }]
}
```

---

## 3. 双视口布局与 WCAG 1.4.13 交互验收

`cli.mjs check class <diagram.html>` 在 **960px（报告内嵌宽度）** 与 **1360px（独立全屏宽度）** 双视口验证，并附加 **960px 嵌入态 `iframe` 自适配与零滚动条验收**（对齐 `260–2400px` 宿主限高）：
- 零横向溢出（`.stage-wrap`）、零卡片互盖、零关系胶囊压卡或互盖、零未捕获 JS 异常；
- 嵌入态 `iframe` 实测满宽自然高 `≤ 2400px` 时零竖向/横向溢出、零 15px 原生滚动条槽、展开并收起 `#diagram-source-index` 后真实回缩（超 `2400px` 截顶时验可滚到底或完整可见且零横向溢出；旧 v1.0.1 HTML 命中新门禁时从原 `<spec.json>` 重渲染即可）；
- 键盘聚焦后鼠标移出不提前关闭、慢速移入浮窗不关闭、`Enter` 固定并切入焦点、`Escape` 关闭并归还焦点、浮窗不越视口边界；
- 自动区分无引用、普通链接（核对 `label` 与 `href`）、严格 `a.cite`（核对阅读态紧凑显示与 `.pop-source-loc` 隐藏）及混放两类链接，并在混合有链/无链成员时分别核验对应触发器。
