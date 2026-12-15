# DSH 技能目录注入机制与 @1agents/skill-manager 的配合

调研日期：2026-12-15
基线：本机 DSH **0.3.0-rc.2**（desk profile，`cordis_inspect` Runtime.getVersion 实测）；@1agents/skill-manager **0.3.0**；本会话 `51d0d60e-3657-4dd0-9450-2f916712029f`。

## 一句话结论

DSH 的 skill-catalog 不是普通系统提示，而是 `@deepseek-ai/dsh-tool-skill` 在每个 `agent/pre-step` 用 `ctx.skills.snapshot()` 算出的**持久 user-role 消息**：只有摘要 digest 变化才追加一条替换目录。真正供数的接口是 `ctx.skills` 分层注册表里的 provider（官方扩展点 `ctx.skills.registerProvider`）。

我们这边已经有两条现实的配合路：**零改代码的 `copy` 落盘**（`<cwd>/.agents/skills/<name>/` 正好是 DSH filesystem provider 的 project-agents 根，下一次 pre-step 会自动追加替换目录）；**若要把远程技能直接做进会话技能目录**，在 `@1agents/dreammate-node` 的 DSH 插件里注册一个 SkillProvider 即可。不建议把 skill-manager 现有 160 条全量灌进目录。

## 1. 本会话实测到的上下文注入

从 `session.v4.jsonl.zstd` 解压后的记录看（下表 `seq` 为 session event seq）：

| seq | source.kind | 形态 | 大小 |
|---|---|---|---:|
| 8 | `user` | 第一条用户消息「上下文注入\nskill-catalog」 | 19 字符 |
| 9 | `runtime-context` | `form: snapshot`，6 个 sections（working-directory / sandbox:policy / approval:policy / subagent:identity / harness:source / app:web-surface） | 1038 字符 |
| 10 | `skill-catalog` | `form: catalog`，**entries 62 条** | 20154 字符 |
| 11 | `time-context` | `form: snapshot`，1 个 section | 299 字符 |
| 42 | `user` | 第二条用户消息（本次问题） | 66 字符 |
| 216 | `runtime-context` | `snapshot`，7 个 sections（多了 `timeline:maintenance`） | 1296 字符 |
| 229 | `runtime-context` | `snapshot`，6 个 sections（`timeline:maintenance` 消失，重新发布） | 1134 字符 |

- 具体次序：`user` → `runtime-context` → `skill-catalog` → `time-context`，都紧跟首条用户消息，作为持久 `user/message` 事件落盘，再进入模型请求。
- 第二轮 `runtime-context` 连发两次，是 sections 内容变了（`timeline:maintenance` 增/删）才重新出快照——这正好印证它按「与上一份 sections 深度比较」的增量发布。**skill-catalog 没有再发**：62 条摘要的 digest 没变。
- `1session overview` 的归类也一致：`injected:runtime-context 1 · injected:skill-catalog 1 · injected:time-context 1`（第一轮）。
- `skill-catalog` 的 `source` 记录形如：
  `{ "kind": "skill-catalog", "form": "catalog", "entries": [ { "name": "...", "description": "..." }, ... ] }`；
  换目录的替换消息还会带 `update: true`，发现不完整时带 `incomplete: true`。

## 2. DSH 的 skill-catalog 注入机制（0.3.0-rc.2 源码）

### 2.1 发布管线

发布者是 `@deepseek-ai/dsh-tool-skill`（`dsh-tool-skill/src/index.ts`，`inject = ['agents', 'tools', 'skills', 'workingDirectory']`）。它做两件事：注册 `skill({ name })` 加载工具（L122–200），以及在 `agent/pre-step` 注册两个 waterfall 监听器（L216–243 的 `/name` 手势；L248–284 的目录）。

每个 `agent/pre-step`（首步前 + 每个后续步骤前）的目录监听器做：

