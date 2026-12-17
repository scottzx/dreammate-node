# Phase B 鉴权与 Token 控制面契约（v1.0 正式定稿）

- **日期**：2026-12-17
- **状态**：v1.0 正式定稿（经 `dreammate-node` × `1ACP` × `dsh-superagent` 三方评审确认，用户拍板架构分层与客户端宽放策略）
- **责任方**：`dreammate-node` MCP 侧牵头
- **上游依据**：
  - 总仓共识：`1agents/docs/architecture/four-layer-capability-packs-and-rsi-ssot-20261217.md`
  - 本仓安全规范：[security-architecture.md](security-architecture.md)
  - 本仓回环 MCP 端点说明：[loopback-mcp-endpoint.md](loopback-mcp-endpoint.md)

---

## 1. 目标与三层架构边界

明确整个能力调用链路的三层定位，将 `dreammate-node` 定义为 **「对上是统一 MCP Server 与鉴权决策点，对下是代理网关与本地信任根」**，真正执行业务的后端进程归为 **Backend Service 运行层**：

```text
[1. Client 消费层]                  [2. Gateway / MCP Server 层]             [3. Backend Service 运行层]
独立客户端 (Codex/Claude/agy/Pi) ──┐                                        ┌── 本机 HTTP 服务 (a2a-gateway / skill-manager / transcribe...)
外部 MCP 客户端                  ──┼──▶ dreammate-node (:36908 / :36910) ───┼── 托管 stdio/HTTP MCP Server (mcp-sources)
DSH / 1ACP 会话 & L3 Worker      ──┘    (对上=MCP Server + Scope 硬鉴权)    └── 远端节点 dreammate-node 及其下游服务
                                        (对下=服务注册中心 + 反向代理 + 信任根)
```

### 两阶段推进节奏
- **Phase B-1（本轮落地 · 前半段收紧：Client / 会话 → `dreammate-node`）**：
  - 建立覆盖**全客户端与全会话/任务**的独立 Token 体系（`dmi_` / `dmc_` / `dms_` / `dmt_`）；
  - 控制面（`:36910`）统一签发、原地热更新 Scope、受限续期与秒级吊销；
  - `POST /mcp` 与 `:36908` HTTP 数据面共用同一套 Scope 过滤与硬鉴权，封死回环免鉴权绕过口；
  - 打通 `traceId` / `attemptId` 归因审计、DSH 两条通路改造（`dreammateSessionAuth` 单点持密）、`skill-manager` 元数据补齐与零手工自动化分发。
- **Phase B-2（后半段预留契约并紧跟：`dreammate-node` ↔ Backend Service 运行层）**：
  - 衔接 [security-architecture.md](security-architecture.md) Phase 2，收紧下游服务注册鉴真与网关到下游 HTTP 端口的短期 **Capability Lease**，防止带 `bash` 的进程绕过 `dreammate-node` 直连高敏下游端口（优先覆盖 `dreammate-skill-manager`、`a2a-gateway`）。

---

## 2. 四类 Token 模型与分层策略

所有凭据采用显式前缀，便于日志脱敏、静态扫描和运维一眼识别；服务端**只持久化 `sha256(token)`，绝不落盘明文 Token**。

| 类型 | 前缀 | 持有者 | 生命周期 | 可热改 Scope | `traceId` 策略 | 初期默认策略 |
| --- | --- | --- | --- | --- | --- | --- |
| **Issuer（控制面）** | `dmi_` | 仅 `dreammate-node` DSH 插件、本机运维 CLI（及独立 `a2a-gateway` 兜底进程） | 长周期，支持轮换 | N/A | N/A | **职责分离**：仅可访问 `:36910`，**严禁**调用 `:36908` 或 `/mcp` |
| **Client（客户端）** | `dmc_` | 本机独立客户端（Codex/Claude/agy/Pi/CLI）+ **外部 MCP 客户端** | 长周期，支持独立轮换/吊销 | ✅ 支持 `PATCH` | 允许请求头透传，未传按调用生成 | **先建机制、初期宽放**：默认 `profile: "trusted-full"`（暂不做服务级细粒度限制，仅隐藏 `dreammate_access`），后续随时按 `clientId` 收紧服务白/黑名单 |
| **Session（L1/L2 会话）** | `dms_` | L1 常驻角色、L2 短周期会话 | 长存活（跨天/跨重启持久化） | ✅ 支持 `PATCH`（零换 Token、零重连 MCP） | 允许可信调用层按轮次透传 `X-DreamMate-Trace-Id`，未传回退默认或按调用生成 | 由 `dsh-superagent` / `1ACP` 按角色与能力包收窄 Scope |
| **Task（L3 Worker）** | `dmt_` | `1ACP` 派发的 L3 执行 Worker | 默认 TTL 2h（7200s），可续期至上限 24h（86400s）；任务终结/取消即吊销 | 仅允许收窄（不允许提权） | **锁死签发时的 `lockedTraceId`**（请求头冲突时强制覆盖回 `lockedTraceId` 并记审计告警） | 强最小权限（绑定 `sessionId + jobId + attemptId + lockedTraceId`，`sandboxMode: 'read-only'` 硬锁 `readOnly: true`） |

