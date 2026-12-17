/**
 * Phase B 鉴权与 Token 控制面（v1.0 契约）的公共类型与输入校验/规范化工具。
 *
 * 对齐 docs/phase-b-scoped-token-auth-contract-v1.0.md §2 / §3 / §6。
 * 本模块纯函数、不触碰磁盘，也不做鉴权判定（见 auth-policy.ts / auth-store.ts）。
 */
import { createHash } from 'node:crypto';
import path from 'node:path';

export type TokenType = 'client' | 'session' | 'task';
export type TokenPrefix = 'dmi_' | 'dmc_' | 'dms_' | 'dmt_';
export type SkillVisibilityScope = 'project' | 'shared' | 'global';
export type AuthMode = 'audit' | 'strict';
export type AuthErrorCode = 'TOKEN_MISSING' | 'TOKEN_INVALID' | 'TOKEN_EXPIRED' | 'TOKEN_REVOKED' | 'SCOPE_DENIED';

export const TOKEN_TYPES: readonly TokenType[] = ['client', 'session', 'task'];
export const AUTH_MODES: readonly AuthMode[] = ['audit', 'strict'];
export const SKILL_VISIBILITY_SCOPES: readonly SkillVisibilityScope[] = ['project', 'shared', 'global'];
export const AUTH_ERROR_CODES: readonly AuthErrorCode[] = [
  'TOKEN_MISSING',
  'TOKEN_INVALID',
  'TOKEN_EXPIRED',
  'TOKEN_REVOKED',
  'SCOPE_DENIED',
];

/** 控制面（:36910）根凭据的专用前缀；职责分离：只能访问控制面，绝不能调数据面。 */
export const ISSUER_TOKEN_PREFIX: TokenPrefix = 'dmi_';
export const TOKEN_PREFIX_BY_TYPE: Readonly<Record<TokenType, TokenPrefix>> = {
  client: 'dmc_',
  session: 'dms_',
  task: 'dmt_',
};
export const TOKEN_TYPE_BY_PREFIX: Readonly<Record<string, TokenType | 'issuer'>> = {
  dmi_: 'issuer',
  dmc_: 'client',
  dms_: 'session',
  dmt_: 'task',
};

/** dmt_ 默认 TTL 2h，硬上限 24h（created_at + 86400s）。 */
export const TASK_TOKEN_DEFAULT_TTL_SEC = 7200;
export const TASK_TOKEN_MAX_TTL_SEC = 86400;
/** 所有 token 的续期硬上限：created_at + 86400s。 */
export const TOKEN_RENEW_HARD_CAP_SEC = 86400;
/** dmc_ / dms_ 显式 ttlSec 的宽放上限（30 天），仅防御离谱输入。 */
export const LONG_LIVED_TOKEN_MAX_TTL_SEC = 30 * 86400;

export const DEFAULT_ROLE_LAYERS = ['L1', 'L2', 'L3'] as const;
export const CLIENT_KINDS = ['local-ide', 'local-cli', 'host', 'external'] as const;

/** 错误码 → HTTP 状态（契约 §3.3）。 */
export const AUTH_ERROR_HTTP_STATUS: Readonly<Record<AuthErrorCode, number>> = {
  TOKEN_MISSING: 401,
  TOKEN_INVALID: 401,
  TOKEN_EXPIRED: 401,
  TOKEN_REVOKED: 401,
  SCOPE_DENIED: 403,
};

export function authErrorStatus(code: AuthErrorCode): number {
  return AUTH_ERROR_HTTP_STATUS[code];
}

// ---------------------------------------------------------------------------
// §3.1 不可变身份 Claims
// ---------------------------------------------------------------------------

