/**
 * Phase B 统一 Scope 判定器与 traceId 解析器（v1.0 契约 §3.4 / §6.1）。
 *
 * 判定优先级铁律：
 *   入口硬红线（HTTP/DSH 永远禁用 dreammate_access）
 *   > Token 有效性（由 auth-store.verifyDataToken 负责）
 *   > 显式 denied*
 *   > readOnly 约束（fail-closed）
 *   > profile / allowed* 白名单。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  isSkillVisibilityScope,
  matchesAnyScopePattern,
  type AuthMode,
  type AuthErrorCode,
  type SkillVisibilityScope,
  type TokenRecord,
  type TokenScope,
  type TokenSkillScope,
} from './auth-types.js';

export interface PolicyDecision {
  allow: boolean;
  errorCode?: AuthErrorCode;
  reason?: string;
}

/**
 * Phase B-1 默认治理黑名单：普通 Agent 经 dreammate-node 直调底层派单接口默认封禁。
 * 供 WP-4 DSH 插件与上游策略翻译成 `scope.deniedMethods` 默认项复用。
 */
export const DEFAULT_AGENT_DENIED_METHODS = [
  'a2a-gateway:execution_submit',
  'a2a-gateway:remote_agent_spawn',
] as const;

/**
 * 统一鉴权中间件按请求产出的鉴权上下文（:36908 HTTP 数据面 / POST /mcp 共用）。
 * - record 为已验证的 TokenRecord；audit 模式无 Token 的本机旧请求 / dmk_ 公网兼容时为 null。
 * - token 是已校验的 Bearer 原文，只用于同机回环内部调用复用，绝不写入审计。
 */
export interface AuthContext {
  record: TokenRecord | null;
  traceId: string;
  traceOverrideIgnored: boolean;
  authMode: AuthMode;
  transport: string;
  /** 已校验的 Bearer 原文；只用在本机回环，远端节点绝不透传。 */
  token?: string;
  /** token=已验证 Token；legacy-unauth=audit 模式无 Token 回环旧请求；public-legacy=dmk_ 公网兼容 */
  kind?: 'token' | 'legacy-unauth' | 'public-legacy';
  /** 生效 Scope（record.scope 的镜像；无 record 的 legacy 放行为 trusted-full）。 */
  scope?: TokenScope;
}

/** 取 AuthContext 的生效 Scope（未传 AuthContext 表示旧路径不做 Scope 过滤）。 */
export function authContextScope(context: AuthContext | null | undefined): TokenScope | undefined {
  if (!context) return undefined;
  return context.scope ?? context.record?.scope;
}

function isLocalNodeAlias(node: string): boolean {
  const value = node.toLowerCase();
  return value === 'local' || value === 'localhost' || value === '127.0.0.1' || value === '::1';
}

/** 节点维度 allowedNodes 白名单判定（restricted 默认 ["localhost"]，支持 "*"）。 */
export function evaluateNodeAccess(scope: TokenScope, node: string | null | undefined): PolicyDecision {
  const allowedNodes = scope.allowedNodes ?? (scope.profile === 'restricted' ? ['localhost'] : undefined);
  if (allowedNodes === undefined) return allow();
  const candidate = typeof node === 'string' && node ? node : 'localhost';
  if (matchesAnyScopePattern(allowedNodes, candidate)) return allow();
  if (isLocalNodeAlias(candidate)
    && allowedNodes.some(pattern => pattern === 'localhost' || pattern === '127.0.0.1' || pattern === '*')) {
    return allow();
  }
  return deny(`节点 ${candidate} 不在 allowedNodes 白名单`);
}

/** 服务契约里方法是否显式声明 `readOnly: true`（readOnly Scope 下唯一自动放行依据）。 */
export function isMethodDescriptorReadOnly(descriptor: unknown): boolean {
  return Boolean(descriptor && typeof descriptor === 'object'
    && (descriptor as { readOnly?: unknown }).readOnly === true);
}

function allow(): PolicyDecision {
  return { allow: true };
}