1. `lookup = { cwd: await ctx.workingDirectory.ensure(agent, signal), scope: agent, signal }`（有非本地执行主机时带 `host`）— L98–103。
2. `snapshot = await ctx.skills.snapshot(lookup)` — 合并「全局层 + 该 agent 的 scope 链」，取 `skills` 与 `complete` — L256。
3. 过滤：`isModelInvocable(skill)`、不在 `excludedSkills`、并且 `usable(lookup, skill)`（`toolExecHosts.allowHostSwitch === false` 时只留无 `resourceBase` / url / 本机目录的）— L258、L107–111。
4. 生成 `entries = [{ name, description }]`；description 先空白折叠、trim，超过 `catalogDescriptionMaxLength`（默认 **500**，最小 3）就截成前 497 + `...`；再做 XML 转义 — L440–443、L259、L368–370。
5. **digest** = `sha256( (incomplete ? 'incomplete\n' : '') + 每行 JSON.stringify([name, description]) )` — L376–384。
6. 读 `catalogHistory(agent)`：从 `agent.session.seq-1` 往回扫 `user/message` 且 `source.kind === 'skill-catalog'`，且该事件在 `agent.session.surface.nodes` 可见，才算 `visibleDigest`；扫到过（含不可见）算 `published` — L410–427。
7. 比对后决定 `PreStepDecision.messages`：
   - `visibleDigest === digest` → 不动（若本步已有同 digest 的目录消息就删掉）。
   - 从未发布过 且 `skills.length === 0` 且 complete → **不发**。
   - 未发布过 → `renderCatalogMessage`（初始目录，L287–316）。
   - 已发布过 → `renderCatalogUpdate`（开头是「The available skill catalog changed. This complete catalog replaces every earlier available-skills list in this session:」） — L318–356。
8. 两种文本都包在 `<system-reminder>…<available_skills>- \`name\`: description …</available_skills>…</system-reminder>` 里；**只含 name 与 description，不含正文、路径、source、provider、whenToUse**。
9. 用 `createUserMessage` 生成 `UserMessage`（`source: {kind:'skill-catalog', form:'catalog', entries, update?, incomplete?}`）进入 `decision.messages`；落盘为普通 `user/message` 事件（是 session history，不是 World State）。
10. 其余状态：删空技能 → 追加一条空目录，明确作废旧名称；压缩（compaction）把所有历史目录消息遮住 → 下一次观察重新发布；发现不完整 → 先把可用子集带警告发出（`incomplete: true`），恢复后即使条目不变量也会重发一次（completeness 参与 digest）。

### 2.2 供数：`ctx.skills` 注册表与 provider 扩展点

`SkillRegistry`（`@deepseek-ai/dsh-skill`）是 host + 每 scope 的分层注册表：注册跟随调用方 scope 的层；读时把 global 层与 scope 链合并，**最近层同名条目直接盖掉**更远层；同层内按 `candidate.rank`（小者优先）→ provider 注册序 → local 序。摘要按 name 排序。

官方扩展点（`ctx.skills`）：

- `registerProvider((control) => SkillProvider)`：同一进程的 provider，**注册必须同步**，远程发现放在 `await list(options)` 里；`control.signal`（失效/卸载时 abort）与 `control.invalidate()`（清目录缓存）可用；`SkillProvider = { name, list(options) → SkillCandidate[] | {candidates, complete}, get(candidate, options) → SkillDefinition | undefined }`。
- `register(skill)`：注册单条 runtime skill（`RUNTIME_RANK = 250`）。
- `list/snapshot/get`：`SkillViewOptions` 带 `cwd`、`host`、`scope`、`signal`。

`SkillCandidate` 要能被 `validateCandidate`（dsh-skill/src/index.ts L732–764）接受：`name` 必须匹配 `^[a-z0-9]+(?:-[a-z0-9]+)*$`；`description` 必须是非空字符串；`rank` 必须是 finite number；`provider` 必须等于 `provider.name`（不是的话抛 `SKILL_INVALID_DEFINITION`）；`source` 必须是字符串。`invocation: {modelInvocable, userInvocable}` 可省略（`validateInvocation(undefined)` 直接通过），另有 `whenToUse?`、`path?`、`resourceBase?`、`metadata?`、`locator`。

**文件系统 provider 的发现根与固定 rank**（dsh-skill-filesystem/src/index.ts L59–70，docs/subsystems/skills.md L64–77）：