export interface TokenClaims {
  jti: string;
  tokenType: TokenType;
  /** dmc_ 必填：如 "codex-cli" / "claude-code" / "antigravity" / "ext-partner-a" */
  clientId?: string;
  clientKind?: 'local-ide' | 'local-cli' | 'host' | 'external';
  /** dms_ / dmt_ 必填 */
  sessionId?: string;
  originSessionId?: string;
  /** dmt_ 必填 */
  jobId?: string;
  /** dmt_ 推荐必填：单次执行/返工轮次 ID（便于 Workbench 精确挂账） */
  attemptId?: string;
  roleLayer?: 'L1' | 'L2' | 'L3';
  roleId?: string;
  superagentId?: string;
  /** dmt_ 必填且锁死；dms_ 可选（作为回退默认） */
  lockedTraceId?: string;
  /** 初始签发审计记录（project 级 Skill 判定以可变 scope.skillScope.allowedProjectRoots 为准） */
  projectRoot?: string;
  /** 签发者标识，如 "dsh-plugin" / "1acp" / "local-cli" */
  issuer: string;
}

/** 签发接口接受的 claims 形态：jti / tokenType 可由 store 自动补齐。 */
export type TokenClaimsInput = Omit<TokenClaims, 'jti' | 'tokenType' | 'issuer'> & {
  jti?: string;
  tokenType?: TokenType;
  issuer?: string;
};

// ---------------------------------------------------------------------------
// §3.2 可变权限 Scope
// ---------------------------------------------------------------------------

export interface TokenSkillScope {
  /** 允许访问的 Skill 三级可见域；trusted-full 省略时全放行，restricted 省略时默认仅 ['global', 'shared'] */
  allowedScopes?: SkillVisibilityScope[];
  /** 允许读取 project 级 Skill 的项目根路径白名单（始终以此可变字段作为判定权威） */
  allowedProjectRoots?: string[];
  /** 精确或前缀通配（如 "skills-xxx:*"） */
  allowedSkillIds?: string[];
  deniedSkillIds?: string[];
  allowedSkillTags?: string[];
  /** source_id 白名单 */
  allowedSkillSources?: string[];
  /** 1-3 条可选推荐提示：仅用于搜索排序加权或上下文透出，严禁突破硬边界 */
  hintSkillIds?: string[];
}

export interface TokenScope {
  /**
   * "trusted-full": 宽放预设（初期独立客户端/外部客户端），放行全部业务服务与 Skill，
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
  allowedNodes?: string[];
  allowedServices?: string[];
  deniedServices?: string[];
  allowedMethods?: string[];
  deniedMethods?: string[];

  /** 4. Skill 层（对齐总仓 SSOT） */
  skillScope?: TokenSkillScope;
}

export interface TokenRecord {
  jti: string;
  tokenType: TokenType;
  /** SHA-256(token) 十六进制；绝不落盘明文 */
  token_hash: string;
  /** 仅用于展示的掩码（前缀 + 尾 4 位），不能反推明文 */
  token_hint: string;
  claims: TokenClaims;
  scope: TokenScope;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  revoked_reason?: string | null;
  rotated_at?: string | null;
  label?: string | null;
  last_used_at?: string | null;
  /** 可变元数据（例如 ensureSessionToken 原地刷新 scope 的时间）。 */
  updated_at?: string | null;
  /** rotateToken(graceSec>0) 的旧密文宽限窗口，默认不存在。 */
  previous_token_hash?: string | null;
  previous_token_valid_until?: string | null;
}

// ---------------------------------------------------------------------------
// §6.2 只读审计事件
// ---------------------------------------------------------------------------

export type AuditDecision = 'allow' | 'deny' | 'allow_legacy_unauth';

export interface AuditEvent {
  ts: string;
  event: string;
  jti: string | null;
  tokenType: TokenType | null;
  clientId: string | null;
  sessionId: string | null;
  originSessionId: string | null;
  jobId: string | null;
  attemptId: string | null;
  roleId: string | null;
  roleLayer: 'L1' | 'L2' | 'L3' | null;
  traceId: string | null;
  traceOverrideIgnored: boolean;
  transport: string | null;
  tool: string | null;
  node: string | null;
  serviceId: string | null;
  method: string | null;
  skillId: string | null;
  decision: AuditDecision;
  denyReason: AuthErrorCode | string | null;
  authMode: AuthMode;
  latencyMs: number | null;
}