### 补充说明
1. **外部 MCP 客户端与独立客户端定位（先建机制、渐进收紧）**：
   - 本机独立客户端经 `dreammate-node auth sync-clients` 自动签发同步；外部 MCP 客户端经 `dreammate-node auth create-client <id> --external` 在本机一键生成专属 `dmc_`（标记 `clientKind: "external"`）。
   - 初期视为安全可信客户端，默认赋予 `profile: "trusted-full"`，先跑通「每客户端独立凭据 + 独立身份归因 + 独立吊销/轮换」；后续需区分哪些服务对外部开放、哪些禁止时，直接 `PATCH /auth/tokens/:jti/scope` 写入 `allowedServices` / `deniedServices`，**无需改协议或重新分发 Token**。
2. **与现有 `dmk_` 公网访问 Token 的关系**：
   - 现有 `dmk_`（[access-control.ts](../src/access-control.ts)）在 Phase B-1 保持向后兼容，语义上等价于带 `clientKind: "public-legacy"`、`profile: "trusted-full"` 的受控访问；后续平滑收敛至 `dmc_`（`clientKind: "external"`）。
3. **重启持久化与安全边界**：
   - Token 状态持久化至 `~/.1agents/auth/tokens.json`（`0600`，原子写替换；后续可平滑升级 SQLite），仅保存 `jti`、`token_hash`、`tokenType`、不可变身份 `claims`、可变 `scope`、`created_at`、`expires_at`、`revoked_at`。
   - `dreammate-node` 重启后，L1 常驻角色的 `dms_` 与热更新后的 Scope 完整保留，已吊销的 `dmt_` / `dmc_` 不会复活。
   - **威胁模型诚实声明**：在未启用 OS 级文件/UID 隔离的同用户裸 shell 中，Token 机制解决的是**协议层最小权限、防模型越权探测、精准归因与瞬时吊销**；阻止裸 shell 直接读取宿主机 `~/.1agents/auth/issuer.token` 仍需结合执行沙箱（workspace read boundary / 容器 / 独立系统用户）兜底。

---

## 3. Token Claims、Scope Schema 与错误码契约

### 3.1 不可变身份 Claims（签发时锁定，永不允许请求覆盖）

```typescript
export type TokenType = 'client' | 'session' | 'task';

export interface TokenClaims {
  jti: string;                          // 全局唯一 ID，如 tok_<uuid>
  tokenType: TokenType;
  clientId?: string;                    // dmc_ 必填：如 "codex-cli" / "claude-code" / "antigravity" / "ext-partner-a"
  clientKind?: 'local-ide' | 'local-cli' | 'host' | 'external';
  sessionId?: string;                   // dms_ / dmt_ 必填
  originSessionId?: string;             // 来源主会话 ID
  jobId?: string;                       // dmt_ 必填
  attemptId?: string;                   // dmt_ 推荐必填：单次执行/返工轮次 ID（便于 Workbench 精确挂账）
  roleLayer?: 'L1' | 'L2' | 'L3';
  roleId?: string;                      // 如 "alice" / "bob" / "pm-xxx" / worker roleId
  superagentId?: string;                // L1 常驻角色 ID
  lockedTraceId?: string;               // dmt_ 必填且锁死；dms_ 可选（作为回退默认）
  projectRoot?: string;                 // 初始签发审计记录（project 级 Skill 判定以可变 scope.skillScope.allowedProjectRoots 为准）
  issuer: string;                       // 签发者标识，如 "dsh-plugin" / "1acp" / "local-cli"
}
```