| rank | source | root |
|---:|---|---|
| 100 | `project-dsh` | `<projectRoot>/.dsh/skills` |
| 200 | `project-agents` | `<projectRoot>/.agents/skills` |
| 300 | `custom` | `Config.customSkillDirs` |
| 400 | `user-dsh` | `<dshHome>/skills`（跳过 `.system` 子目录） |
| 500 | `user-agents` | `<agentsHome>/skills` |
| 600 | `bundled` | `Config.bundledSkillDir` |

- `projectRoot` = 最近的含 `.git` 的祖先；没有就用 cwd。**不递归** `**/SKILL.md`；只认 `<name>/SKILL.md` 目录包或 `<name>.md` 平铺文件。名字不合 kebab 语法的技能会被 `logger.warn` 跳过（L1002）。
- **Chokidar 监听各 root**：增删改触发 provider `invalidate()` → 下一次 pre-step 的 `ctx.skills.snapshot` 会重新发现 → digest 变 → 自动追加替换目录。model 自己的 `write/edit` 也会同步失效。
- `Config` 还有 `customSkillDirs?: string[]`（config-catalog.zh.md L4720）、`watch*` 等；`dsh-tool-skill` 的 `Config` 只有 `catalogDescriptionMaxLength`（默认 500）与 `excludedSkills: string[]`。
- `disable-model-invocation` / `user-invocable` 两个 frontmatter 键决定 `SkillInvocationPolicy`（默认都 true）。`disable-model-invocation` 的技能**只在 `/name` 手势**入口生效：只扫 `source.kind === 'user'` 的用户消息中空白边界的 `/(^|\s)\/([a-z0-9]+(?:-[a-z0-9]+)*)(?=\s|$)/g`，命中并 isUserInvocable 时把 `renderSkillContent()` 的整块作为 `source.kind: 'skill-invocation', form: 'instructions'` 追加在其它注入之后；普通正文不受影响。
- `skill` 工具返回 `<skill_content name="..."><skill_resources>…</skill_resources><skill_instructions>…</skill_instructions></skill_content>`（`renderSkillContent`，dsh-skill/src/index.ts L185）。`resourceBase` 缺省时资源提示是「Resources for this skill are managed by provider "<provider>".」；`opaque` 在 `allowHostSwitch === false` 时会被 `usable()` 过滤掉（L107–111），**别用 opaque**。

### 2.3 其他 pre-step 注入（对照）

- `runtime-context`：由 agent-loop 的 `RuntimeContextProjection`（`dsh-agent-loop/src/runtime-context.ts`）每次算 sections，与上一份深度比较，不同才 `createUserMessage({source:{kind:'runtime-context', form:'snapshot', sections}})`；首次导语"The following information describes your current session:"，后续带「It replaces earlier versions…」。本轮 seq 216/229 两次重发即例子。
- `time-context`：同样 `source.kind: 'time-context'` + `form:'snapshot'` + `sections[0].text`。
- 这些注入都是 **`agent/pre-step` 的 `PreStepDecision.messages` → 持久 `user/message`**：不是临时 system prompt、不是 world state。读日志按 `source.kind` 识别，不要按文案字面匹配（升级指南原文）。`agent/pre-step` 是请求推导前唯一 waterfall；hook 通过 `next()` 包装保留下游消息与 `startsRequestSeries`。

## 3. @1agents/skill-manager 现状（0.3.0）