function deny(reason: string, errorCode: AuthErrorCode = 'SCOPE_DENIED'): PolicyDecision {
  return { allow: false, errorCode, reason };
}

// ---------------------------------------------------------------------------
// 入口硬红线 / readOnly
// ---------------------------------------------------------------------------

/** HTTP/DSH 入口永远禁用的本机管理工具。 */
export const HARD_DENIED_MCP_TOOLS: readonly string[] = ['dreammate_access'];
/** readOnly: true 时自动拒绝的工具（fail-closed）。 */
export const READ_ONLY_DENIED_MCP_TOOLS: readonly string[] = [
  'dreammate_manage_service',
  'dreammate_download_skill',
];
/** readOnly: true 时自动拒绝的写管理动作。 */
export const READ_ONLY_DENIED_SERVICE_ACTIONS: readonly string[] = [
  'start', 'stop', 'manage', 'write', 'create', 'delete',
];

function isLocalStdioTransport(transport: string | undefined): boolean {
  if (!transport) return false;
  const value = transport.toLowerCase();
  return value === 'stdio' || value === 'local-stdio' || value === 'mcp-stdio';
}

/** 入口硬红线：HTTP / DSH（以及未声明为本地 stdio 的入口）永远禁用 dreammate_access。 */
export function isHardDeniedMcpTool(tool: string, transport?: string): boolean {
  if (!HARD_DENIED_MCP_TOOLS.includes(tool)) return false;
  return !isLocalStdioTransport(transport);
}

// ---------------------------------------------------------------------------
// evaluateMcpTool —— MCP 元工具层
// ---------------------------------------------------------------------------

export interface EvaluateMcpToolInput {
  scope: TokenScope;
  tool: string;
  /** 'stdio' 仅本地入口；'http' / 'dsh' 命中入口硬红线。不传按最严（非 stdio）处理。 */
  transport?: string;
}

export function evaluateMcpTool(input: EvaluateMcpToolInput): PolicyDecision {
  const { scope, tool, transport } = input;
  if (isHardDeniedMcpTool(tool, transport)) {
    return deny('入口硬红线：HTTP/DSH 入口永远禁用 dreammate_access');
  }
  if (matchesAnyScopePattern(scope.deniedMcpTools, tool)) {
    return deny(`工具 ${tool} 在 deniedMcpTools 黑名单中`);
  }
  if (scope.readOnly === true && READ_ONLY_DENIED_MCP_TOOLS.includes(tool)) {
    return deny(`readOnly 模式禁止调用 ${tool}`);
  }
  const whitelist = scope.allowedMcpTools;
  if (whitelist !== undefined && whitelist.length > 0) {
    if (!matchesAnyScopePattern(whitelist, tool)) {
      return deny(`工具 ${tool} 不在 allowedMcpTools 白名单`);
    }
  } else if (scope.profile === 'restricted') {
    return deny('restricted 未配置 allowedMcpTools，按 fail-closed 拒绝');
  }
  return allow();
}

// ---------------------------------------------------------------------------
// evaluateServiceAccess —— 节点 / 服务层
// ---------------------------------------------------------------------------

export interface EvaluateServiceAccessInput {
  scope: TokenScope;
  serviceId?: string;
  node?: string;
  /** 写管理动作在 readOnly 下被拒（start / stop / manage 等）。 */
  action?: string;
}

function isNodeAllowed(scope: TokenScope, node: string): boolean {
  const allowedNodes = scope.allowedNodes ?? (scope.profile === 'restricted' ? ['localhost'] : undefined);
  if (allowedNodes === undefined) return true;
  return matchesAnyScopePattern(allowedNodes, node);
}