export type AuditEventInput = Partial<AuditEvent> & { event?: string };

// ---------------------------------------------------------------------------
// 基础守卫
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isTokenType(value: unknown): value is TokenType {
  return value === 'client' || value === 'session' || value === 'task';
}

export function isAuthMode(value: unknown): value is AuthMode {
  return value === 'audit' || value === 'strict';
}

export function isSkillVisibilityScope(value: unknown): value is SkillVisibilityScope {
  return value === 'project' || value === 'shared' || value === 'global';
}

export function isTokenPrefix(value: unknown): value is TokenPrefix {
  return value === 'dmi_' || value === 'dmc_' || value === 'dms_' || value === 'dmt_';
}

export function tokenPrefixForType(tokenType: TokenType): TokenPrefix {
  return TOKEN_PREFIX_BY_TYPE[tokenType];
}

/** 按 token 的显式前缀归类；dmi_ 归为 issuer，其余为数据面三类 token。 */
export function tokenKindOf(token: unknown): TokenType | 'issuer' | undefined {
  if (typeof token !== 'string' || token.length < 5) return undefined;
  return TOKEN_TYPE_BY_PREFIX[token.slice(0, 4)];
}

export function isIssuerToken(token: unknown): boolean {
  return tokenKindOf(token) === 'issuer';
}

export function isDataToken(token: unknown): boolean {
  const kind = tokenKindOf(token);
  return kind === 'client' || kind === 'session' || kind === 'task';
}

/** 前缀 + base64url payload 的最小形态校验（不验证哈希）。 */
export function isValidTokenFormat(token: unknown): boolean {
  if (typeof token !== 'string') return false;
  const kind = tokenKindOf(token);
  if (!kind) return false;
  return /^[A-Za-z0-9_-]{20,}$/.test(token.slice(4));
}