- 独立本机 HTTP 服务 `127.0.0.1:36909`（`dreammate-skill-manager`，`dreammate.skills.v1`），每 15s 向 DreamMate Node `:36908` 报备 resource_provider；Node 再代理/聚合。
- 方法：`catalog(limit 1..200, offset)` → `{skills: [{id, source_id, name, description, revision, compatibility?, scope?}], diagnostics, total, has_more, next_offset}`；`read(skill_id, revision, resource?)` → `{content, encoding, resources:[{path,bytes}]}`；`copy(skill_id, revision, cwd, node?, name?, overwrite?)` → 写 `<cwd>/.agents/skills/<name>/`（连资源与 `.dreammate-skill-copy.json` 标记）；`sources / add_source / remove_source / refresh_sources / discover_sources`。
- `copy` 与 source 管理是 `local_only_methods`（只能 loopback 调）；`catalog/read` 可经 Node 跨节点。
- `revision` 是整个技能包的 SHA256（任一文件变就换）；SkillSummary **没有** whenToUse / invocation / rank；`read` 的 `content` 是**含 frontmatter 的 SKILL.md 原文**（要做 DSH 的 `SkillDefinition.content` 需去掉 frontmatter 的正文）。
- 现场实测（2026-12-15，`POST 127.0.0.1:36909/invoke {method:"catalog",limit:200}`）：**total 160，70 个 source**。其中 **10 个 name 不合 DSH kebab 语法**（`Presentations`、`ESP32-flash`、`generative_ui`、`swarm_monitor` 等），**22 个名字重复**，**24 条 description 超过 500 字符**（最长 1943）；全部 description 合计约 53,007 字符（合法子集 50,778），而本会话 DSH 现成的 62 条目录已经 20,154 字符。**不能无脑全量当候选**。
- 它自己的 discovery 扫描的共享根**本来就包含** `~/.dsh/skills`、`~/.agents/skills`（还有 Claude/Codex/Gemini/…、`~/.1agents/skill-manager/shared`、各项目 `.agents/skills`…），与 DSH filesystem provider 的根高度重叠 → 如果再加 provider，需要处理同名去重（同层按 rank）。
- 目前 DSH 侧与 skill-manager 的接触面只有 dreammate-node 插件的 MCP 工具：`dreammate_search_skills`、`dreammate_read_skill`（以及 `dreammate_download_skill` 等）；都是模型主动调、pull 式。**没有任何 SkillProvider 注册，DSH 的 62 条目录里一条都不来自 skill-manager。**

## 4. 配合路径对比（怎么接）

### A. 零改代码：`copy` 落盘 → `.agents/skills` → DSH 自己发现（现成，可立刻用）

1. 模型 `dreammate_search_skills` 找到 `skill_id`+`revision`（或直接 catalog）。
2. 调 `dreammate-skill-manager.copy {skill_id, revision, cwd}` → 落 `<cwd>/.agents/skills/<dir>/`。
3. 这个路径正是 DSH filesystem provider 的 **project-agents（rank 200）** 根（projectRoot=最近 `.git` 祖先）。Chokidar 通知 → provider invalidate → **下一次 `agent/pre-step` 的 `ctx.skills.snapshot` digest 变** → 自动追加「The available skill catalog changed…」的替换目录 → 模型看到新技能 → 原生 `skill` 工具加载。
4. 注意：**`cwd` 必须是 DSH 的 project root（git 根），不是任意子目录**；`copy` 的默认目录名来自 skill 名，`isValidSkillDirectoryName` 允许大写，但 DSH 的 frontmatter skill name 要求 kebab（`Presentations` 这类 10 条会被 DSH `logger.warn` 跳过）；默认 `name` 文件名不改 frontmatter，需修 frontmatter 才行。写进仓库会进 git status（可 gitignore / 用 `cwd: ~` 落 `~/.agents/skills`，那是 user-agents rank 500）。
5. 优点：0 代码、立即生效、复用 DSH 的原生 catalog/工具/热更；缺点：拷贝是快照，body 变化 DSH catalog 的 digest **不**变（DSH 明确说「Bodies are not versioned」），需要重新 copy；会污染工作区。

### B. 在 @1agents/dreammate-node 的 DSH 插件里注册 `SkillProvider`（原生一等，建议如果需要「目录里直接看到远程技能」）

