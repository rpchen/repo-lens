---
name: repo-product-research
description: Research a repository-backed product, SDK, CLI, or multi-repository system and produce an evidence-based product overview with diagrams and explicit limits. Use when asked to understand or document product capabilities from source; also supports review of such reports.
---

# Repository Product Research

## 核心北极星：顺 → 深 → 真

报告质量按以下**顺位**裁决，三者独立把关、互不抵消：

1. **第一 · 顺（愿读、能一口气读完）**——阅读体验是生死线。由外而内、平实人话、主干轻快、次级入屉、图文同屏减载；查得再全，写成满屏括号免责的“防审计规格书”价值归零。
2. **第二 · 深（讲透原理、支撑工作决策）**——深度决定报告价值。结构由**源码真实机制**驱动（不照抄目录或用户猜测）；按**深度三基准**（章内纵深／同题递进／章间承接，禁跨主题比深）穿透到部件、时点、读写、守卫与设计权衡，助读者推演新场景并判断借鉴、复用或避坑。
3. **第三 · 真（有据可查、绝不误导）**——真实是可信底座。每条原理、主链箭头和边界须落到固定版本真实执行代码，未证实/未运行如实标清，跨载体口径一致。“真”托住“顺”和“深”，绝不以穷举边缘分支倒逼破坏“顺”。

全篇靠**三层阅读架构**平衡深度与顺读：① **默认正文**讲骨架、核心原理、设计权衡与硬边界；② **就近 `<details>` 抽屉**收容次级异常、兼容回退、错误码与长枚举（正文提示存在例外）；③ **源码审计层**阅读态收为安静上标，审计态一键展开。

## 工作底线

- **伙伴技能依赖**：HTML 交互图渲染与浏览器机械验收依赖同仓伙伴技能 `live-diagram`，推荐同步安装 `npx skills add rpchen/repo-lens`（跨层安装时通过 `--live-diagram <path>` 或环境变量 `LIVE_DIAGRAM_ROOT` 指定路径）。
- **尊重边界**：守宿主与项目写/执行边界；只读审查不改源码、不安装、不建索引、不运行上游产品；不凭空造台账。
- **单一作者贯通**：研究、设计与撰写由同一作者上下文连续完成，不靠零散摘要转交拼装。
- **按范围缩放**：四类任务（完整多章、紧凑 CLI/SDK、局修、历史复核）口径唯一定义见 [design.md](references/design.md)；非 HTML 跳过 `html.md`。

## 四阶段流程与按需加载路由

按阶段只加载当前必需文件，不一次性塞满上下文：

| 阶段 | 核心目标 | 必读参考 | 条件加载 |
|---|---|---|---|
| **1. 研究取证** | 从真实入口追到前置装配、执行处与消费者；用源码信号判别主推常态与历史兼容；用户举例入假设区待核 | [source.md](references/source.md) | 涉及 Agent/执行环境/工具扩展/审批/子任务加读 [agent.md](references/agent.md) |
| **2. 设计架构** | 从共用抽象与采用决策视角推导骨架与深读章卡（原理＋权衡）；按读者问题定正交视图与高风险口径 | [design.md](references/design.md) | 送独立设计审（完整多章默认双审串行：先源码后读者）与 G1 审批配合 [review.md](references/review.md) |
| **3. 撰写与交付** | 写顺深读机制并精修减负；制动态流程图/交互类图/状态机图/时序图/场景推演图；基于阅读壳装配离线 HTML 并跑机检与桌面嵌入舞台全 Tab 浏览器回执 | [writing.md](references/writing.md) | 制图读 [figures.md](references/figures.md)；HTML/脚本/历史兼容读 [html.md](references/html.md)（壳见 [report-shell.html](assets/report-shell.html)） |
| **4. 验收与交付** | 按「顺 → 深 → 真」三关独立裁决（完整多章默认双审串行分离：先读者盲读后源码对账）；遇结构缺陷早退；如实分列状态 | [review.md](references/review.md) | 双审串行：先由读者方只读 `review.md` 与干净成品盲读过关，再由源码方对同一冻结版本核查源码与设计书；单审则先首读冻结再开源码 |

> 通用协作兜底条款（只读边界与零残留核对、“一轮”口径与分方向 3 轮收敛熔断、第 1–4 级分歧处置与验证诚信）已内联于 [review.md](references/review.md)，独立安装即可自包含生效；如环境同时安装了同仓可选伴随规范 `rules/agent-workflow.md`，两者保持一致。