### 3.2 可变权限 Scope（支持原地 `PATCH` 热更新）

> **翻译归属**：`CapabilityPack[]`、角色红线与绑定目录到标准 `TokenScope` 的翻译由上游（`dsh-superagent` / `1ACP`）完成；`dreammate-node` 保持领域无关，只认标准 `TokenScope`，零反向耦合。

```typescript
export type SkillVisibilityScope = 'project' | 'shared' | 'global';

export interface TokenSkillScope {
  /** 允许访问的 Skill 三级可见域；trusted-full 省略时全放行，restricted 省略时默认仅 ['global', 'shared'] */
  allowedScopes?: SkillVisibilityScope[];
  /**
   * 允许读取 project 级 Skill 的项目根路径白名单（始终以此可变字段作为判定权威）。
   * 面板热修改 Specialist 绑定目录时直接 updateScope 更新本字段即可生效，无需重签 dms_。
   */
  allowedProjectRoots?: string[];
  allowedSkillIds?: string[];           // 精确或前缀通配（如 "skills-xxx:*"）
  deniedSkillIds?: string[];
  allowedSkillTags?: string[];
  allowedSkillSources?: string[];       // source_id 白名单
  /** 1-3 条可选推荐提示：仅用于搜索排序加权或上下文透出，严禁突破硬边界 */
  hintSkillIds?: string[];
}

export interface TokenScope {
  /**
   * "trusted-full": 宽放预设（用于初期独立客户端/外部客户端），放行全部业务服务与 Skill，
   *                 仍强制遵守入口硬红线（HTTP/DSH 永远禁止 dreammate_access）及显式 denied* 黑名单。
   * "restricted":   最小权限模式（L1/L3 默认），所有维度按白名单 + fail-closed 判定。
   */
  profile: 'trusted-full' | 'restricted';

  /** 1. MCP 元工具层 */
  allowedMcpTools?: string[];
  deniedMcpTools?: string[];

  /** 2. 只读硬约束（fail-closed） */
  readOnly?: boolean;

  /** 3. 节点 / 服务 / 方法层 */
  allowedNodes?: string[];              // restricted 默认 ["localhost"]；支持 "*"
  allowedServices?: string[];           // service_id 白名单
  deniedServices?: string[];            // 显式黑名单（优先级高于 allow，便于后续收紧外部客户端服务权限）
  allowedMethods?: string[];            // 格式 "<service_id>:<method>" 或 "<service_id>:*"
  deniedMethods?: string[];

  /** 4. Skill 层（对齐总仓 SSOT） */
  skillScope?: TokenSkillScope;
}
```

### 3.3 鉴权错误码契约（防缓存静默绕过吊销）

数据面与 `/mcp` 返回 `401` / `403` 时必须在响应体（HTTP JSON 的 `error_code` 字段，以及 MCP JSON-RPC `error.data.code`）明确区分以下错误码：

| HTTP 状态 | `error_code` | 语义 | 客户端 / DSH 插件行为要求 |
| --- | --- | --- | --- |
| `401` | `TOKEN_MISSING` | strict 模式下未携带 Bearer Token | 报错提示未认证 |
| `401` | `TOKEN_INVALID` | Token 格式非法、哈希不匹配或错用 `dmi_` 调数据面 | 清本地缓存并报错 |
| `401` | `TOKEN_EXPIRED` | Token 已超过 `expires_at` | L2/合法长会话可按策略走受控续签；L3 已过期直接失败 |
| `401` | `TOKEN_REVOKED` | Token 已被主动吊销（角色禁用、会话归档、任务终结等） | **必须立即清本地缓存并直接报错，严禁静默自动重新 `issue` 绕过吊销** |
| `403` | `SCOPE_DENIED` | Token 有效但目标工具/节点/服务/方法/Skill 超出 Scope 或违反 `readOnly` | 拒绝执行并记录审计 |

### 3.4 硬鉴权判定规则（Deny 优先 + Fail-Closed）