- 位置：`packages/dsh-plugin/src/index.js` 的 `apply(ctx, input)`；当前 `export const inject = ['tools']`。可照 `registerAcpMcp` 的 `ctx.inject(['skills'], …)` 可选注入（插件也可以不依赖 skills 服务而照跑）。
- `ctx.skills.registerProvider(control => { name: 'dreammate', list, get })`；`list` 里通过本机 Node `/skills?limit=200&offset=…`（或 36909 /invoke catalog）取 skill-manager 的 catalog，做：
  - **name 过滤**：`isSkillName` 不过的 10 条直接剔（否则 `validateCandidate` 抛 `SKILL_INVALID_DEFINITION` 会让整次 snapshot 失败）。
  - **dedupe**：22 个重名选一个（优先非 project、再按 source_id 稳定）；**scope 过滤**：`scope === 'project'` 的 source 只留与 `options.cwd` 同项目的（`/skills/sources` 有 project 路径；catalog 本身没有 cwd 参数，无此过滤会把别项目技能灌进来）。
  - **字段**：name=summary.name；description=summary.description（非空；DSH 消费端自己折叠+截 500）；`source: 'dreammate'`；`provider: 'dreammate'`；`invocation: {modelInvocable:true, userInvocable:true}`；**rank 取 250 左右**（数值顺序在 project 100/200 之后、custom 300 之前；250 与 runtime 同值，要注意 tiebreak 的 provider order）；`locator: {skill_id, revision, node}`；`metadata: {skill_id, revision, source_id}`；`path` 不填；`resourceBase` 不填（让提示落到 "Resources … managed by provider \"dreammate\"."，不要用 `opaque`）。
  - `list` 可以返回 `{candidates, complete:false}` 带上次可用结果（不完整观测不缓存），失败重试；`options.signal` 要接。
  - **失效**：注册表会按 scope 链缓存成功 snapshot；要定期 `control.invalidate()`（或监听 skill-manager catalog digest）才能让新增/变更在下一 pre-step 出现。否则只会一直用第一次的快照。
  - `get(candidate, options)`：**不要信 locator 里的旧 revision**（DSH catalog digest 只看 name+description，正文/revision 变了不会重发目录），按 name 用当前 catalog 找最新 revision → `read` → 用返回 content 去掉 frontmatter 作为 `SkillDefinition.content`；`provider` 要等于 provider 名。
  - 别把 160 条全量注入：会把 20,154 字符的目录再叠 50,778 字符（约 3.5 倍），而且 62 条本地已有大量重名。建议白名单：只开放用户配置的「共享池」（`~/.1agents/skill-manager/shared` 31 条里仅 21 个有 SKILL.md）或某个 source id 的开关，或限制数量/描述长度。

### C. 配置型试探：`dsh-skill-filesystem.Config.customSkillDirs`

- 在 desk profile 的 `dsh-skill-filesystem` 配置里加 `customSkillDirs: ['/Users/scott/.1agents/skill-manager/shared']` → rank 300，DSH 直接扫这份共享池（31 个目录、31 个合法 kebab 名；其中 21 个有 `SKILL.md`，10 个是 `SKILL.md.disabled` 的停用状态，会被跳过）。
- 优点：无代码、立即；缺点：只覆盖本地 shared 目录、不是跨节点也不带 revision；`customSkillDirs` 在 DSH config-catalog 确有（`customSkillDirs?: string[]`，config-catalog.zh.md L4720）；不要用它来绕开 B 的过滤逻辑。

### D. 保持现有 `dreammate_search_skills` / `dreammate_read_skill`（pull 式）

- 已经是从任意节点做语义搜索、按 revision 读整包的最短路径；不进 DSH catalog，不占每次 step 的常驻 prompt。适合「目录外长尾技能」。保留它；不要为了让它「也能被 skill 工具加载」而再注册一次同名。

### 建议的组合

1. **短期**：走 A（`copy` → `.agents/skills`，project-agents 200）——已验证的 DSH 热更路径，不改代码，不新增面。对需要常驻、跨会话可见的，用 `cwd: ~` 落 `~/.agents/skills`（user-agents 500）。
2. **要做「远程技能直接出现在会话 skill catalog」时**：走 B，在现有 DSH 插件里加 provider；先做白名单/限额，接 `control.invalidate`，做 name 过滤 + 去重 + cwd 过滤。把「什么时候让哪些远程技能进目录」做成配置，而不是默认定向全量。
3. **C 只是配置试探**，可验证 `customSkillDirs` 的扫描面；不替代 B。
4. **不要做**：自己写 `agent/pre-step` 再塞一套 `<available_skills>`/skill 工具（会和 DSH 自己的目录 digest 打架、还会让 `skill` 工具找不到——`skill` 工具只从 `ctx.skills` 找）；改 DSH 内核；把 skill-manager 的 160 条无过滤注册为 candidate。

## 5. 给 SkillProvider 的字段映射速查（若走 B）