export function evaluateServiceAccess(input: EvaluateServiceAccessInput): PolicyDecision {
  const { scope, serviceId, node, action } = input;
  if (serviceId && matchesAnyScopePattern(scope.deniedServices, serviceId)) {
    return deny(`服务 ${serviceId} 在 deniedServices 黑名单中`);
  }
  if (node !== undefined && !isNodeAllowed(scope, node)) {
    return deny(`节点 ${node} 不在 allowedNodes 白名单`);
  }
  if (scope.readOnly === true && action !== undefined && READ_ONLY_DENIED_SERVICE_ACTIONS.includes(action)) {
    return deny(`readOnly 模式禁止服务写管理动作 ${action}`);
  }
  const whitelist = scope.allowedServices;
  if (whitelist !== undefined && whitelist.length > 0) {
    if (serviceId === undefined || !matchesAnyScopePattern(whitelist, serviceId)) {
      return deny(`服务 ${serviceId ?? '?'} 不在 allowedServices 白名单`);
    }
  } else if (scope.profile === 'restricted') {
    return deny('restricted 未配置 allowedServices，按 fail-closed 拒绝');
  }
  return allow();
}

// ---------------------------------------------------------------------------
// evaluateMethodInvoke —— 方法层（readOnly 的 fail-closed 核心）
// ---------------------------------------------------------------------------

export interface EvaluateMethodInvokeInput {
  scope: TokenScope;
  serviceId: string;
  method: string;
  /** 服务契约里该方法是否显式声明 readOnly: true。 */
  methodReadOnly?: boolean;
  node?: string;
}

export function evaluateMethodInvoke(input: EvaluateMethodInvokeInput): PolicyDecision {
  const { scope, serviceId, method, methodReadOnly, node } = input;
  const serviceDecision = evaluateServiceAccess({ scope, serviceId, node, action: 'invoke' });
  if (!serviceDecision.allow) return serviceDecision;

  const qualified = `${serviceId}:${method}`;
  if (matchesAnyScopePattern(scope.deniedMethods, qualified) || matchesAnyScopePattern(scope.deniedMethods, method)) {
    return deny(`方法 ${qualified} 在 deniedMethods 黑名单中`);
  }
  const explicitlyAllowed = matchesAnyScopePattern(scope.allowedMethods, qualified);

  if (scope.readOnly === true) {
    // fail-closed：只有服务契约显式 readOnly: true 或精确命中 allowedMethods 才放行。
    if (methodReadOnly === true) return allow();
    // readOnly 白名单只能精确匹配：通配（`svc:*` / `*`）绝不能放行未标注 readOnly 的写方法。
    if (scope.allowedMethods?.includes(qualified) === true) return allow();
    return deny(`readOnly 模式：方法 ${qualified} 未声明 readOnly:true 且未命中 allowedMethods`);
  }
  if (scope.allowedMethods !== undefined && scope.allowedMethods.length > 0) {
    if (!explicitlyAllowed) return deny(`方法 ${qualified} 不在 allowedMethods 白名单`);
  } else if (scope.profile === 'restricted') {
    return deny('restricted 未配置 allowedMethods，按 fail-closed 拒绝');
  }
  return allow();
}

// ---------------------------------------------------------------------------
// evaluateSkillAccess —— Skill 层（project 域以 allowedProjectRoots 为权威）
// ---------------------------------------------------------------------------

export interface SkillAccessTarget {
  skillId?: string;
  id?: string;
  visibilityScope?: SkillVisibilityScope;
  /** 兼容旧 SkillSummary.scope：project → project；user → shared；system → global。 */
  scope?: 'user' | 'system' | 'project';
  projectRoot?: string | null;
  project_root?: string | null;
  tags?: readonly string[];
  sourceId?: string | null;
  source_id?: string | null;
}

export interface EvaluateSkillAccessInput {
  scope: TokenScope;
  skill: SkillAccessTarget;
  action?: 'search' | 'read' | 'download';
}

function visibilityOf(skill: SkillAccessTarget): SkillVisibilityScope | undefined {
  if (skill.visibilityScope !== undefined && isSkillVisibilityScope(skill.visibilityScope)) return skill.visibilityScope;
  if (skill.scope === 'project') return 'project';
  if (skill.scope === 'user') return 'shared';
  if (skill.scope === 'system') return 'global';
  return undefined;
}

function skillIdOf(skill: SkillAccessTarget): string {
  return skill.skillId ?? skill.id ?? '';
}