1. **优先级铁律**：入口硬红线（HTTP/DSH 永远禁用 `dreammate_access`） > Token 有效性（未过期、未吊销） > 显式 `denied*` > `readOnly` 约束 > `profile` / `allowed*` 白名单。
2. **`readOnly: true` 的 Fail-Closed 规则**：
   - 自动拒绝 `dreammate_manage_service`、`dreammate_download_skill`，以及所有 HTTP 写管理路由（`POST/DELETE /services*`、`/mcp/sources*`、`/skills/sources*`）；
   - 调用 `dreammate_invoke` 或 `POST /services/:id/invoke` 时，仅当目标方法满足以下任一条件才放行，否则默认 **403 (`SCOPE_DENIED`)**：
     1. 服务契约中该方法显式声明了 `readOnly: true`；
     2. 该方法精确命中 `allowedMethods` 白名单（如 `a2a-gateway:execution_get`）。
3. **四点一致过滤（可见性 = 可执行性）**：
   - `tools/list`：按 `allowedMcpTools` / `deniedMcpTools` / `readOnly` 裁剪；
   - `dreammate_search_tools` / `dreammate_list_services` / `dreammate_list_capabilities` / `GET /services`：仅返回当前 Scope 允许访问的节点、服务与方法；
   - `dreammate_inspect` / `dreammate_invoke` / `POST /services/:id/invoke` / `POST /services/:id/start|stop`：执行期强制再校验（防跳过搜索直调）；
   - `dreammate_search_skills` / `dreammate_read_skill` / `dreammate_download_skill` / `GET /skills*`：按 `skillScope`（其中 `project` 域以可变 `allowedProjectRoots` 为准）同步过滤与硬拦截；`hintSkillIds` 若不在合法边界内直接忽略。
4. **`:36908` 数据面与 `/mcp` 统一口径（堵死 HTTP 绕过）**：
   - 除 `GET /health`（最小存活探针，不暴露敏感详情）外，`:36908` 所有数据面与管理面路由（`/mcp`、`/services*`、`/nodes`、`/device`、`/manifest`、`/skills*`、`/mcp/sources*`）全部接入同一鉴权中间件与 Scope 判定器。
   - **跨节点调用**：本机 `dreammate-node` 先按当前 Token 的 `allowedNodes` 与业务 Scope 完成第一道硬拦截；放行后经 Tailnet 互信代调远端节点，**不把本机 `dms_`/`dmt_` 原文透传给远端**，仅透传只读审计头与 `X-DreamMate-Trace-Id`。

### 3.5 `dreammate-skill-manager` 元数据补齐项（本仓同步改造）

核对 [packages/skill-manager/src/discovery.ts](../packages/skill-manager/src/discovery.ts) 与 [src/skill-catalog.ts](../src/skill-catalog.ts)，Phase B-1 同步补齐 3 项摘要字段：
1. **三级可见域对齐**：保留兼容原 `scope: 'user' | 'system' | 'project'`，并建立规范映射 `visibilityScope`：
   - `project` → `'project'`
   - `user`（含 `~/.1agents/skill-manager/shared` 等用户共享目录）→ `'shared'`
   - `system`（内建/系统目录）→ `'global'`
2. **项目归属字段**：`project` 级 Skill 摘要补出 `project_root`（规范化 realpath），供判定器校验 `scope.skillScope.allowedProjectRoots`，隔离不同项目的私有 Skill。
3. **标签字段**：扫描 `SKILL.md` frontmatter 时提取可选 `tags?: string[]` 透出到 `SkillSummary`（上限 16 个、单 tag ≤ 64 字符），供 `allowedSkillTags` 过滤。

---

## 4. 控制面（`:36910`）HTTP API 契约

- **监听边界**：仍严格仅监听 `127.0.0.1:36910`（拒绝 `Origin`、拒绝转发头）。
- **硬鉴权**：所有 `/auth/*` 与既有 `/access*` 路由统一强制校验 `Authorization: Bearer dmi_<...>`（无有效 `dmi_` 返回 `401`），彻底堵死带 `bash` 的 Worker 自签 Token。
- **所有响应头**：强制 `Cache-Control: no-store`；除签发与轮换的当次成功响应外，任何查询接口**永不返回明文 Token**。