| DSH SkillCandidate 字段 | 从 skill-manager 来 |
|---|---|
| `name` | `summary.name`（先过 `^[a-z0-9]+(?:-[a-z0-9]+)*$`） |
| `description` | `summary.description`（非空；DSH 会折叠空白并截到 500） |
| `whenToUse` | 无此数据 → 不填（目录本来也不渲染） |
| `invocation` | `{modelInvocable:true, userInvocable:true}`（skill-manager 无此策略） |
| `source` | `'dreammate'`（自由字符串） |
| `provider` | 必须等于 `provider.name`（例如 `'dreammate'`） |
| `rank` | 250 左右（project-dsh 100 < project-agents 200 < 我们 < custom 300 < user 400/500 < bundled 600） |
| `locator` | `{ skill_id, revision, node }`（opaque，回传给 get） |
| `metadata` | `{ skill_id, revision, source_id, scope }` |
| `path` | 不填（远程无本地路径） |
| `resourceBase` | **不填**（不要 opaque） |

## 6. 证据与复现

- DSH 版本：`cordis_inspect Runtime.getVersion` → `0.3.0-rc.2`（安装目录 `/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/node_modules/@deepseek-ai/dsh`）。
- 源码（app.asar 内）：`@deepseek-ai/dsh-tool-skill/src/index.ts` L98–103 lookup、L107–111 usable、L216–243 `/name`、L248–284 目录监听、L259–261 过滤+digest、L287–356 两种模板、L376–384 digest、L410–427 history；`@deepseek-ai/dsh-skill/src/index.ts` L29–33 rank 常量、L185 renderSkillContent、L732–764 validateCandidate；`@deepseek-ai/dsh-skill-filesystem/src/index.ts` L59–70 rank、L379–387 根、L1002 invalid name skip；`@deepseek-ai/dsh-agent-loop/src/runtime-context.ts` 的 `RuntimeContextProjection`。
- 文档：`@deepseek-ai/dsh/docs/subsystems/skills.md` L64–77（本地发现优先级）、L239–243（会话目录/工具契约）；`docs/config-catalog.zh.md` L4720（customSkillDirs）、L5998 起（dsh-tool-skill Config）。
- 本会话：`/Users/scott/.dsh/sessions/--Users-scott-Documents-01-~5F00~53D1~9879~76EE-1agents-network-dreammate-node--/session-51d0d60e-3657-4dd0-9450-2f916712029f/session.v4.jsonl.zstd`（`zstd -d -c` 后按 seq 8/9/10/11/42/216/229 查 `user/message` 的 `data.source.kind`）。
- skill-manager：`packages/skill-manager/src/service.ts`（SKILL_SERVICE_METHODS L22–46、descriptor L244–250）、`manager.ts` L36–44（SkillSummary 形状）；本机 `curl -s -XPOST 127.0.0.1:36909/invoke -d '{"method":"catalog","params":{"limit":200,"offset":0}}'` 得 total=160；`/health` 返回 `{"ok":true,"service":"dreammate-skill-manager",...}`。
- 本报告的统计（160/70/10/22/24）为 2026-12-15 现场读数的快照，复测时刻会变。

## 7. 追问：B 方案下「什么时候注入哪些技能」怎么控

### 7.1 控制发生在哪里

B 方案里 DSH 没有额外的筛选/调度开关。能影响一条 `skill-catalog` 的只有三处：

- **`SkillProvider.list(options)` 返回哪些 candidate** —— 它直接决定目录成员和 description。
- **注册所在的 context 层** —— 无 scope 的 `ctx` 注册进 global 层（所有 agent 可见）；agent preset 的 standing composition 里注册只进该 preset 的层（该 preset 的 agent 才看得到，最近层同名直接盖掉更远层）。
- **`control.invalidate()` 的调用时刻** —— 缓存失效后，下一次 `agent/pre-step` 才会重新 `snapshot()` 算 digest。

DSH 传给 provider 的只有 `SkillLookupOptions = {cwd?, host?, signal?}`（`scope` 由 registry 用于选层，不属 provider 契约）；**拿不到用户说的话、拿不到 turn 号**。所以「按用户这句话的关键词/语义动态选 skill」不能靠 `list()` 原生做到——要另写 `agent/pre-step` 钩子扫消息（不推荐），或改用下面的 `/name` 手势、`dreammate_search_skills`。

