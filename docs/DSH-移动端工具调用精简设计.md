# DSH 移动端「工具调用只展示关键信息」设计

> 状态：**设计稿（未实现）**　日期：2026-11-30
> 关联文档：[DSH-手机端插件检索结果.md](./DSH-手机端插件检索结果.md)、[DSH-远程控制架构选型.md](./DSH-远程控制架构选型.md)
> 一句话结论：手机端转录区的噪音有**三个来源**（后端产出的步骤文本、DSH 的展示档位、移动适配层的排版），对应**三个落点**；本期主线是补齐 `dsh-web-mobile` 里尚未被覆盖的「转录区移动适配」。

---

## 目录

- [1. 背景与目标](#1-背景与目标)
- [2. 现状核实（证据链）](#2-现状核实证据链)
- [3. 关键信息契约](#3-关键信息契约)
- [4. 方案 B：dsh-web-mobile 转录区适配（本期主线）](#4-方案-bdsh-web-mobile-转录区适配本期主线)
- [5. 方案 A：档位兜底与上游需求](#5-方案-a档位兜底与上游需求)
- [6. 方案 C：桥层合并（治本，后续阶段）](#6-方案-c桥层合并治本后续阶段)
- [7. 工程落地与验收](#7-工程落地与验收)
- [8. 风险与已知限制](#8-风险与已知限制)
- [9. 待拍板项](#9-待拍板项)
- [附录 A：证据复现命令](#附录-a证据复现命令)
- [附录 B：宿主 DOM 标记速查](#附录-b宿主-dom-标记速查)

---

<a id="1-背景与目标"></a>
## 1. 背景与目标

### 1.1 现象

在手机上查看 DSH 会话时，过程区（思考 + 工具调用）呈现为一条条平铺的长行：思考流水每步一行、工具标题是后端生成的自然语言长句、窄屏下标题反复折行。观感与 Gemini 这类产品的「思考步骤树」接近，信息密度高但扫读成本大。

目标诉求：**手机端只展示关键信息**（做了什么、对谁做的、成功还是失败），细节留在可展开的层次里。

### 1.2 目标（Do）

- 手机端过程区默认呈现收敛到「一行摘要 + 少量关键调用」，而不是逐条流水。
- 失败与停止的调用**永远可见**，不被摘要或合并吞掉。
- 展开后信息完整，不丢参数、输出、diff。
- 桌面端**零影响**。
- 改动落在可回滚的层，不绑架宿主升级节奏。

### 1.3 非目标（Don't）

- 不改宿主 DSH 的进程区渲染语义（分组、折叠、档位都归宿主）。
- 不删除任何会话数据或事件；只是「不显示」，随时可展开。
- 不在本期实现原生 App 端（Flutter / iOS / Android）的自研 UI。

---

<a id="2-现状核实证据链"></a>
## 2. 现状核实（证据链）

这一节的每条都可用附录 A 的命令复现。

### 2.1 手机访问的是桌面 Host，不是 web profile

| 事实 | 证据 |
|---|---|
| Tailnet 把 `:3080` 代理到 `127.0.0.1:3466` | `tailscale serve status` |
| `:3466` 与 `:63609` 由 DeepSeek.app 监听 | `lsof -nP -iTCP -sTCP:LISTEN` |
| web profile 的测试口 `:3081` **没在跑** | 同上（无 `:3081` 监听） |
| web profile 的 `remote-web-ui` 插件是关的 | `~/.dsh/profiles/web/cordis.patch.yml`：`- id: remote-web-ui … disabled: true` |

web profile 的 patch 注释也写明：「The shared phone/browser entry now lives on the desktop profile (Tailscale :3080 → 127.0.0.1:3466)」。

> **含义**：手机与桌面**共用同一份 Host 设置**，没有「手机专属配置」这一层。

### 2.2 生效档位是「标准」，但手机没有独立档位

- 桌面 profile 显式钉住（`~/.dsh/profiles/desktop/cordis.patch.yml`）：

  ```yaml
  - id: ui-chat
    name: "@deepseek-ai/dsh-client-ui-chat"
    config:
      transcriptView: standard
      foldedReplies: final
      performanceUsage: detailed
  ```

- DSH 的设置表单写入的就是这份 patch（`@deepseek-ai/dsh-settings` README：「更改通过当前 profile 的 Cordis patch 持久化」）。
- 客户端解析链：`TranscriptViewPolicy` 先读 Host 设置 `ui-chat.transcriptView`；**未配置才回落**，回落值按端区分：
  - Desktop：`standard`
  - **非 Desktop Web（含手机浏览器）：`detailed`** ← `chat-settings.ts` 的 `DEFAULT_TRANSCRIPT_VIEW_MODE` 注释即 “Default work details for non-Desktop Web clients”；`apply.ts` 用 `'dshDesktop' in globalThis` 分流。

四档语义（宿主 `conversation-nodes/README.zh.md` 的模式表）：

| | 过程组头 | 组正文 | 已结算推理预览 |
|---|---|---|---|
| 简洁 `compact` | 类别摘要 | 初始收起 | 隐藏 |
| 标准 `standard` | 摘要 + 实时任务详情 | 初始收起 | 首行 |
| 详细 `detailed` | 运行中隐藏组头 | **运行中平铺每一条过程行** | 首行 |
| 完全展开 `verbose` | 隐藏 | 全部平铺 | 首行 |

> **隐患（本设计要收口的一条）**：手机不跑在独立档位上，全靠 profile 那一行撑着。一旦这行被清掉、或改从 web profile 起服务，手机会**静默掉进 `detailed`**——恰好是「运行中平铺每一步」那一档。

### 2.3 「移动模式」= `dsh-web-mobile` 3.3.6

装在**桌面 profile**（`~/.dsh/profiles/desktop/node_modules/dsh-web-mobile`，package.json 里 `dsh-web-mobile: 3.3.6`）。

它的形态：

- **纯呈现层**：CSS 规则 + 少量 DOM effect，不改变宿主状态机；断点 `(max-width: 1023px) and (pointer: coarse)`。
- **工程约定**：每条补丁规则带 `@patch` 元数据（`id` / `for` / `why` / `until` / `test`）；源级守卫在 `tests/css-rules.test.ts`；宿主升级绊线在 `scripts/probes/`（22 个锚点）。
- **选择器约定**：优先稳定的 `data-*` 标记与结构选择器；躲不开的哈希类一律**子串匹配** `[class*="_frag"]`，**绝不用属性后缀** `[class$=…]`（class 常带额外 token 或尾空格，后缀匹配会静默漏匹配）。

**关键发现：它对转录区是零覆盖。** 在它的 `src/client/styles/*.ts` 里检索 `data-tool` / `data-variant` / `data-state` / `data-step-process` —— **0 命中**。也就是说「工具调用在手机上长什么样」这件事，此前**没有任何人做过**，这是一块完整的空白地。

### 2.4 截图不是 DSH 的渲染

| 证据 | 结论 |
|---|---|
| `正在深入思考` 在整个 `app.asar`（210MB，含全部客户端 locale）**0 命中**；宿主思考行标题是 `思考` / `Think`（`dsh-client-ui-chat` locale） | 不是宿主文案 |
| 宿主过程组头结构是 `[活动图标][折叠箭头][文案]`（`ChatGroupSeat.tsx`），**没有左侧圆点、箭头在图标旁**；截图是 `[•][文案][⌄]` | 结构不同 |
| 宿主工具图标是单色线性图标（globe / browse / sparkle…），**不会画彩色 favicon** | 截图的 Google favicon 来自别处 |
| 宿主工具标题走本地化 `tool.title.*` | 截图的中文自然语言标题（「查阅 Gemini 任务模式官方帮助文档中的权限设置说明」）是**后端生成的** |

> **含义**：截图那棵树是 **ACP 后端（antigravity / gemini 风格）自己的产出格式**，DSH 只是转述后端给的标题。所以「噪音」里有一部分**不在 DSH 的渲染层**，得在桥层治（方案 C）。

### 2.5 结论：三个来源 × 三个落点

| 噪音 | 产生层 | 落点 | 本期 |
|---|---|---|---|
| 每步思考各占一行 + 超长中文步骤标题 | ACP 后端产出 | 方案 C：1agents-acp 桥层合并/截断 | 后续阶段 |
| 运行中把每一步平铺出来 | DSH 展示档位 | 方案 A：profile 兜底 + 上游默认 | 本期做兜底 + 提需求 |
| 窄屏折行、行距、层级不清 | `dsh-web-mobile` CSS | 方案 B：补转录区适配 | **本期主线** |

---

<a id="3-关键信息契约"></a>
## 3. 关键信息契约

在动手前先把「关键信息」定义死，避免实现时各写各的。分四层，越往下越贵：

| 层 | 内容 | 手机端默认 | 示例 |
|---|---|---|---|
| **L0 轮次摘要** | 时长、工具调用计数、失败数、最终回答状态 | 常显一行 | `⏱ 12s · 🔍 3 次 · 📄 2 个文件 · ⚠️ 1 次失败` |
| **L1 组摘要** | 宿主已有的类别摘要（+ 计数补充） | 常显（组头） | `正在搜索网页、正在分析请求` |
| **L2 单次调用** | 图标 + 工具名 + **关键目标** + 状态 | 折叠态一行 | `🔍 检索 "bypass 权限" · 3 条结果` |
| **L3 详情** | 参数 JSON、输出、diff、终端回显 | 点开才出 | 保持宿主现有行为，不动 |

**「关键目标」取值规则**（新增，按工具名取第一个命中的）：

| 工具 | 关键目标 |
|---|---|
| `web_search` | query |
| `web_fetch` | URL（域名 + 路径，截断） |
| 文件类（read/write/edit） | 路径（工作区相对） |
| `bash` / 终端类 | 命令前 60 字符 |
| 未知工具 / ACP 外来工具 | 后端标题；**超过 40 字则截断**，并在尾部补 `…` |

**不变量**：

1. 失败（`data-state="error"`）与停止（`data-state="stopped"`）的行**永不隐藏、永不并入计数行**；若同源调用需要合并，失败项置顶单独成行。
2. L2 行折叠态必须是**一行**：标题 + 关键目标 + 状态，不允许因长标题折行把一行撑成三行。
3. L3 的展开内容与宿主当前行为完全一致（参数、输出、diff、卡片都不动）。
4. 桌面端（`MOBILE_QUERY` 之外）行为逐字节不变。

---

<a id="4-方案-bdsh-web-mobile-转录区适配本期主线"></a>
## 4. 方案 B：dsh-web-mobile 转录区适配（本期主线）

### 4.1 一个硬约束：CSS 只能改排版，不能改「显示哪些行」

「只展示关键信息」本质是**裁剪可见行**。CSS 做不到（`:has()` 只能改样式，不能移除节点；`display:none` 会连同宿主状态机打架）。因此本期实现分两条腿：

- **CSS 腿**：排版收敛——单行化、省略、间距、层级线。纯 `styles/` 改动，走 `@patch` 元数据 + `css-rules` 源级守卫。
- **Effect 腿**：可见行裁剪与合并——走插件既有的 `reconciler` 框架（`core/reconciler-core.ts` + `effects/reconciler-adapter.ts`），按 rAF 合批、按 scope 脏键路由、DOM-free 内核可单测。

### 4.2 宿主 DOM 契约（要依赖的标记）

只依赖宿主**稳定的 `data-*` 标记**，不依赖哈希类：

| 元素 | 标记 | 出处 |
|---|---|---|
| 过程组根 | `[data-step-process]`、`[data-chat-group-key]` | `ChatGroupSeat.tsx` |
| 组头 | `[data-step-process-icon]`（活动图标）、`[data-step-process-chevron]`（折叠箭头） | `ChatGroupSeat.tsx` |
| 组正文 / 内容 | `[data-step-process-body]` / `[data-step-process-content]`（内含 `[data-chat-flow]`） | `ChatGroupSeat.tsx` |
| 组展开态 | `[data-group-expanded-mode]`（出现即「平铺模式」） | `ChatGroupSeat.tsx` |
| 工具调用行 | `[data-tool="<toolName>"]`、`[data-variant]`、`[data-state="preparing｜running｜ok｜error｜stopped"]` | `ToolRow.tsx` |
| 调用锚点 | `[data-chat-anchor-key="call:<id>"]`、`[data-chat-call-id]` | `ToolCallTree.tsx` |
| 思考行 | `[data-variant="think"]`、`[data-state="running｜ok"]`、`[data-expanded]` | `ReasoningRow.tsx` |
| 行内折叠体 | `[aria-expanded]` | `DisclosureRow` |
| 运行状态条 | `[data-chat-running]` | `RunningStatus.tsx` |
| 轮次尾部 | `[data-turn-tail]`、`[data-chat-flow-kind="turn-tail"]` | `TurnTailNodeView.tsx` / `ChatNodeSeat.tsx` |
| 移动端帧标记 | `[data-mobile-nav="frame"]` | 插件自有 |

> 需要哈希类时（例如思考正文容器），按插件约定用子串匹配 `[class*="_thinkBody"]`，并在 `@patch` 的 `for` 字段钉住宿主包与版本、在 `until` 字段写明宿主何时会改。

### 4.3 CSS 腿规则清单

全部限定在插件既有的移动断点内，并加 `[data-mobile-nav="frame"]` 前缀（与既有规则一致）。

| 编号 | 规则 | 选择器要点 | 目的 |
|---|---|---|---|
| **R1** | 工具行标题单行化 | `[data-tool] [class*="_title"]` → `white-space: nowrap; overflow: hidden; text-overflow: ellipsis` | 消灭长标题折行 |
| **R2** | 摘要与标题同层时不重复占行 | `[data-tool] [class*="_summary"]` → 窄屏限一行 + 省略 | 一行契约 |
| **R3** | 失败/停止行保留语义色且不被弱化 | `[data-tool][data-state="error"], [data-tool][data-state="stopped"]` → 不透明度 1、不裁剪 | 可追溯 |
| **R4** | 思考行折叠态单行化 | `[data-variant="think"] [class*="_summaryText"]` → 单行省略 | 同 R1 |
| **R5** | 过程组正文限高与渐隐沿用宿主 | 不新增 | 避免与宿主 `min(400px,50vh)` 打架 |
| **R6** | 层级引导线（截图里的竖线）用宿主已有的组缩进表达 | 不新增 | 减少装饰、减少视觉噪声 |

R1–R4 是**纯排版**，风险低；R5–R6 是「不做」条目，明确写下来是为了避免实现期反复。

### 4.4 Effect 腿规则清单

新增 `src/client/effects/transcript-compact.ts`，走 `installMobileEffect` + `reconciler` 任务，scope 覆盖 `childList` / `attributes` / `characterData`（宿主流式更新会持续改 DOM）。

| 编号 | 行为 | 判定 | 关键实现约束 |
|---|---|---|---|
| **E1** | **组正文裁剪**：一个组正文内可见步骤超过阈值 `N` 时，隐藏尾部步骤，并在末尾插入一行「还有 N 步 · 展开」 | 可见步骤 = 直接子级里的 `[data-tool]` 与 `[data-variant="think"]` | 只在**组已展开**时生效（`[data-step-process-body]` 可见且该组非收起态）；宿主未展开时不动，避免与宿主折叠状态机抢 |
| **E2** | **同源调用合并**：相邻且 `data-tool` 相同的行合并为一行「工具名 ×N」，**失败行剔除后再合并** | 相邻 + 同 `data-tool` + 同 `data-state` | 合并行必须保留可展开入口，展开后仍能看到原始调用序列 |
| **E3** | **失败置顶**：同组内 `[data-state="error"|"stopped"]` 的行永远排在最前，不被 E1/E2 隐藏 | — | 与 3.3 的不变量 1 呼应 |
| **E4** | **计数徽标行**：E1/E2 产生的提示行用宿主既有样式语言（次级文字色 + 左侧图标），不引入新视觉 | — | 徽标行的点击**必须转交宿主控件**：派发点击到组头的 `[data-step-process-chevron]` 所在按钮，让 React 走自己的状态机；**不得**直接改宿主的 `aria-expanded` |
| **E5** | **幂等与自愈**：宿主重渲染会冲掉 DOM 裁剪，reconciler 按脏键重算；同一 DOM 上重复应用不叠加计数 | — | 裁剪标记用插件自有 `data-*`（如 `data-mobile-compact="hidden"`），不污染宿主属性 |

> **E4 是本设计最关键的一条约束**：宿主是 React 渲染，直接改 DOM 状态会在下一次渲染时被冲掉，且会让宿主的状态机与真实 DOM 脱节。所有「展开」动作都通过宿主自己的按钮触发。

### 4.5 阈值与开关

| 参数 | 默认 | 说明 |
|---|---|---|
| `N`（组正文保留的可见步骤数） | 3 | 低于阈值不裁剪、不插徽标 |
| 合并最小次数 | 2 | 只出现 1 次不合并 |
| 标题截断长度 | 40 字符 | 与 3.2 的关键目标一致 |
| 总开关 | 默认开 | 挂一张**宿主设置卡**（插件可通过宿主的 settings-card 机制贡献；`dsh-web-mobile` 当前未贡献任何设置卡，需新增），可一键关 |

---

<a id="5-方案-a档位兜底与上游需求"></a>
## 5. 方案 A：档位兜底与上游需求

### 5.1 本地兜底（1 行，立即做）

在桌面 profile 的 `ui-chat` 条目上把 `transcriptView: standard` 保持住，并**加注释说明它是给手机兜底的**：

```yaml
- id: ui-chat
  name: "@deepseek-ai/dsh-client-ui-chat"
  config:
    # 手机经 Tailnet :3080 → 127.0.0.1:3466 走的就是这个 Host，
    # 没有独立的手机档位；未显式钉住时非桌面 Web 会回落到 detailed（运行中平铺每一步）。
    transcriptView: standard
    foldedReplies: final
```

同时建议在 `dsh-web-mobile` 新增一张宿主设置卡，给「移动端精简过程区」开关与「工作步骤展示」快捷入口（当前该插件不贡献任何设置卡，需按宿主的 settings-card 机制新增），让用户不必回桌面去改。

### 5.2 上游需求（提给 DSH 宿主）

1. **移动端独立默认**：`DEFAULT_TRANSCRIPT_VIEW_MODE` 的非桌面 Web 分支从 `detailed` 改为 `compact`；或新增 `ui-chat.transcriptView.mobile` 字段，与桌面档位解耦。
2. **组头补计数与失败数**：宿主现在的组头只给 Top-3 类别摘要、**不带次数**；次数与失败数恰恰是「关键信息」里最该在 L0/L1 出现的两项。
3. **窄屏单行规则进宿主**：工具行标题在窄屏不折行、摘要限一行——这条属于宿主排版，不该由第三方插件用 `!important` 兜。
4. **ACP 步骤的标题长度上限**：宿主在渲染外来工具标题时可截断（例如 40 字 + 省略号），避免一条标题占满三行。

---

<a id="6-方案-c桥层合并治本后续阶段"></a>
## 6. 方案 C：桥层合并（治本，后续阶段）

噪音的源头在 ACP 后端产出的步骤流：`1agents-acp` 桥把后端的 `agent_thought_chunk` / `tool_call` 写进会话时，是**逐条**落库的。

合并策略（在桥层做，桌面端同步受益）：

| 规则 | 说明 |
|---|---|
| M1 | 同一轮内相邻的 N 条思考 → 合并为 1 条，保留最后一句（首句可选），原内容仍可在会话日志里查到 |
| M2 | 后端工具标题超长（>40 字）→ 截断；配合宿主标题上限，两端口径一致 |
| M3 | 同一轮内相同工具的连续调用 → 记录聚合信息（次数、失败数），供 L0 摘要直接取用 |

> **前置**：必须先弄清桥层的**回合（turn/step）映射**——ACP 的 chunk 与 DSH 的 turn/step 边界如何对齐，合并才不会跨轮错并。这一步是方案 C 的研究任务，排在实现之前。

---

<a id="7-工程落地与验收"></a>
## 7. 工程落地与验收

### 7.1 前置条件

1. **拿到仓库**：npm 包只带 `lib/` `src/` `assets/`，**不含** `tests/` `scripts/probes/` 与根 `AGENTS.md`。要按插件的工程约定做（`@patch` 元数据 + 源级守卫 + 探针），必须 fork `mexiaosqwq/dsh-web-mobile` 并 clone（仓库可达：`git ls-remote` 正常，HEAD `9430ef5`）。
2. **真机 DOM 快照**：在手机上打开出问题的那个会话，dump 转录区 DOM，确认：
   - 那些思考流水行到底是不是宿主的 `[data-variant="think"]` 行，还是 ACP 落成 assistant 文本块（这决定 E1/E2 的选择器是否成立）；
   - 过程组在手机上的实际展开态（`[data-group-expanded-mode]` 是否出现）。
   - 这一步是**实现的第一步**，因为 ACP 会话的步骤未必走宿主 tool 行。
3. **确认那个会话是不是 ACP 会话**：截图证据指向 antigravity/gemini 风格的后端产出。

### 7.2 改动清单

```
dsh-web-mobile/
├─ src/client/styles/compat.css.ts        # R1–R4（纯排版，带 @patch 元数据）
├─ src/client/effects/transcript-compact.ts   # E1–E5（新 effect）
├─ src/client/effects/reconciler-adapter.ts   # 注册新任务 scope（若需要）
├─ src/client/core/transcript-compact-core.ts  # DOM-free 合并/裁剪算法（可单测）
├─ src/client/index.tsx                  # 装配 effect
├─ tests/css-rules.test.ts               # 源级守卫
├─ tests/transcript-compact.test.ts      # 算法单测
└─ scripts/probes/                       # 新增真机锚点
```

> 插件约定：`core/` 必须 DOM-free（`tests/architecture.test.ts` 强制）、依赖方向 `index.tsx → effects → platform → core`、effect 之间不得互相 import、模块行数有预算。合并算法请放进 `core/`，effect 只做浏览器适配。

### 7.3 验收标准

| 项 | 标准 |
|---|---|
| 手机过程区行数 | 一个含 8+ 步的组，展开后可见行 ≤ 4（组头 + 徽标 + 关键调用） |
| 失败可见性 | 制造一次失败调用，必须在折叠态即可见，且不被合并计数吞掉 |
| 展开完整性 | 展开后参数、输出、diff 与宿主当前行为一致 |
| 桌面零影响 | 桌面断点下 DOM 与截图逐像素一致（插件既有约定） |
| 回归 | 既有 `tests/*.test.ts` 全绿；`scripts/probes/` 22 锚点不回归，新增锚点覆盖「移动端过程区裁剪」 |
| 降级 | 设置卡一键关闭「移动端精简过程区」，DOM 恢复到宿主原样 |

### 7.4 排期（建议）

| 阶段 | 内容 | 产出 |
|---|---|---|
| S0 | 真机 DOM 快照 + 回合映射确认 | 确认报告（决定 E1/E2 选择器） |
| S1 | CSS 腿 R1–R4 | 排版收敛，真机读数定档 |
| S2 | Effect 腿 E1–E5 + core 算法单测 | 裁剪与合并 |
| S3 | 方案 A 兜底 + 上游需求提交 | profile 注释、需求文档 |
| S4 | 方案 C 桥层合并（独立排期） | 治本 |

---

<a id="8-风险与已知限制"></a>
## 8. 风险与已知限制

| 风险 | 表现 | 应对 |
|---|---|---|
| 宿主重渲染冲掉 DOM 裁剪 | 裁剪一会儿就失效 | reconciler 按脏键持续重算；E5 幂等 |
| 与宿主折叠状态机打架 | 展开/收起错乱 | 只读宿主标记，不写宿主状态；展开动作一律转交宿主按钮（E4） |
| ACP 会话的步骤不是宿主 tool 行 | E1/E2 选择器不命中，裁剪不生效 | S0 先做 DOM 快照；必要时方案 C 先行 |
| 哈希类名随宿主升级变化 | 规则静默失配 | `@patch` 的 `for` 钉版本 + `until` 写变更条件 + probes 绊线 |
| 裁剪掩盖了信息 | 用户以为没调用 | 徽标行必须给计数与展开入口；失败项永不隐藏 |
| 上游后续自行实现 | 重复劳动 / 冲突 | 本期只做呈现层；上游需求同步提交，做法保持可让位 |

---

<a id="9-待拍板项"></a>
## 9. 待拍板项

1. **阈值 `N`**：组正文保留几条可见步骤？（建议 3）
2. **思考行是否也裁剪**：截图里思考流水占了最多行。裁剪它能省最多屏，但「模型在想什么」的可追溯性下降最多。（建议裁剪，但保留首行预览）
3. **失败项是否置顶**：建议置顶；若接受「只在展开后可见」，E3 可省。
4. **是否接受「移动端独立档位」上游需求**：接受则未来手机可独立配置；不接受则继续靠 profile 兜底。

---

<a id="附录-a证据复现命令"></a>
## 附录 A：证据复现命令

```sh
# 手机入口 → 桌面 Host
tailscale serve status

# 谁在监听
lsof -nP -iTCP -sTCP:LISTEN | grep -E ':(3080|3081|3466|3467|63609)'

# 桌面 profile 的生效档位
grep -n "ui-chat" -A 6 ~/.dsh/profiles/desktop/cordis.patch.yml

# web profile 的移动插件是关的、3081 没跑
grep -n "remote-web-ui" -A 3 ~/.dsh/profiles/web/cordis.patch.yml

# 宿主里没有「正在深入思考」这句话
LC_ALL=C grep -c "正在深入思考" "/Applications/DeepSeek Harness.app/Contents/Resources/app.asar"

# 移动适配层对转录区零覆盖
cd ~/.dsh/profiles/desktop/node_modules/dsh-web-mobile
grep -rn "data-tool\|data-variant\|data-state\|data-step-process" src/client/styles/*.ts

# 宿主 DOM 标记出处
#   ChatGroupSeat.tsx / ToolRow.tsx / ReasoningRow.tsx / RunningStatus.tsx / TurnTailNodeView.tsx
```

---

<a id="附录-b宿主-dom-标记速查"></a>
## 附录 B：宿主 DOM 标记速查

```
过程组
  [data-step-process]                      组根
  [data-chat-group-key]                    组 id
  [data-group-expanded-mode]               出现 = 平铺模式（非分组收起）
  [data-step-process-icon]                 活动图标
  [data-step-process-chevron]              折叠箭头（在组头按钮内）
  [data-step-process-body]                 组正文
  [data-step-process-content]              组正文内容（内含 [data-chat-flow]）

工具调用行
  [data-tool="<toolName>"]                 工具名
  [data-variant]                           视觉变体（search/read/bash/write/edit/code/others）
  [data-state]                             preparing | running | ok | error | stopped
  [data-chat-anchor-key="call:<id>"]       调用锚点
  [data-chat-call-id]                      调用 id

思考行
  [data-variant="think"]                   思考行
  [data-state]                             running | ok
  [data-expanded]                          展开态

其他
  [data-chat-running]                      运行状态条
  [data-turn-tail]                         轮次尾部
  [data-chat-flow-kind="turn-tail"]        轮次尾部在流中的位置
  [aria-expanded]                          行内折叠体
  [data-mobile-nav="frame"]                插件自有的移动帧标记
```

> 上表全部来自本机 `app.asar` 内 `@deepseek-ai/dsh-client-ui-chat` 与 `@deepseek-ai/dsh-client-ui-tool` 的源码；宿主升级后需重新核对（插件的 `scripts/probes/` 就是干这个的）。