| 方法与路径 | 用途 | 请求体核心字段 | 响应核心字段 |
| --- | --- | --- | --- |
| `POST /auth/tokens` | 签发 `dmc_` / `dms_` / `dmt_` | `{ tokenType, claims, scope, ttlSec?, label? }` | `201`: `{ token, jti, token_hint, tokenType, claims, scope, created_at, expires_at }` |
| `GET /auth/tokens` | 查询 Token 列表（按 `tokenType`/`clientId`/`sessionId`/`jobId`/`includeRevoked` 过滤） | Query params | `200`: `{ items: TokenRecord[] }`（无明文） |
| `GET /auth/tokens/:jti` | 查询单个 Token 详情 | — | `200`: `TokenRecord`（无明文） |
| `PATCH /auth/tokens/:jti/scope` | **原地热更新 Scope**（零重连 MCP） | `{ scope }` | `200`: `TokenRecord` |
| `POST /auth/tokens/:jti/renew` | 延长活跃 `dmt_`（或带 TTL 的 `dms_`）有效期（受硬上限 `created_at + 86400s` 约束） | `{ extendSec? }`（默认 7200） | `200`: `{ jti, expires_at }` |
| `POST /auth/tokens/:jti/rotate` | 轮换 `dmc_`/`dms_` 明文（旧密文立即失效，保留 `jti`/`claims`/`scope`） | `{ graceSec? }`（默认 0） | `200`: `{ token, jti, token_hint, rotated_at }` |
| `DELETE /auth/tokens/:jti` | 秒级吊销单个 Token（幂等） | `{ reason? }` | `200`: `{ jti, revoked: true, revoked_at }` |
| `POST /auth/tokens/revoke-by-session` | 按 `sessionId` 批量吊销（幂等） | `{ sessionId, reason? }` | `200`: `{ revokedCount, jtis }` |
| `POST /auth/tokens/revoke-by-job` | 按 `jobId` 批量吊销 L3 Worker Token（幂等） | `{ jobId, reason? }` | `200`: `{ revokedCount, jtis }` |
| `GET /auth/mode` | 查询当前鉴权模式及审计统计 | — | `200`: `{ mode: 'audit' \| 'strict', legacyUnauthSummary: [...] }` |
| `PATCH /auth/mode` | 切换灰度模式 | `{ mode: 'audit' \| 'strict' }` | `200`: `{ mode, updated_at }` |
| `GET /auth/audit` | 只读查询近期审计事件（供 `1ACP` Telemetry / CLI 按 `traceId` / `sessionId` / `jobId` 拉取） | Query: `traceId?`, `sessionId?`, `jobId?`, `limit?`, `since?` | `200`: `{ items: AuditEvent[] }` |

> **安全约束**：对 `dmt_`（Task Token）执行 `PATCH /auth/tokens/:jti/scope` 时，控制面校验只允许「收窄」或相等（禁止把 `readOnly: true` 改成 `false`，禁止扩展 `allowedServices`/`allowedNodes` 超过原边界）。`execution_continue` 续派时允许为同一 `jobId` 签发带新 `attemptId` 的新 `dmt_`。

---

## 5. 自动分发、零手工运维与三方集成契约

### 5.1 根凭据自举（0 手动）
- `dreammate-node` 首次启动时，若 `~/.1agents/auth/issuer.token` 不存在，自动创建 `~/.1agents/auth/`（`0700`）并生成 `dmi_` 写入 `issuer.token`（`0600`），状态文件仅保存其哈希。
- 本机宿主机内仅 `dreammate-node` DSH 插件、运维 CLI（以及独立 `a2a-gateway` 终态吊销兜底）自动读取 `~/.1agents/auth/issuer.token`（支持 `DREAMMATE_ISSUER_TOKEN` 覆盖），**DSH 进程内单点持密，不向 `dsh-superagent` 或 `1ACP` DSH 插件扩散 `dmi_`**。

### 5.2 DSH 进程内单点服务：`dreammateSessionAuth`（Cordis）

`dreammate-node` DSH 插件（[packages/dsh-plugin/src/index.js](../packages/dsh-plugin/src/index.js)）向 Cordis 注册 `dreammateSessionAuth` 服务，供 `dsh-superagent` 与 `1ACP` DSH 插件共同消费：

```typescript
export interface DreammateSessionAuthService {
  /**
   * 幂等 upsert：若该 sessionId 已有活跃 dms_，直接复用现有 jti 并原地刷新最新 scope（不换 token、不报错）；
   * 若不存在活跃 dms_（且未被显式吊销封禁），签发新 dms_ 并缓存。
   */
  ensureSessionToken(input: {
    sessionId: string;
    originSessionId?: string;
    roleLayer: 'L1' | 'L2';
    roleId?: string;
    superagentId?: string;
    projectRoot?: string;
    scope: TokenScope;
  }): Promise<{ jti: string; created: boolean }>;

  /** 若该 sessionId 尚未建账，静默 no-op 并返回 { updated: false }（不抛错）。 */
  updateScope(sessionId: string, scope: TokenScope): Promise<{ updated: boolean; jti?: string }>;

  /** 幂等按 sessionId 吊销并清理本地缓存。 */
  revokeSession(sessionId: string, reason?: string): Promise<{ revokedCount: number }>;

  /** 幂等按 jobId 吊销 L3 dmt_（供 1ACP 在任务终态调用）。 */
  revokeJob(jobId: string, reason?: string): Promise<{ revokedCount: number }>;
}
```

