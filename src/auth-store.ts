/**
 * Phase B 鉴权与 Token 控制面（v1.0 契约）的持久化底座。
 *
 * 目录默认 `~/.1agents/auth`（0700）：
 *   - `issuer.token`   控制面根凭据（dmi_）明文，0600，仅本机可读
 *   - `state.json`     鉴权模式 + 根凭据 sha256 哈希（绝不存 dmi_ 明文）
 *   - `tokens.json`    dmc_/dms_/dmt_ 注册表（只存 token_hash / token_hint，绝无明文）
 *   - `audit.jsonl`    只读审计日志（简单体积轮转）
 *
 * 所有路径都能经 options 注入，方便测试隔离；磁盘读写都以「文件即真相」为准，
 * 因此跨进程/重启后热更新与吊销立即生效。
 */
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  TOKEN_PREFIX_BY_TYPE,
  TOKEN_RENEW_HARD_CAP_SEC,
  defaultTokenScope,
  isAuthMode,
  isIssuerToken,
  isTokenType,
  isValidTokenFormat,
  normalizeTokenScope,
  pickTokenClaims,
  resolveTokenTtlSec,
  scopeNarrowingViolations,
  sha256Hex,
  tokenHint,
  validateTokenClaims,
  validateTokenScope,
  validateTtlSec,
  type AuditEvent,
  type AuditEventInput,
  type AuthMode,
  type TokenClaims,
  type TokenClaimsInput,
  type TokenRecord,
  type TokenScope,
  type TokenType,
} from './auth-types.js';

export const AUTH_STATE_VERSION = 1;
export const ISSUER_TOKEN_FILENAME = 'issuer.token';
export const TOKENS_FILENAME = 'tokens.json';
export const AUTH_STATE_FILENAME = 'state.json';
export const AUDIT_FILENAME = 'audit.jsonl';
/** 默认审计日志轮转阈值（字节）。 */
export const DEFAULT_AUDIT_MAX_BYTES = 5 * 1024 * 1024;

export function defaultAuthDir(): string {
  return path.join(os.homedir(), '.1agents', 'auth');
}

export interface AuthState {
  version: number;
  mode: AuthMode;
  /** sha256(issuer.token) 的十六进制摘要 —— 状态文件只存哈希，不存 dmi_ 明文。 */
  issuer_token_hash: string | null;
  issuer_token_created_at: string | null;
  issuer_token_rotated_at: string | null;
  updated_at: string | null;
}

export function defaultAuthState(): AuthState {
  return {
    version: AUTH_STATE_VERSION,
    mode: 'audit',
    issuer_token_hash: null,
    issuer_token_created_at: null,
    issuer_token_rotated_at: null,
    updated_at: null,
  };
}

export interface TokenFileState {
  version: number;
  tokens: TokenRecord[];
}

export interface AuthStoreOptions {
  /** 认证根目录，默认 ~/.1agents/auth。以下 4 个 path 可各自覆盖（测试隔离用）。 */
  authDir?: string;
  issuerTokenPath?: string;
  tokensPath?: string;
  statePath?: string;
  auditPath?: string;
  /** 可注入时钟（毫秒），默认 Date.now —— 便于测试 TTL/续期硬上限。 */
  now?: () => number;
  /** audit.jsonl 体积轮转阈值（字节）。 */
  auditMaxBytes?: number;
}

export class AuthStoreError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
    this.name = 'AuthStoreError';
  }
}

export interface IssueTokenInput {
  tokenType: TokenType;
  claims: TokenClaimsInput;
  scope?: TokenScope;
  ttlSec?: number;
  label?: string | null;
}

export interface IssuedTokenResult {
  token: string;
  jti: string;
  token_hint: string;
  tokenType: TokenType;
  claims: TokenClaims;
  scope: TokenScope;
  created_at: string;
  expires_at: string | null;
  label: string | null;
  record: TokenRecord;
}

export interface VerifyDataTokenOk {
  ok: true;
  record: TokenRecord;
  tokenType: TokenType;
}

export interface VerifyDataTokenFail {
  ok: false;
  errorCode: 'TOKEN_INVALID' | 'TOKEN_EXPIRED' | 'TOKEN_REVOKED';
  reason: string;
  /** 已命中的过期/吊销记录（只读，绝不放行）；供审计完整记录 jti/sessionId/jobId/attemptId/roleId。 */
  matchedRecord?: TokenRecord;
}