生效时点不是定时器：`agent/pre-step` 每步都会 snapshot 并对比 digest。首次非空 → 初始目录；digest 变了 → 追加「The available skill catalog changed.…」替换目录；删空 → 空目录；没变 → 什么都不发。因此改 `list` 结果 + `invalidate()` 后，改动在**下一次 pre-step**（通常下一轮/下一步）进入上下文，不重复占每步 token。

### 7.2 建议的控制模型：库存 ≠ 注入

迁到共享库后，skill-manager 的 160 条是**库存**，不等于全进 prompt。把「可检索库存」和「本会话注入准入」分开：

- **库存层**：共享技能库 / skill-manager catalog。`dreammate_search_skills` / `dreammate_read_skill` 永远能搜能读；不进 catalog 就不花常驻 token。
- **准入层**：一份「注入清单」，由 provider 的 `list(options)` 执行。最小形态（放 provider config 或 skill-manager 配置）：

```yaml
default: [1session, dreammate-node, dsh-doc]            # 所有会话常驻
projects:
  /Users/scott/Documents/.../dreammate-node: [dsh-plugin-development]  # 该 cwd 才进
disabled: []
```

`list(options)` 做：`allowed = default + projects[options.cwd]（可含祖先路径）` → 与 skill-manager catalog 求交 → 过滤成 candidate。可以借 skill-manager 现有 `source.scope`（user/system 当 default 池、project 池只给同 cwd）先跑，但最好有独立「准入」表，别让 source scope 兼任。

| 档位 | provider 返回的 candidate | 何时进上下文 |
|---|---|---|
| 全局常驻 | `modelInvocable:true`，在 list 中 | 新会话首 pre-step 起一直在目录 |
| 项目级 | list 时用 `options.cwd` 匹配 | 只该 cwd 的会话 |
| 只按名触发（不占目录） | `{modelInvocable:false, userInvocable:true}`（catalog 只收 model-invocable） | 用户输入 `/name` 手势时注入整篇 `<skill_content>` |
| 仅检索 | 不在 list，只走 `dreammate_search_skills` / `dreammate_read_skill` | 模型主动搜 |
| 临时升为常驻 | 改该会话的 active 集 + `control.invalidate()` | 下一次 pre-step 发替换目录 |

其他要点：

- **按 agent preset 分流**：把 Provider 注册在 preset 的 standing composition 的 scoped ctx（不是 host 全局 ctx）——该 preset 的 agent 有，别的没有。这是 DSH 分层原生做法，比在 list 里猜身份稳。
- **同层同名**：我们的 provider 用 **rank 260**（在 project 100/200 之后、custom 300 之前；别取 250 以免和 runtime 的 RUNTIME_RANK 同值靠 tiebreak）。同层重名被跳过并 logger.warn。
- **数量/长度**：DSH 只有全局 `catalogDescriptionMaxLength`（默认 500）与 `excludedSkills`。准入 white list 建议 cap 数量（如 ≤20）并把 description 压到 1–2 行（现库 24 条 >500）。别全量：当前 62 条 20,154 字符，160 条 description 合计 50,778 字符（约再 3.5 倍）。
- **刷新**：共享库/清单变了就 `control.invalidate()`；不调的话 registry 会继续用该 scope 链的缓存 snapshot。可定时拿 catalog 的「名单 digest」比一比有变才 invalidate（不要每步）。 
- **紧急禁用**：`dsh-tool-skill` 的 `excludedSkills:[…]` 是消费者层最后硬过滤（精确名），或 provider list 不放它。

### 7.3 「根目录技能全迁共享库」的落地顺序（B）