#### 双轨创建与重载安全语义
1. **L1 常驻角色（主动预注册，零首次调用窗口期）**：
   - `dsh-superagent` 在 `decorateSession` 以及 `ctx.inject(['dreammateSessionAuth'])` 服务就绪时，主动为全部活跃 L1 角色批量调用 `ensureSessionToken`；
   - 面板热改 `packs` / `directory` 时调 `updateScope`（换 `directory` 更新 `scope.skillScope.allowedProjectRoots`）；
   - 角色禁用 / `demote` / `promoteSuperagent` 归档源会话时调 `revokeSession`。
   - **插件重载安全**：`dsh-superagent` 卸载或重载时仅解绑本地监听，**绝不误吊销**持久化在 `dreammate-node` 里的活跃 `dms_`。
2. **L2 非托管 DSH `standard` 会话（按需懒创建）**：
   - `packages/dsh-plugin` 废除进程级共享无身份 `InMemoryTransport`；
   - 在 `ctx.tools` 的 `execute(args, exec)` 中读取不可伪造的 `exec.agent?.id`（`SessionId`）与 `exec.agent?.session?.header`（含 `cwd` / `agentPreset` / `origin` / `parentSession`）；
   - 若该 `sessionId` 未预注册，首次调用按最小默认 Scope 懒签发 `dms_`（自动把 `header.cwd` 写入 `scope.skillScope.allowedProjectRoots`）；
   - 遇到 `:36908` 返回 `401 TOKEN_REVOKED` 时，立即清缓存并直接报错，**严禁静默重新签发**。

### 5.3 `1ACP` 外部 ACP 会话与 L3 Worker 注入契约

1. **扩展 `AcpMcpSessionContext`（向后兼容，`1ACP` 侧实现）**：
   `1ACP` 在 `adapter.ts` 调用 `oneagentsAcpMcp` 的 `resolve(context)` 时，在既有上下文上增加可选只读字段 `execution`：
   ```typescript
   export interface AcpMcpExecutionContext {
     readonly originSessionId?: string;
     readonly jobId?: string;
     readonly attemptId?: string;
     readonly traceId?: string;
     readonly roleLayer?: 'L1' | 'L2' | 'L3';
     readonly roleId?: string;
     readonly sandboxMode?: 'read-only';
     readonly projectRoot?: string;
     /** 可选：上游按原子任务/能力包翻译好的标准 Scope；省略时由插件按安全默认策略生成 */
     readonly scope?: TokenScope;
   }
   ```
2. **单点签发与全传输自动注入（`dreammate-node` 插件实现）**：
   - `dreammate-node` 插件的 `oneagentsAcpMcp.resolve(context)` 收到 `context` 后单点持 `dmi_` 调 `:36910` 签发：
     - 存在 `execution.jobId`（L3 Worker）→ 签发 `dmt_`（默认 TTL 7200s；`sandboxMode === 'read-only'` 时**强制并入 `readOnly: true`，不可被放宽**；锁定 `lockedTraceId = execution.traceId` 与 `attemptId`）；
     - 否则（L1/L2 外部 ACP 会话）→ 签发或复用 `dms_`。
   - 返回的 `McpServer` 描述自动携带凭据：
     - **HTTP MCP**（agy / Claude / Codex 等）：`headers: [{ name: 'Authorization', value: 'Bearer <token>' }]`；
     - **stdio MCP** 兜底：`env: [{ name: 'DREAMMATE_MCP_TOKEN', value: '<token>' }]`（`acp-mcp-stdio.js` 自动带到 `:36908`）；
     - **Pi（`pi-acp`）会话**：`1ACP` 既有 `writePiMcpBridgeDescriptor` 已自动把 `spec.headers` 写入 `~/.1agents/pi-mcp-bridge/<hash>.json`，**Pi 链路零改动自动生效**。