export type VerifyDataTokenResult = VerifyDataTokenOk | VerifyDataTokenFail;

export interface TokenListFilter {
  tokenType?: TokenType;
  clientId?: string;
  sessionId?: string;
  jobId?: string;
  includeRevoked?: boolean;
}

export interface EnsureSessionTokenInput {
  sessionId: string;
  originSessionId?: string;
  roleLayer?: 'L1' | 'L2';
  roleId?: string;
  superagentId?: string;
  projectRoot?: string;
  scope: TokenScope;
  issuer?: string;
  ttlSec?: number;
}

export interface EnsureSessionTokenResult {
  jti: string;
  created: boolean;
  /** 仅 created=true 的当次响应里出现（签发响应可以返回明文一次）。 */
  token?: string;
  record: TokenRecord;
}

export interface LegacyUnauthSummaryEntry {
  sourceKey: string;
  count: number;
  firstSeen: string;
  lastSeen: string;
}

export interface AuditQueryFilter {
  traceId?: string;
  sessionId?: string;
  jobId?: string;
  limit?: number;
  since?: string | number;
}

export interface IssuerBootstrapResult {
  token: string;
  created: boolean;
  tokenPath: string;
}

export interface IssuerRotateResult {
  token: string;
  rotated_at: string;
}

function isNodeError(error: unknown, code: string): boolean {
  return Boolean(error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === code);
}

function ensureDir(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* 目录可能属于其它用户（测试临时目录）——忽略 */ }
}

/** 原子写：同目录临时文件 + rename，落盘 0600。 */
export function writeFileAtomic(file: string, content: string, mode = 0o600): void {
  ensureDir(path.dirname(file));
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(temporary, content, { mode });
  try { fs.chmodSync(temporary, mode); } catch { /* ignore */ }
  fs.renameSync(temporary, file);
}