function sourceIdOf(skill: SkillAccessTarget): string | null {
  return skill.sourceId ?? skill.source_id ?? null;
}

/** realpath 优先：存在的路径走 realpathSync.native，防 symlink 逃逸；不存在的部分回退 path.resolve。 */
export function realpathOrResolve(target: string): string {
  let current = path.resolve(target);
  const tail: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(target);
      tail.push(path.basename(current));
      current = parent;
    }
  }
}

/** 严格路径前缀边界：`/a/b` 不能覆盖 `/a/bc`，`..` 与 symlink 逃逸都被拒。 */
export function isPathWithinRoot(root: string, candidate: string): boolean {
  if (typeof root !== 'string' || !root || typeof candidate !== 'string' || !candidate) return false;
  if (!path.isAbsolute(root) || !path.isAbsolute(candidate)) return false;
  const resolvedRoot = realpathOrResolve(root);
  const resolvedCandidate = realpathOrResolve(candidate);
  const relative = path.relative(resolvedRoot, resolvedCandidate);
  if (relative === '') return true;
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function evaluateSkillAccess(input: EvaluateSkillAccessInput): PolicyDecision {
  const { scope, skill, action } = input;
  const skillScope: TokenSkillScope = scope.skillScope ?? {};
  const skillId = skillIdOf(skill);
  const visibility = visibilityOf(skill);

  if (skillId && matchesAnyScopePattern(skillScope.deniedSkillIds, skillId)) {
    return deny(`Skill ${skillId} 在 deniedSkillIds 黑名单中`);
  }

  // 未知可见域：restricted 必须 fail-closed，绝不能默认当作 'global' 放行。
  if (visibility === undefined && scope.profile === 'restricted') {
    return deny(`Skill ${skillId || '(unknown)'} 未声明合法 visibilityScope/scope，按 fail-closed 拒绝`);
  }
  const effectiveVisibility: SkillVisibilityScope = visibility ?? 'global';
  const allowedScopes = skillScope.allowedScopes
    ?? (scope.profile === 'trusted-full' ? ['project', 'shared', 'global'] : ['global', 'shared']);
  if (!allowedScopes.includes(effectiveVisibility)) {
    return deny(`Skill 可见域 ${effectiveVisibility} 不在 allowedScopes 中`);
  }

  if (effectiveVisibility === 'project') {
    // 始终以可变 scope.skillScope.allowedProjectRoots 为判定权威（不认 claims.projectRoot）。
    const roots = skillScope.allowedProjectRoots ?? [];
    const projectRoot = skill.projectRoot ?? skill.project_root ?? null;
    if (!projectRoot) return deny('project 级 Skill 缺少 projectRoot，无法证明归属');
    if (roots.length === 0) return deny('project 级 Skill 未配置 allowedProjectRoots，按 fail-closed 拒绝');
    if (!roots.some(root => isPathWithinRoot(root, projectRoot))) {
      return deny(`projectRoot ${projectRoot} 不在 allowedProjectRoots 白名单`);
    }
  }

  if (skillScope.allowedSkillIds !== undefined && skillScope.allowedSkillIds.length > 0) {
    if (!matchesAnyScopePattern(skillScope.allowedSkillIds, skillId)) {
      return deny(`Skill ${skillId} 不在 allowedSkillIds 白名单`);
    }
  }
  if (skillScope.allowedSkillTags !== undefined && skillScope.allowedSkillTags.length > 0) {
    const tags = skill.tags ?? [];
    if (!tags.some(tag => skillScope.allowedSkillTags!.includes(tag))) {
      return deny(`Skill ${skillId} 的 tags 未命中 allowedSkillTags`);
    }
  }
  if (skillScope.allowedSkillSources !== undefined && skillScope.allowedSkillSources.length > 0) {
    const sourceId = sourceIdOf(skill);
    if (!sourceId || !skillScope.allowedSkillSources.includes(sourceId)) {
      return deny(`Skill ${skillId} 的 source 未命中 allowedSkillSources`);
    }
  }
  if (scope.readOnly === true && action === 'download') {
    return deny('readOnly 模式禁止 dreammate_download_skill');
  }
  // hintSkillIds 仅用于排序，绝不作为边界判断依据（见 applySkillHints）。
  return allow();
}

/** 服务附带 Skill（service.skills / metadata.skills）的 Scope 判定：用条目名兜底 skillId。 */
export function evaluateServiceSkillAccess(
  scope: TokenScope,
  name: string,
  definition: unknown,
  action: 'search' | 'read' | 'download' = 'search',
): PolicyDecision {
  const raw = definition && typeof definition === 'object' && !Array.isArray(definition)
    ? definition as Record<string, unknown>
    : {};
  const skillId = typeof raw.skillId === 'string' && raw.skillId ? raw.skillId : name;
  return evaluateSkillAccess({
    scope,
    skill: { ...raw, skillId, id: skillId } as SkillAccessTarget,
    action,
  });
}

/**
 * 按 skillScope 裁剪服务附带 Skill 条目（`service.skills` / `metadata.skills`），
 * 保留原对象形状（数组或 name → descriptor 映射）；未详述 visibilityScope/scope 的条目
 * 在 restricted 下按 evaluateSkillAccess 的 fail-closed 规则被裁掉。
 */
export function filterServiceSkillEntriesForScope(value: unknown, scope: TokenScope): unknown {
  const keep = (name: string, definition: unknown): boolean =>
    evaluateServiceSkillAccess(scope, name, definition, 'search').allow;
  if (Array.isArray(value)) {
    return value.filter(item => {
      const name = item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'
        ? (item as { name: string }).name : '';
      return name ? keep(name, item) : false;
    });
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).filter(([name, definition]) => keep(name, definition)),
    );
  }
  return value;
}