3. **L3 终态吊销与续派**：
   - 任务进入 `completed` / `failed` / `canceled` 时，`1ACP` DSH 插件调用 `dreammateSessionAuth.revokeJob(jobId, reason)`（独立 `a2a-gateway` 进程按需走 `:36910/auth/tokens/revoke-by-job` 兜底）；
   - `execution_continue` 续派或长耗时任务可为同 `jobId` 签发带新 `attemptId` 的新 `dmt_`，或调 `POST /auth/tokens/:jti/renew`（受 24h 硬上限约束）。

### 5.4 独立客户端与外部 MCP 客户端（一键自动化）
- **本机独立客户端一键铺齐**：
  - `dreammate-node auth sync-clients [--dry-run] [--clients codex,claude,antigravity,pi]`
  - 自动探测本机已装客户端配置（`~/.codex/config.toml`、`~/.claude.json`、`~/.gemini/config/mcp_config.json`、`~/.pi/agent/mcp.json`），为每个客户端签发独立 `dmc_`（默认 `profile: "trusted-full"`），自动备份并幂等写入 HTTP `Authorization` 头。
- **外部 MCP 客户端一键签发**：
  - `dreammate-node auth create-client <clientId> --external [--profile trusted-full|restricted] [--label "..."]`
  - 在本机一键生成专属 `dmc_`（明文仅展示一次），供外部客户端配置进其 MCP client 的 Bearer header；后续随时 `dreammate-node auth scope <jti> ...` 收紧服务黑白名单，或 `dreammate-node auth revoke <jti>` 秒级吊销。
- **`dreammate-node` CLI / stdio 自动取证**：
  - 优先读 `DREAMMATE_MCP_TOKEN`；未设时自动加载 `~/.1agents/auth/clients/cli.token`（不存在且本机有 `dmi_` 时首次运行自动申请 `0600` 缓存）。

---

## 6. `traceId` 归因与只读审计日志契约

### 6.1 请求头约定
- `Authorization: Bearer <dmc_|dms_|dmt_>`（strict 模式缺失返回 `401 TOKEN_MISSING`）
- `X-DreamMate-Trace-Id: <traceId>`（可选，ASCII 1..128 字符）
  - **`dmt_`（L3 Task Token）**：强制使用 Token 内 `claims.lockedTraceId`；若请求头传入不同值，**强制覆盖回 `lockedTraceId` 并记录 `traceOverrideIgnored: true`**（不误伤 403，且 100% 防伪造/栽赃）；
  - **`dms_`（L1/L2 Session Token） & `dmc_`（Client Token）**：优先采纳请求头 `X-DreamMate-Trace-Id`，未传回退 `claims.lockedTraceId`，仍无则由网关生成 `dmtr_<uuid>`。

### 6.2 审计事件 Schema（JSONL，供 `1ACP` Telemetry 只读拉取）
`dreammate-node` 每次工具/数据面鉴权与执行追加一条结构化审计记录至滚动日志 `~/.1agents/auth/audit.jsonl`（同时提供 `:36910` 的只读 `GET /auth/audit` 查询），**不主动向 `1ACP` 推送 webhook**，绝不记录 Token 明文或敏感入参正文：

```json
{
  "ts": "2026-12-17T05:10:00.123Z",
  "event": "mcp_tool_call",
  "jti": "tok_01J...",
  "tokenType": "task",
  "clientId": null,
  "sessionId": "session-...",
  "originSessionId": "session-...",
  "jobId": "job-...",
  "attemptId": "attempt-1",
  "roleId": "worker-backend",
  "roleLayer": "L3",
  "traceId": "trace-...",
  "traceOverrideIgnored": false,
  "transport": "mcp-http",
  "tool": "dreammate_invoke",
  "node": "localhost",
  "serviceId": "a2a-gateway",
  "method": "execution_get",
  "skillId": null,
  "decision": "allow",
  "denyReason": null,
  "authMode": "strict",
  "latencyMs": 14
}
```

---

## 7. Phase B-2 后半段预留契约（`dreammate-node` ↔ Backend Service 运行层）

为避免 B-1 与 B-2 返工，本阶段在 `dreammate-node` 转发层与 `@1agents/dreammate-node/client` SDK 预留以下契约位（B-2 正式启用）：