/** X-DreamMate-Trace-Id 约束：ASCII 1..128 字符（不含控制字符）。 */
export function isValidTraceId(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return value.trim().length > 0;
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

/** 展示用掩码：保留前缀与末 4 位，无法反推明文。 */
export function tokenHint(token: string): string {
  if (token.length <= 8) return '****';
  return `${token.slice(0, 4)}…${token.slice(-4)}`;
}

/** 极简 glob：`*` 匹配任意串。用于 allowedMcpTools / allowedMethods / allowedSkillIds 的条目匹配。 */
export function matchesScopePattern(pattern: string, value: string): boolean {
  if (pattern === value) return true;
  if (!pattern.includes('*')) return false;
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(value);
}

export function matchesAnyScopePattern(patterns: readonly string[] | undefined, value: string): boolean {
  if (!patterns) return false;
  return patterns.some(pattern => matchesScopePattern(pattern, value));
}

// ---------------------------------------------------------------------------
// TokenScope 校验 / 规范化
// ---------------------------------------------------------------------------

const STRING_ARRAY_SCOPE_FIELDS = [
  'allowedMcpTools',
  'deniedMcpTools',
  'allowedNodes',
  'allowedServices',
  'deniedServices',
  'allowedMethods',
  'deniedMethods',
] as const;

const STRING_ARRAY_SKILL_FIELDS = [
  'allowedScopes',
  'allowedProjectRoots',
  'allowedSkillIds',
  'deniedSkillIds',
  'allowedSkillTags',
  'allowedSkillSources',
  'hintSkillIds',
] as const;

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

/** 返回空数组表示合法；否则逐条给出中文问题描述。 */
export function validateTokenScope(scope: unknown): string[] {
  if (!isRecord(scope)) return ['scope 必须是对象'];
  const issues: string[] = [];
  if (scope.profile !== 'trusted-full' && scope.profile !== 'restricted') {
    issues.push('scope.profile 必须是 "trusted-full" 或 "restricted"');
  }
  for (const field of STRING_ARRAY_SCOPE_FIELDS) {
    const value = scope[field];
    if (value !== undefined && !isStringArray(value)) issues.push(`scope.${field} 必须是字符串数组`);
  }
  if (scope.readOnly !== undefined && typeof scope.readOnly !== 'boolean') {
    issues.push('scope.readOnly 必须是布尔值');
  }
  const skill = scope.skillScope;
  if (skill !== undefined) {
    if (!isRecord(skill)) issues.push('scope.skillScope 必须是对象');
    else {
      for (const field of STRING_ARRAY_SKILL_FIELDS) {
        const value = skill[field];
        if (value !== undefined && !isStringArray(value)) issues.push(`scope.skillScope.${field} 必须是字符串数组`);
      }
      if (skill.allowedScopes !== undefined && Array.isArray(skill.allowedScopes)) {
        for (const item of skill.allowedScopes) {
          if (!isSkillVisibilityScope(item)) issues.push(`scope.skillScope.allowedScopes 含非法值: ${String(item)}`);
        }
      }
      if (skill.allowedProjectRoots !== undefined && Array.isArray(skill.allowedProjectRoots)) {
        for (const item of skill.allowedProjectRoots) {
          if (typeof item === 'string' && item.includes('\0')) issues.push('scope.skillScope.allowedProjectRoots 含非法路径');
        }
      }
    }
  }
  return issues;
}

function normalizeStringArray(value: readonly string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  return [...new Set(value.map(item => item.trim()).filter(Boolean))];
}

/** 去除数组空白与重复项；不改动字段的授权语义。调用前应已通过 validateTokenScope。 */
export function normalizeTokenScope(scope: TokenScope): TokenScope {
  const normalized: TokenScope = { profile: scope.profile };
  for (const field of STRING_ARRAY_SCOPE_FIELDS) {
    const value = normalizeStringArray(scope[field]);
    if (value !== undefined) normalized[field] = value;
  }
  if (scope.readOnly !== undefined) normalized.readOnly = scope.readOnly;
  if (scope.skillScope !== undefined) {
    const source = scope.skillScope;
    const skill: TokenSkillScope = {};
    for (const field of STRING_ARRAY_SKILL_FIELDS) {
      const value = normalizeStringArray(source[field]);
      if (value !== undefined) (skill as Record<string, unknown>)[field] = value;
    }
    normalized.skillScope = skill;
  }
  return normalized;
}

/** 默认 Scope：client → trusted-full；session/task → restricted。 */
export function defaultTokenScope(tokenType: TokenType): TokenScope {
  if (tokenType === 'client') return { profile: 'trusted-full' };
  return { profile: 'restricted', allowedNodes: ['localhost'] };
}

// ---------------------------------------------------------------------------
// TokenClaims 校验 / 规范化
// ---------------------------------------------------------------------------

const CLAIM_STRING_FIELDS = [
  'clientId',
  'sessionId',
  'originSessionId',
  'jobId',
  'attemptId',
  'roleId',
  'superagentId',
  'lockedTraceId',
  'projectRoot',
  'issuer',
] as const;

/** 从任意输入里挑出合法的 TokenClaims 字段（白名单，防止把任意字段持久化）。 */
export function pickTokenClaims(raw: unknown): TokenClaimsInput {
  const out: Record<string, unknown> = {};
  if (!isRecord(raw)) return out as TokenClaimsInput;
  for (const field of CLAIM_STRING_FIELDS) {
    if (typeof raw[field] === 'string' && raw[field] !== '') out[field] = raw[field];
  }
  if (raw.clientKind === 'local-ide' || raw.clientKind === 'local-cli' || raw.clientKind === 'host' || raw.clientKind === 'external') {
    out.clientKind = raw.clientKind;
  }
  if (raw.roleLayer === 'L1' || raw.roleLayer === 'L2' || raw.roleLayer === 'L3') out.roleLayer = raw.roleLayer;
  if (typeof raw.jti === 'string' && raw.jti) out.jti = raw.jti;
  if (isTokenType(raw.tokenType)) out.tokenType = raw.tokenType;
  return out as TokenClaimsInput;
}

/** 按 Token 类型检查必填的不可变身份 Claims。 */
export function validateTokenClaims(claims: unknown, tokenType: TokenType): string[] {
  if (!isRecord(claims)) return ['claims 必须是对象'];
  const issues: string[] = [];
  const has = (field: string): boolean => typeof claims[field] === 'string' && (claims[field] as string).trim().length > 0;
  if (claims.tokenType !== undefined && claims.tokenType !== tokenType) {
    issues.push('claims.tokenType 与 tokenType 不一致');
  }
  if (claims.clientKind !== undefined && !(CLIENT_KINDS as readonly string[]).includes(claims.clientKind as string)) {
    issues.push('claims.clientKind 非法');
  }
  if (claims.roleLayer !== undefined && !(DEFAULT_ROLE_LAYERS as readonly string[]).includes(claims.roleLayer as string)) {
    issues.push('claims.roleLayer 必须是 L1、L2 或 L3');
  }
  if (claims.lockedTraceId !== undefined && !isValidTraceId(claims.lockedTraceId)) {
    issues.push('claims.lockedTraceId 必须是 1–128 字符的 ASCII 字符串');
  }
  if (tokenType === 'client' && !has('clientId')) issues.push('dmc_ 必须提供 claims.clientId');
  if (tokenType === 'session' && !has('sessionId')) issues.push('dms_ 必须提供 claims.sessionId');
  if (tokenType === 'task') {
    if (!has('sessionId')) issues.push('dmt_ 必须提供 claims.sessionId');
    if (!has('jobId')) issues.push('dmt_ 必须提供 claims.jobId');
    if (!has('lockedTraceId')) issues.push('dmt_ 必须提供 claims.lockedTraceId');
  }
  return issues;
}

// ---------------------------------------------------------------------------
// TTL 校验
// ---------------------------------------------------------------------------

export function validateTtlSec(tokenType: TokenType, ttlSec: unknown): string[] {
  if (ttlSec === undefined || ttlSec === null) return [];
  if (typeof ttlSec !== 'number' || !Number.isInteger(ttlSec) || ttlSec <= 0) return ['ttlSec 必须是正整数'];
  if (tokenType === 'task' && ttlSec > TASK_TOKEN_MAX_TTL_SEC) {
    return [`dmt_ 的 ttlSec 不得超过 ${TASK_TOKEN_MAX_TTL_SEC}`];
  }
  if (tokenType !== 'task' && ttlSec > LONG_LIVED_TOKEN_MAX_TTL_SEC) {
    return [`ttlSec 不得超过 ${LONG_LIVED_TOKEN_MAX_TTL_SEC}`];
  }
  return [];
}

/** 缺省：dmt_ → 7200s；dmc_/dms_ → null（不设过期，长周期）。 */
export function resolveTokenTtlSec(tokenType: TokenType, ttlSec?: number): number | null {
  if (ttlSec !== undefined) return ttlSec;
  return tokenType === 'task' ? TASK_TOKEN_DEFAULT_TTL_SEC : null;
}

// ---------------------------------------------------------------------------
// dmt_ Scope 只收紧（不允许提权）判定
// ---------------------------------------------------------------------------

function normalizedList(values: readonly string[] | undefined): string[] {
  return values ? [...new Set(values.map(item => item.trim()).filter(Boolean))] : [];
}

function entryCovered(older: string, candidate: string): boolean {
  if (older === candidate) return true;
  if (older === '*') return true;
  if (older.endsWith(':*')) return candidate.startsWith(older.slice(0, -1));
  if (older.includes('*')) return matchesScopePattern(older, candidate);
  return false;
}

/**
 * 某个白名单维度的「实际有效权限集合」：
 * - `open: true` 表示该维度没有限制（全集 UNBOUNDED）；
 * - `open: false` 表示有限集合（patterns 用 `*` 通配；空数组表示什么都放行不了）。
 *
 * 必须按「判定器实际怎么用这个字段」来推导，不能只看原始字段是否有值：
 * - restricted 省略 allowedNodes → 默认 ['localhost']；
 * - restricted 省略 allowedScopes → 默认 ['global','shared']；
 * - allowedSkillIds/Tags/Sources 省略或空数组 → 完全不设限（UNBOUNDED）；
 * - trusted-full 显式设置 allowedServices 等 → 有效集合就是该显式集合，不是全集。
 */
type EffectiveAllowSet = { open: true } | { open: false; patterns: string[] };

const OPEN_ALLOW_SET: EffectiveAllowSet = { open: true };

function finiteAllowSet(patterns: string[]): EffectiveAllowSet {
  return { open: false, patterns };
}

function isEffectiveSubset(previous: EffectiveAllowSet, next: EffectiveAllowSet): boolean {
  if (previous.open) return true;
  if (next.open) return false;
  return next.patterns.every(candidate => previous.patterns.some(base => entryCovered(base, candidate)));
}

function isLocalNodeAliasValue(value: string): boolean {
  const lowered = value.toLowerCase();
  return lowered === 'local' || lowered === 'localhost' || lowered === '127.0.0.1' || lowered === '::1';
}

/** 与 evaluateNodeAccess 的 localhost 别名兜底保持一致。 */
function nodeEntryCovered(base: string, candidate: string): boolean {
  if (entryCovered(base, candidate)) return true;
  if (isLocalNodeAliasValue(candidate)
    && (base === 'localhost' || base === '127.0.0.1' || base === '*')) return true;
  return false;
}

function isNodeAllowlistSubset(previous: EffectiveAllowSet, next: EffectiveAllowSet): boolean {
  if (previous.open) return true;
  if (next.open) return false;
  return next.patterns.every(candidate => previous.patterns.some(base => nodeEntryCovered(base, candidate)));
}

type StandardAllowField = 'allowedMcpTools' | 'allowedServices' | 'allowedMethods';

function effectiveStandardAllowlist(scope: TokenScope, field: StandardAllowField): EffectiveAllowSet {
  const list = normalizedList(scope[field]);
  if (list.length > 0) return finiteAllowSet(list);
  return scope.profile === 'restricted' ? finiteAllowSet([]) : OPEN_ALLOW_SET;
}

function effectiveNodeAllowlist(scope: TokenScope): EffectiveAllowSet {
  if (scope.allowedNodes === undefined) {
    return scope.profile === 'restricted' ? finiteAllowSet(['localhost']) : OPEN_ALLOW_SET;
  }
  return finiteAllowSet(normalizedList(scope.allowedNodes));
}

function effectiveSkillVisibilityScopes(scope: TokenScope): SkillVisibilityScope[] {
  const explicit = scope.skillScope?.allowedScopes;
  if (explicit !== undefined) return [...new Set(explicit)];
  return scope.profile === 'trusted-full' ? ['project', 'shared', 'global'] : ['global', 'shared'];
}

function effectiveSkillAllowlist(scope: TokenScope, field: 'allowedSkillIds' | 'allowedSkillTags' | 'allowedSkillSources'): EffectiveAllowSet {
  const list = normalizedList(scope.skillScope?.[field]);
  // Skill 白名单字段只有「非空数组」才触发白名单检查；省略/空数组都是不设限（UNBOUNDED）。
  return list.length > 0 ? finiteAllowSet(list) : OPEN_ALLOW_SET;
}

function denyListNarrowed(oldList: string[] | undefined, nextList: string[] | undefined): boolean {
  const next = new Set(normalizedList(nextList));
  return normalizedList(oldList).every(entry => next.has(entry));
}

function sameResolvedPath(a: string, b: string): boolean {
  return path.resolve(a) === path.resolve(b);
}

/** `next` 的根目录落在 `previous` 的某个根目录之内（子目录更窄，合法）。 */
function rootWithin(base: string, candidate: string): boolean {
  if (sameResolvedPath(base, candidate)) return true;
  const relative = path.relative(path.resolve(base), path.resolve(candidate));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

function isRootAllowlistSubset(previousRoots: string[] | undefined, nextRoots: string[] | undefined): boolean {
  const next = normalizedList(nextRoots);
  if (next.length === 0) return true; // 不给任何 project 根目录 = 更窄
  const old = normalizedList(previousRoots);
  return next.every(root => old.some(base => rootWithin(base, root)));
}

/**
 * 校验 `next` 相对 `previous` 只能「收窄或相等」，不允许任何维度的提权。
 * 用于 `PATCH /auth/tokens/:jti/scope` 对 dmt_（Task Token）的硬校验。
 * 返回空数组表示合法。
 */
export function scopeNarrowingViolations(previous: TokenScope, next: TokenScope): string[] {
  const issues: string[] = [];
  if (previous.profile === 'restricted' && next.profile === 'trusted-full') {
    issues.push('禁止把 profile 从 restricted 放宽为 trusted-full');
  }
  if (previous.readOnly === true && next.readOnly !== true) {
    issues.push('禁止把 readOnly 从 true 改为 false');
  }
  for (const field of ['allowedMcpTools', 'allowedServices', 'allowedMethods'] as const) {
    if (!isEffectiveSubset(effectiveStandardAllowlist(previous, field), effectiveStandardAllowlist(next, field))) {
      issues.push(`禁止扩展 ${field} 超出原边界`);
    }
  }
  if (!isNodeAllowlistSubset(effectiveNodeAllowlist(previous), effectiveNodeAllowlist(next))) {
    issues.push('禁止扩展 allowedNodes 超出原边界');
  }
  const denyFields: Array<keyof TokenScope> = ['deniedMcpTools', 'deniedServices', 'deniedMethods'];
  for (const field of denyFields) {
    if (!denyListNarrowed(previous[field] as string[] | undefined, next[field] as string[] | undefined)) {
      issues.push(`禁止缩减 ${String(field)} 黑名单（等同提权）`);
    }
  }

  const oldScopes = new Set(effectiveSkillVisibilityScopes(previous));
  const nextScopes = effectiveSkillVisibilityScopes(next);
  if (nextScopes.some(scopeName => !oldScopes.has(scopeName))) {
    issues.push('禁止扩展 skillScope.allowedScopes 超出原边界');
  }
  if (!isRootAllowlistSubset(previous.skillScope?.allowedProjectRoots, next.skillScope?.allowedProjectRoots)) {
    issues.push('禁止扩展 skillScope.allowedProjectRoots 超出原边界');
  }
  for (const field of ['allowedSkillIds', 'allowedSkillTags', 'allowedSkillSources'] as const) {
    if (!isEffectiveSubset(effectiveSkillAllowlist(previous, field), effectiveSkillAllowlist(next, field))) {
      issues.push(`禁止扩展 skillScope.${field} 超出原边界`);
    }
  }
  if (!denyListNarrowed(previous.skillScope?.deniedSkillIds, next.skillScope?.deniedSkillIds)) {
    issues.push('禁止缩减 skillScope.deniedSkillIds 黑名单（等同提权）');
  }
  return issues;
}

/** 与 `scopeNarrowingViolations` 等价的文档用名（dmt_ Scope PATCH 只许收窄）。 */
export const validateTaskScopeNarrowing = scopeNarrowingViolations;