/**
 * 仅对「已经过 evaluateSkillAccess 允许」的集合做排序加权；hint 不在合法边界内的
 * 直接忽略，绝不增加可见项。
 */
export function applySkillHints<T>(
  allowedSkills: readonly T[],
  hintSkillIds: readonly string[] | undefined,
  idOf: (skill: T) => string,
): T[] {
  if (!hintSkillIds || hintSkillIds.length === 0) return [...allowedSkills];
  const hints = new Set(hintSkillIds);
  const hinted = allowedSkills.filter(skill => hints.has(idOf(skill)));
  const rest = allowedSkills.filter(skill => !hints.has(idOf(skill)));
  return [...hinted, ...rest];
}

// ---------------------------------------------------------------------------
// resolveTraceId —— §6.1
// ---------------------------------------------------------------------------

export interface TraceResolution {
  traceId: string;
  traceOverrideIgnored: boolean;
}

export function generateTraceId(): string {
  return `dmtr_${randomUUID()}`;
}

/**
 * - dmt_：强锁 claims.lockedTraceId；请求头不同则强制覆盖回 lockedTraceId 并标记 traceOverrideIgnored。
 * - dms_ / dmc_：优先请求头，回退 claims.lockedTraceId，再无则生成 dmtr_<uuid>。
 */
export function resolveTraceId(
  record: Pick<TokenRecord, 'tokenType' | 'claims'> | { tokenType: TokenRecord['tokenType']; claims?: { lockedTraceId?: string } },
  headerTraceId?: string | null,
): TraceResolution {
  const header = typeof headerTraceId === 'string' && isUsableTraceId(headerTraceId) ? headerTraceId : undefined;
  const locked = record.claims?.lockedTraceId && isUsableTraceId(record.claims.lockedTraceId)
    ? record.claims.lockedTraceId
    : undefined;
  if (record.tokenType === 'task') {
    if (locked) {
      return { traceId: locked, traceOverrideIgnored: Boolean(header && header !== locked) };
    }
    return { traceId: header ?? generateTraceId(), traceOverrideIgnored: false };
  }
  return { traceId: header ?? locked ?? generateTraceId(), traceOverrideIgnored: false };
}

function isUsableTraceId(value: string): boolean {
  if (value.length < 1 || value.length > 128) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return value.trim().length > 0;
}