1. **下游调用转发头**：
   - `X-DreamMate-Trace-Id`：B-1 即开始向下游 HTTP 服务透传，先跑通全链路追踪；
   - `X-DreamMate-Caller-Session` / `X-DreamMate-Caller-Role`：只读审计透传（下游不得仅凭未签名头做权限决策）；
   - `Authorization: Bearer <Derived-Capability-Lease>` + `X-DreamMate-Lease-Id`：B-2 启用，由 `dreammate-node` 签发短期派生租约，下游高敏 HTTP 服务（先从 `dreammate-skill-manager`、`a2a-gateway` 起）通过 SDK 的 `verifyDreamMateRequest()` 一行中间件验签，拒绝无网关租约的本机直连。
2. **服务注册侧**：
   - 沿用 [security-architecture.md](security-architecture.md) §4，在 B-2 通过 UDS + 内核进程鉴真 / Service Registration Token 保护 `POST /services`，由 SDK 的 `reportAndHoldRegistration()` 全自动托管注册与静默续租。

---

## 8. 灰度迁移、回滚与三方实施分工

### 8.1 两阶段灰度与秒级回滚
1. **Stage 1（`mode: "audit"` 审计混合模式，上线默认）**：
   - 携带有效 Token 的请求：**立即强制执行完整 Scope 过滤、硬鉴权与 `traceId` 归因**；
   - 携带无效/过期/已吊销 Token 的请求：**立即拒绝 `401`**（区分错误码）；
   - 未携带 Token 的本机回环旧请求：暂时放行，写入 `decision: "allow_legacy_unauth"` 并按 `User-Agent`/路径汇总至 `dreammate-node auth status`。
2. **Stage 2（`mode: "strict"` 严格强制模式）**：
   - DSH 插件、`1ACP`、本机独立客户端均完成自动同步且未持证计数归零后，执行 `dreammate-node auth mode strict` 切换；此后 `POST /mcp` 与 `:36908` 数据面（除 `GET /health`）无有效 Token 一律 `401 TOKEN_MISSING`。
3. **秒级回滚**：紧急情况下执行 `dreammate-node auth mode audit` 即可回退至混合兼容模式，无需重启客户端或回退包版本。

### 8.2 三方开发分支并行分工
- **`dreammate-node`（本仓）**：
  1. `:36910` 控制面 `dmi_` 自举鉴权 + `/auth/*` 全套 API + `tokens.json` 持久化 + `audit.jsonl` / `GET /auth/audit`；
  2. `:36908` 数据面 + `POST /mcp` 统一鉴权中间件、401/403 精细错误码与 Scope 判定器（`readOnly` fail-closed + 三层过滤）；
  3. `packages/skill-manager` 补齐 `visibilityScope` / `project_root` / `tags`；
  4. `packages/dsh-plugin` 改造 `ctx.tools`（按 `exec.agent.id` 懒签发 + `TOKEN_REVOKED` 防绕过）、暴露 Cordis `dreammateSessionAuth`、适配 `oneagentsAcpMcp.resolve(ctx)` 注入；
  5. CLI `dreammate-node auth` 子命令（`sync-clients` / `create-client --external` / `mode` / `status` / `scope` / `revoke` / `rotate`）。
- **`1ACP`**：
  1. 扩展 `AcpMcpSessionContext.execution`（含 `originSessionId` / `jobId` / `attemptId` / `traceId` / `roleLayer` / `roleId` / `sandboxMode` / `projectRoot` / `scope?`）；
  2. 任务终态调用 `dreammateSessionAuth.revokeJob(jobId)`（及独立 `a2a-gateway` 兜底），支持 `execution_continue` 续签/续期；
  3. Telemetry 按需只读消费 `audit.jsonl` / `GET /auth/audit` 并入 `/traces/:traceId` 与 `/sessions/:id/timeline`。
- **`dsh-superagent`**：
  1. 通过 `ctx.inject(['dreammateSessionAuth'])` 在 `decorateSession` 与服务就绪时为 L1 常驻角色主动 `ensureSessionToken`；
  2. 面板热改 `packs` / `directory` 时调 `updateScope`（刷新 `allowedProjectRoots`）；角色禁用 / `demote` / `promote` 归档源会话时调 `revokeSession`；
  3. 按角色能力包将 `dreammate_*` 纳入 L1 工具面并负责 `CapabilityPack[] → TokenScope` 翻译。