function serialize(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function readJsonFile(file: string): unknown {
  let raw: string;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (error) {
    if (isNodeError(error, 'ENOENT')) return undefined;
    throw error;
  }
  try { return JSON.parse(raw); } catch { return undefined; }
}

export function generateIssuerToken(): string {
  return `dmi_${randomBytes(32).toString('base64url')}`;
}

export function generateDataToken(tokenType: TokenType): string {
  return `${TOKEN_PREFIX_BY_TYPE[tokenType]}${randomBytes(32).toString('base64url')}`;
}

/** 去掉可能的疑似明文 token 片段，保证审计日志绝不落 token 原文。 */
export function redactTokenLike(value: string): string {
  return value.replace(/\b(?:dmi|dmc|dms|dmt)_[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
}

export class AuthStore {
  readonly authDir: string;
  readonly issuerTokenPath: string;
  readonly tokensPath: string;
  readonly statePath: string;
  readonly auditPath: string;
  private readonly now: () => number;
  private readonly auditMaxBytes: number;
  private readonly legacyUnauth = new Map<string, LegacyUnauthSummaryEntry>();

  constructor(options: AuthStoreOptions = {}) {
    this.authDir = options.authDir ?? defaultAuthDir();
    this.issuerTokenPath = options.issuerTokenPath ?? path.join(this.authDir, ISSUER_TOKEN_FILENAME);
    this.tokensPath = options.tokensPath ?? path.join(this.authDir, TOKENS_FILENAME);
    this.statePath = options.statePath ?? path.join(this.authDir, AUTH_STATE_FILENAME);
    this.auditPath = options.auditPath ?? path.join(this.authDir, AUDIT_FILENAME);
    this.now = options.now ?? (() => Date.now());
    this.auditMaxBytes = options.auditMaxBytes ?? DEFAULT_AUDIT_MAX_BYTES;
  }

  private iso(): string {
    return new Date(this.now()).toISOString();
  }

  private readState(): AuthState {
    const value = readJsonFile(this.statePath);
    const fallback = defaultAuthState();
    if (!value || typeof value !== 'object' || Array.isArray(value)) return fallback;
    const record = value as Record<string, unknown>;
    return {
      version: AUTH_STATE_VERSION,
      mode: isAuthMode(record.mode) ? record.mode : 'audit',
      issuer_token_hash: typeof record.issuer_token_hash === 'string' ? record.issuer_token_hash : null,
      issuer_token_created_at: typeof record.issuer_token_created_at === 'string' ? record.issuer_token_created_at : null,
      issuer_token_rotated_at: typeof record.issuer_token_rotated_at === 'string' ? record.issuer_token_rotated_at : null,
      updated_at: typeof record.updated_at === 'string' ? record.updated_at : null,
    };
  }

  private writeState(state: AuthState): void {
    writeFileAtomic(this.statePath, serialize({ ...state, version: AUTH_STATE_VERSION }));
  }

  /**
   * 读 tokens.json。损坏（非法 JSON / 结构不对）时绝不静默当空状态：
   * 抛 TOKENS_CORRUPT，让数据面 fail-closed 且拒绝写覆盖损坏文件。
   */
  private readTokens(): TokenRecord[] {
    let raw: string;
    try {
      raw = fs.readFileSync(this.tokensPath, 'utf8');
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return [];
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw new AuthStoreError(
        'TOKENS_CORRUPT',
        `tokens.json 已损坏（非法 JSON），已 fail-closed：${error instanceof Error ? error.message : String(error)}`,
        503,
      );
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new AuthStoreError('TOKENS_CORRUPT', 'tokens.json 结构损坏（顶层不是对象），已 fail-closed', 503);
    }
    const tokens = (value as { tokens?: unknown }).tokens;
    if (!Array.isArray(tokens)) {
      throw new AuthStoreError('TOKENS_CORRUPT', 'tokens.json 结构损坏（缺少 tokens 数组），已 fail-closed', 503);
    }
    return tokens as TokenRecord[];
  }

  /** 探测 tokens.json 是否损坏（供数据面 fail-closed 判定，不抛错）。 */
  getTokensCorruption(): { corrupt: boolean; reason: string | null } {
    try {
      this.readTokens();
      return { corrupt: false, reason: null };
    } catch (error) {
      if (error instanceof AuthStoreError && error.code === 'TOKENS_CORRUPT') {
        return { corrupt: true, reason: error.message };
      }
      throw error;
    }
  }

  isTokensCorrupt(): boolean {
    return this.getTokensCorruption().corrupt;
  }

  private writeTokens(tokens: TokenRecord[]): void {
    // 损坏状态下拒绝写覆盖：必须先由人工修复。
    try {
      this.readTokens();
    } catch (error) {
      if (error instanceof AuthStoreError && error.code === 'TOKENS_CORRUPT') throw error;
      throw error;
    }
    const state: TokenFileState = { version: 1, tokens };
    writeFileAtomic(this.tokensPath, serialize(state));
  }

  // -------------------------------------------------------------------------
  // dmi_ 根凭据自举 / 校验 / 轮换
  // -------------------------------------------------------------------------

  /** 读取 issuer.token 明文（仅本机控制面/运维用）。 */
  readIssuerToken(): string | undefined {
    try {
      const value = fs.readFileSync(this.issuerTokenPath, 'utf8').trim();
      return value || undefined;
    } catch (error) {
      if (isNodeError(error, 'ENOENT')) return undefined;
      throw error;
    }
  }

  /**
   * 首次启动自举：issuer.token 不存在 → 生成 dmi_<base64url(32B)> 落盘 0600，
   * 状态文件只保存其 sha256 哈希。已存在则只补哈希（不换凭据）。
   */
  ensureIssuerToken(): IssuerBootstrapResult {
    const existing = this.readIssuerToken();
    const state = this.readState();
    if (existing && isIssuerToken(existing) && isValidTokenFormat(existing)) {
      if (state.issuer_token_hash !== sha256Hex(existing)) {
        const now = this.iso();
        this.writeState({
          ...state,
          issuer_token_hash: sha256Hex(existing),
          issuer_token_created_at: state.issuer_token_created_at ?? now,
          updated_at: now,
        });
      }
      return { token: existing, created: false, tokenPath: this.issuerTokenPath };
    }
    const token = generateIssuerToken();
    ensureDir(path.dirname(this.issuerTokenPath));
    writeFileAtomic(this.issuerTokenPath, `${token}\n`, 0o600);
    const now = this.iso();
    this.writeState({
      ...state,
      issuer_token_hash: sha256Hex(token),
      issuer_token_created_at: state.issuer_token_created_at ?? now,
      updated_at: now,
    });
    return { token, created: true, tokenPath: this.issuerTokenPath };
  }

  /** 常量时间比较；非 dmi_ 一律 false（职责分离）。 */
  verifyIssuerToken(token: unknown): boolean {
    if (typeof token !== 'string' || !isIssuerToken(token)) return false;
    const state = this.readState();
    let expectedHex = state.issuer_token_hash;
    if (!expectedHex) {
      const fromFile = this.readIssuerToken();
      if (!fromFile) return false;
      expectedHex = sha256Hex(fromFile);
    }
    const provided = Buffer.from(sha256Hex(token), 'hex');
    const expected = Buffer.from(expectedHex, 'hex');
    if (provided.length !== expected.length || expected.length === 0) return false;
    return timingSafeEqual(provided, expected);
  }

  /** 轮换 dmi_：生成新根凭据并立刻生效，旧 token 立即失效。 */
  rotateIssuerToken(): IssuerRotateResult {
    const state = this.readState();
    const token = generateIssuerToken();
    ensureDir(path.dirname(this.issuerTokenPath));
    writeFileAtomic(this.issuerTokenPath, `${token}\n`, 0o600);
    const now = this.iso();
    this.writeState({
      ...state,
      issuer_token_hash: sha256Hex(token),
      issuer_token_created_at: state.issuer_token_created_at ?? now,
      issuer_token_rotated_at: now,
      updated_at: now,
    });
    return { token, rotated_at: now };
  }

  // -------------------------------------------------------------------------
  // AuthMode
  // -------------------------------------------------------------------------

  getMode(): AuthMode {
    return this.readState().mode;
  }

  setMode(mode: AuthMode): { mode: AuthMode; updated_at: string } {
    if (!isAuthMode(mode)) throw new AuthStoreError('INVALID_ARGUMENT', 'mode 必须是 "audit" 或 "strict"');
    const state = this.readState();
    const updated_at = this.iso();
    this.writeState({ ...state, mode, updated_at });
    return { mode, updated_at };
  }

  // -------------------------------------------------------------------------
  // Token 注册表
  // -------------------------------------------------------------------------

  issueToken(input: IssueTokenInput): IssuedTokenResult {
    if (!isTokenType(input.tokenType)) {
      throw new AuthStoreError('INVALID_ARGUMENT', 'tokenType 必须是 client、session 或 task');
    }
    const tokenType = input.tokenType;
    const rawClaims = pickTokenClaims(input.claims);
    if (rawClaims.tokenType !== undefined && rawClaims.tokenType !== tokenType) {
      throw new AuthStoreError('INVALID_ARGUMENT', 'claims.tokenType 与 tokenType 不一致');
    }
    const claimIssues = validateTokenClaims(rawClaims, tokenType);
    if (claimIssues.length) throw new AuthStoreError('INVALID_ARGUMENT', claimIssues.join('; '));

    let scope: TokenScope;
    if (input.scope === undefined) scope = defaultTokenScope(tokenType);
    else {
      const scopeIssues = validateTokenScope(input.scope);
      if (scopeIssues.length) throw new AuthStoreError('INVALID_ARGUMENT', scopeIssues.join('; '));
      scope = normalizeTokenScope(input.scope);
    }
    const ttlIssues = validateTtlSec(tokenType, input.ttlSec);
    if (ttlIssues.length) throw new AuthStoreError('INVALID_ARGUMENT', ttlIssues.join('; '));
    if (input.label !== undefined && input.label !== null && typeof input.label !== 'string') {
      throw new AuthStoreError('INVALID_ARGUMENT', 'label 必须是字符串');
    }

    const tokens = this.readTokens();
    const jti = rawClaims.jti && rawClaims.jti.trim() ? rawClaims.jti.trim() : `tok_${randomUUID()}`;
    if (tokens.some(record => record.jti === jti)) {
      throw new AuthStoreError('INVALID_ARGUMENT', `jti 已存在: ${jti}`);
    }
    const claims: TokenClaims = {
      ...rawClaims,
      jti,
      tokenType,
      issuer: rawClaims.issuer ?? 'api',
    } as TokenClaims;

    const nowMs = this.now();
    const ttlSec = resolveTokenTtlSec(tokenType, input.ttlSec);
    const created_at = new Date(nowMs).toISOString();
    const expires_at = ttlSec === null ? null : new Date(nowMs + ttlSec * 1000).toISOString();
    const token = generateDataToken(tokenType);
    const record: TokenRecord = {
      jti,
      tokenType,
      token_hash: sha256Hex(token),
      token_hint: tokenHint(token),
      claims,
      scope,
      created_at,
      expires_at,
      revoked_at: null,
      revoked_reason: null,
      rotated_at: null,
      label: input.label ?? null,
      last_used_at: null,
    };
    tokens.push(record);
    this.writeTokens(tokens);
    return {
      token,
      jti,
      token_hint: record.token_hint,
      tokenType,
      claims,
      scope,
      created_at,
      expires_at,
      label: record.label ?? null,
      record,
    };
  }

  getToken(jti: string): TokenRecord | undefined {
    return this.readTokens().find(record => record.jti === jti);
  }

  listTokens(filter: TokenListFilter = {}): TokenRecord[] {
    return this.readTokens().filter(record => {
      if (!filter.includeRevoked && record.revoked_at) return false;
      if (filter.tokenType && record.tokenType !== filter.tokenType) return false;
      if (filter.clientId && record.claims.clientId !== filter.clientId) return false;
      if (filter.sessionId && record.claims.sessionId !== filter.sessionId) return false;
      if (filter.jobId && record.claims.jobId !== filter.jobId) return false;
      return true;
    });
  }

  private isExpired(record: TokenRecord, nowMs: number): boolean {
    return record.expires_at !== null && Date.parse(record.expires_at) <= nowMs;
  }

  /**
   * 数据面校验：明确区分 TOKEN_INVALID / TOKEN_EXPIRED / TOKEN_REVOKED。
   * 传入 dmi_ 一律判 TOKEN_INVALID —— 根凭据与数据面职责分离。
   */
  verifyDataToken(token: unknown): VerifyDataTokenResult {
    if (typeof token !== 'string' || !token) {
      return { ok: false, errorCode: 'TOKEN_INVALID', reason: 'Token 为空' };
    }
    if (isIssuerToken(token)) {
      return { ok: false, errorCode: 'TOKEN_INVALID', reason: 'dmi_ 根凭据不能用于数据面' };
    }
    if (!isValidTokenFormat(token)) {
      return { ok: false, errorCode: 'TOKEN_INVALID', reason: 'Token 格式非法' };
    }
    const hash = sha256Hex(token);
    let tokens: TokenRecord[];
    try {
      tokens = this.readTokens();
    } catch (error) {
      if (error instanceof AuthStoreError && error.code === 'TOKENS_CORRUPT') {
        return { ok: false, errorCode: 'TOKEN_INVALID', reason: error.message };
      }
      throw error;
    }
    let record = tokens.find(item => item.token_hash === hash);
    if (!record) {
      // rotateToken(graceSec>0) 的旧密文宽限窗口
      const nowMs = this.now();
      record = tokens.find(item =>
        item.previous_token_hash === hash
        && typeof item.previous_token_valid_until === 'string'
        && Date.parse(item.previous_token_valid_until) > nowMs);
    }
    if (!record) return { ok: false, errorCode: 'TOKEN_INVALID', reason: 'Token 哈希不匹配' };
    if (record.revoked_at) {
      return { ok: false, errorCode: 'TOKEN_REVOKED', reason: record.revoked_reason ?? 'Token 已被吊销', matchedRecord: record };
    }
    if (this.isExpired(record, this.now())) {
      return { ok: false, errorCode: 'TOKEN_EXPIRED', reason: 'Token 已过期', matchedRecord: record };
    }
    return { ok: true, record, tokenType: record.tokenType };
  }

  /** 原地热更新 Scope。dmt_ 只允许收窄，任何提权尝试都会被拒。 */
  updateScope(jti: string, scope: TokenScope): TokenRecord {
    const tokens = this.readTokens();
    const record = tokens.find(item => item.jti === jti);
    if (!record) throw new AuthStoreError('NOT_FOUND', `Token 不存在: ${jti}`, 404);
    const issues = validateTokenScope(scope);
    if (issues.length) throw new AuthStoreError('INVALID_ARGUMENT', issues.join('; '));
    const normalized = normalizeTokenScope(scope);
    if (record.tokenType === 'task') {
      const violations = scopeNarrowingViolations(record.scope, normalized);
      if (violations.length) throw new AuthStoreError('SCOPE_ESCALATION', violations.join('; '), 400);
    }
    record.scope = normalized;
    this.writeTokens(tokens);
    return record;
  }

  /**
   * 续期：延长活跃 dmt_（或带 TTL 的 dms_）有效期，created_at + 86400s 是硬上限。
   * 返回实际生效的新 expires_at（被硬上限钳制）。
   */
  renewToken(jti: string, extendSec = 7200): { jti: string; expires_at: string } {
    if (!Number.isInteger(extendSec) || extendSec <= 0 || extendSec > TOKEN_RENEW_HARD_CAP_SEC) {
      throw new AuthStoreError('INVALID_ARGUMENT', `extendSec 必须是 1–${TOKEN_RENEW_HARD_CAP_SEC} 的整数`);
    }
    const tokens = this.readTokens();
    const record = tokens.find(item => item.jti === jti);
    if (!record) throw new AuthStoreError('NOT_FOUND', `Token 不存在: ${jti}`, 404);
    if (record.revoked_at) throw new AuthStoreError('TOKEN_REVOKED', record.revoked_reason ?? 'Token 已被吊销', 401);
    const nowMs = this.now();
    if (this.isExpired(record, nowMs)) throw new AuthStoreError('TOKEN_EXPIRED', 'Token 已过期', 401);
    if (record.tokenType === 'client') throw new AuthStoreError('INVALID_ARGUMENT', 'dmc_ 不支持续期');
    if (record.expires_at === null) throw new AuthStoreError('INVALID_ARGUMENT', '该 Token 没有 TTL，无需续期');

    const capMs = Date.parse(record.created_at) + TOKEN_RENEW_HARD_CAP_SEC * 1000;
    const baseMs = Math.max(nowMs, Date.parse(record.expires_at));
    const nextMs = Math.min(baseMs + extendSec * 1000, capMs);
    const currentMs = Date.parse(record.expires_at);
    const finalMs = Math.max(currentMs, nextMs);
    record.expires_at = new Date(finalMs).toISOString();
    this.writeTokens(tokens);
    return { jti, expires_at: record.expires_at };
  }

  /** 轮换 dmc_ / dms_ 明文：换 token_hash/token_hint，保留 jti/claims/scope。 */
  rotateToken(jti: string, graceSec = 0): { token: string; jti: string; token_hint: string; rotated_at: string } {
    if (!Number.isInteger(graceSec) || graceSec < 0 || graceSec > TOKEN_RENEW_HARD_CAP_SEC) {
      throw new AuthStoreError('INVALID_ARGUMENT', `graceSec 必须是 0–${TOKEN_RENEW_HARD_CAP_SEC} 的整数`);
    }
    const tokens = this.readTokens();
    const record = tokens.find(item => item.jti === jti);
    if (!record) throw new AuthStoreError('NOT_FOUND', `Token 不存在: ${jti}`, 404);
    if (record.revoked_at) throw new AuthStoreError('TOKEN_REVOKED', record.revoked_reason ?? 'Token 已被吊销', 401);
    const nowMs = this.now();
    if (this.isExpired(record, nowMs)) throw new AuthStoreError('TOKEN_EXPIRED', 'Token 已过期', 401);
    if (record.tokenType === 'task') throw new AuthStoreError('INVALID_ARGUMENT', 'dmt_ 不支持 rotate，请重新签发');

    const oldHash = record.token_hash;
    const token = generateDataToken(record.tokenType);
    record.token_hash = sha256Hex(token);
    record.token_hint = tokenHint(token);
    record.rotated_at = new Date(nowMs).toISOString();
    record.previous_token_hash = graceSec > 0 ? oldHash : null;
    record.previous_token_valid_until = graceSec > 0 ? new Date(nowMs + graceSec * 1000).toISOString() : null;
    this.writeTokens(tokens);
    return { token, jti, token_hint: record.token_hint, rotated_at: record.rotated_at };
  }

  revokeToken(jti: string, reason?: string): TokenRecord {
    const tokens = this.readTokens();
    const record = tokens.find(item => item.jti === jti);
    if (!record) throw new AuthStoreError('NOT_FOUND', `Token 不存在: ${jti}`, 404);
    if (!record.revoked_at) {
      record.revoked_at = this.iso();
      record.revoked_reason = reason ?? null;
      this.writeTokens(tokens);
    }
    return record;
  }

  revokeBySession(sessionId: string, reason?: string): { revokedCount: number; jtis: string[] } {
    if (!sessionId) throw new AuthStoreError('INVALID_ARGUMENT', 'sessionId 必填');
    const tokens = this.readTokens();
    const revokedAt = this.iso();
    const jtis: string[] = [];
    for (const record of tokens) {
      if (record.claims.sessionId === sessionId && !record.revoked_at) {
        record.revoked_at = revokedAt;
        record.revoked_reason = reason ?? null;
        jtis.push(record.jti);
      }
    }
    if (jtis.length) this.writeTokens(tokens);
    return { revokedCount: jtis.length, jtis };
  }

  revokeByJob(jobId: string, reason?: string): { revokedCount: number; jtis: string[] } {
    if (!jobId) throw new AuthStoreError('INVALID_ARGUMENT', 'jobId 必填');
    const tokens = this.readTokens();
    const revokedAt = this.iso();
    const jtis: string[] = [];
    for (const record of tokens) {
      if (record.claims.jobId === jobId && !record.revoked_at) {
        record.revoked_at = revokedAt;
        record.revoked_reason = reason ?? null;
        jtis.push(record.jti);
      }
    }
    if (jtis.length) this.writeTokens(tokens);
    return { revokedCount: jtis.length, jtis };
  }

  /**
   * 幂等 upsert：同 sessionId 若有活跃未吊销 dms_ → 原地刷新 scope 复用 jti；
   * 不存在且没有被显式吊销封禁 → 签发新 dms_。
   */
  ensureSessionToken(input: EnsureSessionTokenInput): EnsureSessionTokenResult {
    if (!input.sessionId || typeof input.sessionId !== 'string') {
      throw new AuthStoreError('INVALID_ARGUMENT', 'sessionId 必填');
    }
    const issues = validateTokenScope(input.scope);
    if (issues.length) throw new AuthStoreError('INVALID_ARGUMENT', issues.join('; '));
    const nextScope = normalizeTokenScope(input.scope);
    const tokens = this.readTokens();
    const sessionTokens = tokens.filter(record => record.tokenType === 'session' && record.claims.sessionId === input.sessionId);
    const active = sessionTokens.find(record => !record.revoked_at && !this.isExpired(record, this.now()));
    if (active) {
      // 命中活跃记录：只允许刷新可变 scope（与 updated_at），绝不原地改不可变身份 Claims。
      const immutableFields = ['originSessionId', 'roleLayer', 'roleId', 'superagentId', 'projectRoot'] as const;
      for (const field of immutableFields) {
        const supplied = input[field];
        if (supplied === undefined) continue;
        const existing = (active.claims as unknown as Record<string, unknown>)[field];
        if (existing !== supplied) {
          throw new AuthStoreError(
            'IMMUTABLE_CLAIMS_CONFLICT',
            `ensureSessionToken 入参 ${field}=${JSON.stringify(supplied)} 与既有活跃 dms_ 的不可变 Claims 冲突（既有 ${JSON.stringify(existing ?? null)}）`,
            409,
          );
        }
      }
      active.scope = nextScope;
      active.updated_at = this.iso();
      this.writeTokens(tokens);
      return { jti: active.jti, created: false, record: active };
    }
    if (sessionTokens.some(record => record.revoked_at)) {
      throw new AuthStoreError('TOKEN_REVOKED', '该 sessionId 的 dms_ 已被显式吊销，禁止静默重新签发', 401);
    }
    const issued = this.issueToken({
      tokenType: 'session',
      claims: {
        sessionId: input.sessionId,
        originSessionId: input.originSessionId,
        roleLayer: input.roleLayer,
        roleId: input.roleId,
        superagentId: input.superagentId,
        projectRoot: input.projectRoot,
        issuer: input.issuer ?? 'dreammateSessionAuth',
      },
      scope: nextScope,
      ttlSec: input.ttlSec,
    });
    return { jti: issued.jti, created: true, token: issued.token, record: issued.record };
  }

  // -------------------------------------------------------------------------
  // legacyUnauthSummary（内存聚合）
  // -------------------------------------------------------------------------

  recordLegacyUnauth(sourceKey: string): void {
    const now = this.iso();
    const current = this.legacyUnauth.get(sourceKey);
    if (current) {
      current.count += 1;
      current.lastSeen = now;
    } else {
      this.legacyUnauth.set(sourceKey, { sourceKey, count: 1, firstSeen: now, lastSeen: now });
    }
  }

  getLegacyUnauthSummary(): LegacyUnauthSummaryEntry[] {
    return [...this.legacyUnauth.values()]
      .map(entry => ({ ...entry }))
      .sort((a, b) => b.count - a.count || a.sourceKey.localeCompare(b.sourceKey));
  }

  resetLegacyUnauthSummary(): void {
    this.legacyUnauth.clear();
  }

  // -------------------------------------------------------------------------
  // 审计日志
  // -------------------------------------------------------------------------

  private buildAuditEvent(input: AuditEventInput): AuditEvent {
    const text = (value: unknown): string | null =>
      typeof value === 'string' && value.length > 0 ? redactTokenLike(value) : null;
    return {
      ts: typeof input.ts === 'string' ? input.ts : this.iso(),
      event: text(input.event) ?? 'unknown',
      jti: text(input.jti),
      tokenType: isTokenType(input.tokenType) ? input.tokenType : null,
      clientId: text(input.clientId),
      sessionId: text(input.sessionId),
      originSessionId: text(input.originSessionId),
      jobId: text(input.jobId),
      attemptId: text(input.attemptId),
      roleId: text(input.roleId),
      roleLayer: input.roleLayer === 'L1' || input.roleLayer === 'L2' || input.roleLayer === 'L3' ? input.roleLayer : null,
      traceId: text(input.traceId),
      traceOverrideIgnored: input.traceOverrideIgnored === true,
      transport: text(input.transport),
      tool: text(input.tool),
      node: text(input.node),
      serviceId: text(input.serviceId),
      method: text(input.method),
      skillId: text(input.skillId),
      decision: input.decision === 'deny' || input.decision === 'allow_legacy_unauth' ? input.decision : 'allow',
      denyReason: text(input.denyReason),
      authMode: isAuthMode(input.authMode) ? input.authMode : this.getMode(),
      latencyMs: typeof input.latencyMs === 'number' && Number.isFinite(input.latencyMs) ? input.latencyMs : null,
    };
  }

  /** 追加一行 JSONL；写前若超过阈值则把旧文件轮转为 `<audit>.1`。 */
  appendAuditEvent(input: AuditEventInput): AuditEvent {
    const event = this.buildAuditEvent(input);
    const line = `${JSON.stringify(event)}\n`;
    ensureDir(path.dirname(this.auditPath));
    try {
      const size = fs.statSync(this.auditPath).size;
      if (size + Buffer.byteLength(line) > this.auditMaxBytes) {
        const rotated = `${this.auditPath}.1`;
        try { fs.rmSync(rotated, { force: true }); } catch { /* ignore */ }
        fs.renameSync(this.auditPath, rotated);
      }
    } catch (error) {
      if (!isNodeError(error, 'ENOENT')) throw error;
    }
    fs.appendFileSync(this.auditPath, line, { mode: 0o600 });
    return event;
  }

  /** 只读过滤查询；按文件顺序（时间升序）返回最近的 limit 条。 */
  queryAuditEvents(filter: AuditQueryFilter = {}): AuditEvent[] {
    let raw: string;
    try { raw = fs.readFileSync(this.auditPath, 'utf8'); } catch (error) {
      if (isNodeError(error, 'ENOENT')) return [];
      throw error;
    }
    let sinceMs: number | undefined;
    if (filter.since !== undefined) {
      const parsed = typeof filter.since === 'number' ? filter.since : Date.parse(filter.since);
      if (!Number.isFinite(parsed)) throw new AuthStoreError('INVALID_ARGUMENT', 'since 必须是时间戳或 ISO 时间');
      sinceMs = parsed;
    }
    const limit = filter.limit === undefined ? 100 : Math.min(Math.max(1, Math.trunc(filter.limit)), 1000);
    const items: AuditEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      let event: AuditEvent;
      try { event = JSON.parse(line) as AuditEvent; } catch { continue; }
      if (filter.traceId && event.traceId !== filter.traceId) continue;
      if (filter.sessionId && event.sessionId !== filter.sessionId) continue;
      if (filter.jobId && event.jobId !== filter.jobId) continue;
      if (sinceMs !== undefined && Date.parse(event.ts) < sinceMs) continue;
      items.push(event);
    }
    return items.slice(-limit);
  }
}

export function createAuthStore(options: AuthStoreOptions = {}): AuthStore {
  return new AuthStore(options);
}