1. **盘点**：当前 DSH 的 62 条目录来自 filesystem provider 的 `~/.dsh/skills`、`~/.agents/skills` 等根。这两处很多是 symlink（现 `~/.dsh/skills` 37 条、`~/.agents/skills` 34 条，多指向 `~/.config/magpie/library/skills` 或 `~/.1agents/skill-manager/shared`）——搬进共享库前先解引用到实体（或记录 target），否则搬完全悬空。
2. **入库**：把内容落共享库（skill-manager 的共享源）；`catalog` 确认新总数、该 source 的 skill_count 正确、无「source or resource is missing」diagnostic。此时只是库存，不自动进 prompt。
3. **定准入清单**：从原 62 条里圈「默认常驻」——建议只留真正通用（如 1session / dreammate-node / dsh-doc），项目相关的放 `projects[<cwd>]`，其余不列（可 search 或 `/name`）。
4. **开 B**：在 `@1agents/dreammate-node` DSH 插件里注册 `dreammate` SkillProvider；`list` 按准入单过滤（先 `isSkillName` 过滤、再 dedupe、再 cwd 过滤）；`get` 按名读当前 revision 的 `read().content` 去 frontmatter。
5. **清根**：共享库成为唯一事实源后，移走 `~/.dsh/skills` / `~/.agents/skills` 的旧条目（或调 dsh-skill-filesystem 的 `includeDefaultRoots:false` 关默认根，视需要保留项目 `.agents/skills`）。这一步会让 DSH digest 变：下一个 pre-step 会自动把旧 62 条替换成准入集，不用手工清 catalog 消息。
6. **验证**：看下一条 `source.kind === 'skill-catalog'` 的 `entries` 是否正好准入集；改清单/断 provider 是否下一 pre-step 出 replacement / 空目录。
7. **回滚**：留原根备份与旧清单；`control.invalidate()` + 还原即可，digest 会自动再发。

提醒：迁移后要确保同一技能只有一份来源——filesystem 根没清干净而 provider 又给同一 name 时，filesystem 的 rank（100–500）通常先赢，最坏是两份都算一次、并只留一个；不要让同层同名的重复。

## 8. 确认：不建 SkillProvider 插件，用 DSH 原生 filesystem provider 也可行

可行——前提是把「哪些要进目录」落实为**磁盘上的位置**。DSH 自带的 `@deepseek-ai/dsh-skill-filesystem` 本身就是官方 SkillProvider，不用我们写一行 provider 代码：

| 放在哪里 | 注入范围 | rank |
|---|---|---:|
| `<projectRoot>/.dsh/skills` 或 `<projectRoot>/.agents/skills` | 仅该项目 | 100 / 200 |
| `dsh-skill-filesystem.Config.customSkillDirs` 数组里的目录 | 所有会话 | 300 |
| `~/.dsh/skills` 或 `~/.agents/skills` | 所有会话 | 400 / 500 |

- **关键注意：共享库默认不在 DSH 的扫描根里。** 要么在 desk profile 的 `dsh-skill-filesystem` 配置里加 `customSkillDirs: ['<共享库路径>']`（例：`~/.1agents/skill-manager/shared`），要么只把「要注入」的条目 symlink 到 `~/.dsh/skills` 或 `~/.agents/skills`。不加配置、不链接，则共享库只是库存（仍可用 `dreammate_search_skills` 搜）。
- 管理规则：**共享库 = 库存（可搜可读，不进 prompt）；根目录 = 准入（谁在里面谁被注入）**。往根里加/删/改 symlink 后，DSH 的 chokidar 自动 invalidate → 下一次 `agent/pre-step` 自动发初始目录或替换目录；不用插件，也不用 `control.invalidate()`。
- 原生的「只按名触发」：把该技能 frontmatter 设 `disable-model-invocation: true`（`user-invocable` 默认 true）→ 不进 model catalog，用户 `/name` 时仍会整篇注入。
- 原生方式放弃的 B 能力：按 `cwd` 的代码级过滤（可用 project root 目录替代）、按 agent preset 分流（原生文件系统做不到）、revision 版本校验、跨节点/动态白名单、集中式清单。只做「本地共享库 + 全局/项目可见」时，原生完全够用。
- 同样要控量：根里有多少条就进多少条目录，`catalogDescriptionMaxLength` 只有全局（默认 500）；请自己控制条数并压短 description（当前 62 条 20,154 字符；160 条描述 50,778 字符）。根级扫描的 `projectRoot` 是最近 `.git` 祖先，cwd 在子目录仍看 git 根。
- 之前的 A 路径（`dreammate-skill-manager.copy` → `<cwd>/.agents/skills/<name>/`）就是这条原生路的按需版。
