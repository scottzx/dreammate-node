/**
 * Phase B-1 WP-4: `dreammateSessionAuth` — DSH 进程内单点持有 `dmi_` 的会话鉴权客户端。
 *
 * 契约：docs/phase-b-scoped-token-auth-contract-v1.0.md §3.3 / §5.1 / §5.2 / §5.3。
 *
 * - `dmi_` 根凭据只在本模块里读取，且只用于 `:36910` 控制面（绝不用于数据面，也绝不下发给其他插件）。
 * - `dms_` 按 `sessionId` 缓存在进程内 Map（零换 Token、零重连）；`dmt_` 按 L3 执行上下文每次签发。
 * - 数据面返回 401 `TOKEN_REVOKED` 时，调用方必须调 `noteDataPlaneAuthError` 清缓存并本地封禁该
 *   sessionId —— 之后的懒创建路径直接报错，严禁静默重新签发绕过吊销。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

/** 控制面（:36910）默认地址；可用 input.accessUrl 或 DREAMMATE_ACCESS_URL 覆盖（必须回环）。 */
export const DEFAULT_ACCESS_URL = 'http://127.0.0.1:36910';
export const ACCESS_URL_ENV = 'DREAMMATE_ACCESS_URL';
export const ISSUER_TOKEN_ENV = 'DREAMMATE_ISSUER_TOKEN';

/** 与 src/auth-policy.ts DEFAULT_AGENT_DENIED_METHODS 对齐（插件是纯 JS，不能反向 import 根包 TS）。 */
export const DEFAULT_AGENT_DENIED_METHODS = Object.freeze([
  'a2a-gateway:execution_submit',
  'a2a-gateway:remote_agent_spawn',
]);

/** DSH 原生工具面（MCP_TOOLS 去掉 dreammate_access）的默认 allowedMcpTools。 */
export const DSH_TOOL_MCP_TOOL_NAMES = Object.freeze([
  'dreammate_search_skills',
  'dreammate_read_skill',
  'dreammate_search_tools',
  'dreammate_list_nodes',
  'dreammate_list_services',
  'dreammate_list_capabilities',
  'dreammate_inspect',
  'dreammate_invoke',
  'dreammate_download_skill',
  'dreammate_manage_service',
]);

/** 数据面 401/403 的鉴权错误码（§3.3）。 */
export const AUTH_ERROR_CODES = Object.freeze([
  'TOKEN_MISSING',
  'TOKEN_INVALID',
  'TOKEN_EXPIRED',
  'TOKEN_REVOKED',
  'SCOPE_DENIED',
]);

export class DreammateAuthError extends Error {
  /**
   * @param {string} code 稳定的错误码（TOKEN_* / SCOPE_DENIED / ACCESS_UNAVAILABLE / ISSUER_TOKEN_MISSING ...）
   * @param {string} message
   * @param {{ status?: number, cause?: unknown }} [options]
   */
  constructor(code, message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'DreammateAuthError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
  }
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** 是否是回环 http(s) URL（控制面只允许本机）。 */
export function isLoopbackHttpUrl(value) {
  try {
    const url = value instanceof URL ? value : new URL(String(value));
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTNAMES.has(url.hostname);
  } catch {
    return false;
  }
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** L3 `dmt_` 的 attempt 级缓存键（`\0` 分隔，避免拼接碰撞）。 */
export function taskTokenCacheKey(sessionId, jobId, attemptId) {
  return `${sessionId}\0${jobId}\0${attemptId ?? ''}`;
}

function taskGrantFromRecord(record) {
  return {
    sessionId: record.sessionId,
    jobId: record.jobId,
    ...(record.attemptId !== undefined ? { attemptId: record.attemptId } : {}),
    jti: record.jti,
    token: record.token,
    tokenType: 'task',
    traceId: record.traceId,
    lockedTraceId: record.traceId,
    expiresAtMs: record.expiresAtMs,
  };
}

/**
 * 归一化 `dreammateSessionAuth` 的构造选项（只做本地校验，不发请求）。
 * 优先级：显式配置 > 环境变量 > 默认值。
 */
export function resolveSessionAuthOptions(input = {}, env = process.env) {
  const rawAccessUrl = nonEmptyString(input.accessUrl) ?? nonEmptyString(env?.[ACCESS_URL_ENV]) ?? DEFAULT_ACCESS_URL;
  let parsed;
  try {
    parsed = new URL(rawAccessUrl);
  } catch {
    throw new Error(`accessUrl 不是合法 URL: ${rawAccessUrl}`);
  }
  if (!isLoopbackHttpUrl(parsed)) {
    throw new Error('accessUrl 必须是本机回环地址（127.0.0.1 / localhost / ::1）');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('accessUrl 不得携带凭据、查询或片段');
  }
  const accessUrl = parsed.href.replace(/\/+$/, '');
  const issuerToken = nonEmptyString(input.issuerToken) ?? nonEmptyString(env?.[ISSUER_TOKEN_ENV]);
  const configuredTokenPath = nonEmptyString(input.issuerTokenPath)
    ?? nonEmptyString(env?.DREAMMATE_ISSUER_TOKEN_PATH);
  const issuerTokenPath = configuredTokenPath
    ? configuredTokenPath.replace(/^~(?=$|[\\/])/, os.homedir())
    : path.join(os.homedir(), '.1agents', 'auth', 'issuer.token');
  const configuredCachePath = nonEmptyString(input.sessionTokenCachePath)
    ?? nonEmptyString(env?.DREAMMATE_SESSION_TOKEN_CACHE_PATH);
  const sessionTokenCachePath = input.sessionTokenCachePath === false
    ? undefined
    : configuredCachePath
      ? configuredCachePath.replace(/^~(?=$|[\\/])/, os.homedir())
      : path.join(path.dirname(issuerTokenPath), 'dsh-session-tokens.json');
  const requestTimeoutMs = input.requestTimeoutMs === undefined ? 10_000 : input.requestTimeoutMs;
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 1) {
    throw new Error('requestTimeoutMs 必须是正整数');
  }
  return { accessUrl, issuerToken, issuerTokenPath, sessionTokenCachePath, requestTimeoutMs, env };
}

function cloneScope(scope) {
  // TokenScope 是纯 JSON 结构；JSON 往返足以做深拷贝（也保证不修改调用方对象）。
  return scope === undefined ? undefined : JSON.parse(JSON.stringify(scope));
}

function hasWildcardPattern(pattern) {
  return typeof pattern === 'string' && pattern.includes('*');
}

/**
 * readOnly 硬锁（M3/M10）：readOnly: true 时，授权只应依赖服务契约显式 readOnly:true 或精确方法白名单。
 * 宽泛通配的 allowedMethods（例如 ['*']）会命中 explicitlyAllowed 从而绕过 readOnly fail-closed，
 * 必须剥离；trusted-full 预设在 readOnly 下一律降级 restricted。
 * 就地修改传入的 scope（调用方必须传入深拷贝）。
 */
export function enforceReadOnlyScope(scope) {
  if (!scope || typeof scope !== 'object') return scope;
  scope.readOnly = true;
  if (scope.profile === 'trusted-full') scope.profile = 'restricted';
  if (Array.isArray(scope.allowedMethods)) {
    const exact = scope.allowedMethods.filter(item => typeof item === 'string' && !hasWildcardPattern(item));
    if (exact.length > 0) scope.allowedMethods = exact;
    else delete scope.allowedMethods;
  }
  return scope;
}

/**
 * L2 非托管 DSH 会话的「安全最小默认 Scope」：
 * - restricted 白名单基线 + 本机节点；
 * - 默认封禁底层派单方法（对齐 DEFAULT_AGENT_DENIED_METHODS）；
 * - 有 header.cwd 时自动把该目录写入 skillScope.allowedProjectRoots（project 级 Skill 归属权威）。
 */
export function buildLazySessionScope(options = {}) {
  const allowedTools = options.allowedMcpTools ?? DSH_TOOL_MCP_TOOL_NAMES;
  const scope = {
    profile: 'restricted',
    allowedMcpTools: [...allowedTools],
    allowedNodes: ['localhost'],
    allowedServices: ['*'],
    allowedMethods: ['*'],
    deniedMethods: [...DEFAULT_AGENT_DENIED_METHODS],
  };
  const cwd = nonEmptyString(options.cwd);
  if (cwd) {
    scope.skillScope = {
      allowedScopes: ['global', 'shared', 'project'],
      allowedProjectRoots: [cwd],
    };
  }
  return scope;
}

function isTraceIdUsable(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) return false;
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return value.trim().length > 0;
}

/** 从 DSH ToolExecution 里取可透传的 traceId（缺失/非法返回 undefined，不强制）。 */
export function traceIdFromExec(exec) {
  const candidates = [exec?.traceId, exec?.trace?.id, exec?.metadata?.traceId];
  for (const candidate of candidates) {
    if (isTraceIdUsable(candidate)) return candidate;
  }
  return undefined;
}

/** JSON-RPC error payload → 鉴权错误码（error.data.code / error_code / code）。 */
export function errorCodeFromPayload(payload) {
  if (!payload || typeof payload !== 'object') return undefined;
  if (typeof payload.error_code === 'string') return payload.error_code;
  const data = payload.error?.data;
  if (data && typeof data === 'object') {
    if (typeof data.code === 'string') return data.code;
    if (typeof data.error_code === 'string') return data.error_code;
  }
  if (typeof payload.code === 'string' && AUTH_ERROR_CODES.includes(payload.code)) return payload.code;
  return undefined;
}

/** tools/call 的 CallToolResult.isError 里的 error_code（SCOPE_DENIED 等，存于 structuredContent 或 text JSON）。 */
export function toolResultErrorCode(result) {
  if (!result || typeof result !== 'object') return undefined;
  if (typeof result.error_code === 'string') return result.error_code;
  const structured = result.structuredContent;
  if (structured && typeof structured === 'object' && typeof structured.error_code === 'string') {
    return structured.error_code;
  }
  if (Array.isArray(result.content)) {
    for (const block of result.content) {
      if (block && block.type === 'text' && typeof block.text === 'string') {
        try {
          const parsed = JSON.parse(block.text);
          if (parsed && typeof parsed === 'object' && typeof parsed.error_code === 'string') return parsed.error_code;
        } catch { /* 普通文本输出，不是错误信封 */ }
      }
    }
  }
  return undefined;
}

/** 解析 MCP Streamable HTTP 响应体（支持 application/json 与 text/event-stream 两种）。 */
export function parseMcpHttpResponseBody(text, contentType) {
  const raw = typeof text === 'string' ? text : '';
  const type = (contentType ?? '').toLowerCase();
  if (type.includes('text/event-stream')) {
    const messages = [];
    for (const block of raw.split(/\r?\n\r?\n/)) {
      const dataLines = block.split(/\r?\n/)
        .filter(line => line.startsWith('data:'))
        .map(line => line.slice(5).trimStart());
      if (!dataLines.length) continue;
      const payload = dataLines.join('\n');
      if (!payload || payload === '[DONE]') continue;
      try { messages.push(JSON.parse(payload)); } catch { /* ignore malformed SSE frame */ }
    }
    if (!messages.length) throw new SyntaxError('MCP SSE response contained no JSON-RPC message');
    // 取第一条带 result 或 error 的消息（最接近本次 tools/call 的响应）。
    return messages.find(message => message && (message.result !== undefined || message.error !== undefined)) ?? messages[0];
  }
  if (!raw.trim()) throw new SyntaxError('MCP response body is empty');
  return JSON.parse(raw);
}

/**
 * 直接以标准 MCP Streamable HTTP 调 `POST <serviceUrl>/mcp` 的 `tools/call`。
 * 成功返回 JSON-RPC `result`（CallToolResult 形状）；鉴权/协议错误抛 DreammateAuthError 或 Error。
 *
 * @param {{ serviceUrl: string, token: string, toolName: string, args: unknown, traceId?: string,
 *           signal?: AbortSignal, timeoutMs?: number, fetchImpl?: typeof fetch }} input
 */
export async function callDreammateMcpToolHttp(input) {
  const serviceUrl = new URL(input.serviceUrl);
  // M9：本地 dms_/dmt_ Token 绝不发往非回环网关（防误用/误配置泄露）。
  if (!isLoopbackHttpUrl(serviceUrl)) {
    throw new DreammateAuthError('NON_LOOPBACK_SERVICE_URL', `拒绝向非回环地址发送本地会话 Token: ${serviceUrl.origin}`);
  }
  const url = new URL(serviceUrl.href);
  url.pathname = '/mcp';
  url.search = '';
  url.hash = '';
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${input.token}`,
  };
  if (input.traceId) headers['x-dreammate-trace-id'] = input.traceId;

  const signals = [];
  if (input.signal) signals.push(input.signal);
  if (input.timeoutMs !== 0) signals.push(AbortSignal.timeout(input.timeoutMs ?? 180_000));
  let signal;
  if (signals.length === 0) signal = undefined;
  else if (signals.length === 1) signal = signals[0];
  else if (typeof AbortSignal.any === 'function') signal = AbortSignal.any(signals);
  else signal = signals[0];

  const doFetch = input.fetchImpl ?? fetch;
  let response;
  try {
    response = await doFetch(url.href, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: input.toolName, arguments: input.args ?? {} },
      }),
      signal,
      redirect: 'error',
    });
  } catch (error) {
    throw new DreammateAuthError('DREAMMATE_DATA_PLANE_UNAVAILABLE', `调用 ${url.origin} 的 /mcp 失败: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }

  const text = await response.text();
  let payload;
  try {
    payload = parseMcpHttpResponseBody(text, response.headers.get('content-type'));
  } catch (error) {
    if (!response.ok) {
      throw new DreammateAuthError(`HTTP_${response.status}`, `POST /mcp 返回 HTTP ${response.status}（响应体无法解析）`, { status: response.status });
    }
    throw error;
  }

  if (!response.ok || payload?.error) {
    const code = errorCodeFromPayload(payload) ?? `HTTP_${response.status}`;
    const message = typeof payload?.error === 'string'
      ? payload.error
      : (payload?.error?.message ?? payload?.error?.data?.message ?? `HTTP ${response.status}`);
    throw new DreammateAuthError(code, message.startsWith(code) ? message : `${code}: ${message}`, { status: response.status });
  }
  if (payload?.result === undefined) {
    throw new DreammateAuthError('MCP_INVALID_RESPONSE', 'MCP JSON-RPC 响应缺少 result');
  }
  return payload.result;
}

/**
 * DSH 进程内单点的 `dreammateSessionAuth` 服务（契约 §5.2）。
 *
 * 只有 `dmi_` 在本实例内使用：所有调用都发向 `:36910` 控制面（Authorization: Bearer dmi_）。
 */
export class DreammateSessionAuthService {
  constructor(options = {}, env = process.env) {
    this.options = resolveSessionAuthOptions(options, env);
    this.accessUrl = this.options.accessUrl;
    /** sessionId -> { jti, token } 本地缓存（唯一保存 dms_ 明文的地方）。 */
    this.cache = new Map();
    /** 本地负缓存：已确认吊销的 sessionId；懒创建路径不得绕过。 */
    this.revokedSessions = new Set();
    /** 本地负缓存：已确认吊销的 L3 jobId；终态吊销后不得静默重签。 */
    this.revokedJobs = new Set();
    /** jobId -> Set<jti>：仅做本地审计/清理用。 */
    this.taskTokens = new Map();
    /**
     * 活跃 L3 dmt_ 缓存：`${sessionId}\0${jobId}\0${attemptId ?? ''}` ->
     * { sessionId, jobId, attemptId?, jti, token, traceId, expiresAtMs }。
     * 同一 attempt 内多次 DSH 工具调用复用同一枚 dmt_。
     */
    this.taskTokenCache = new Map();
    /** 并发 single-flight：同一缓存键的签发共享一个 Promise。 */
    this.taskTokenFlights = new Map();
    this.nextRequestId = 1;
    this.onDiagnostic = typeof options.onDiagnostic === 'function'
      ? options.onDiagnostic
      : (msg) => console.warn(msg);
    /** 仅记录本实例对磁盘缓存做过的变更；删除集合优先于合并读取。 */
    this.modifiedSessions = new Map();
    this.deletedSessions = new Set();
    this.#restoreTokenCache();
  }

  // ---------------------------------------------------------------------
  // DSH 宿主侧 0600 会话缓存（插件重载后零 rotate 复用同一枚活跃 dms_）
  // ---------------------------------------------------------------------

  #reportCacheDiagnostic(action, error) {
    const detail = error instanceof Error ? error.message : String(error);
    const sanitized = detail
      .replace(/\b(?:dmi|dmc|dms|dmt)_[A-Za-z0-9_-]{8,}\b/g, '[REDACTED]')
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
      .replace(/[A-Za-z0-9._~+/-]{20,}={0,2}/g, (value) => {
        // 未知前缀也可能被截断在 JSON 错误附近；长不透明串只留长度摘要，不给明文。
        return value.length >= 20 ? `[REDACTED:${value.length}]` : '[REDACTED]';
      })
      .slice(0, 240);
    try {
      this.onDiagnostic(`[dreammate-session-auth] 会话 Token 缓存${action}失败: ${sanitized}`);
    } catch { /* 诊断回调失败不得覆盖缓存操作结果或导致 Token 泄漏 */ }
  }

  #readCacheFile(file, warnOnBadStructure) {
    let parsed;
    try {
      const stat = fs.lstatSync ? fs.lstatSync(file) : fs.statSync(file);
      if (!stat.isFile() || (stat.mode & 0o077) !== 0) {
        const error = new Error('缓存文件权限必须仅限当前用户（0600），已忽略该缓存');
        if (warnOnBadStructure) this.#reportCacheDiagnostic('校验', error);
        return undefined;
      }
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined;
      if (warnOnBadStructure) this.#reportCacheDiagnostic('读取或解析', error);
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !parsed.tokens
      || typeof parsed.tokens !== 'object' || Array.isArray(parsed.tokens)) {
      if (warnOnBadStructure) this.#reportCacheDiagnostic('解析', new Error('缓存结构不合法'));
      return null;
    }
    if (typeof parsed.accessUrl === 'string' && parsed.accessUrl !== this.accessUrl) {
      if (warnOnBadStructure) this.#reportCacheDiagnostic('校验', new Error('缓存 accessUrl 与当前控制面不一致'));
      return undefined;
    }
    return { tokens: parsed.tokens };
  }

  #restoreTokenCache() {
    const file = this.options.sessionTokenCachePath;
    if (!file) return;
    const parsed = this.#readCacheFile(file, true);
    if (!parsed) return;
    for (const [sessionId, record] of Object.entries(parsed.tokens)) {
      if (!sessionId || !record || typeof record !== 'object') continue;
      if (typeof record.jti !== 'string' || !record.jti) continue;
      if (typeof record.token !== 'string' || !record.token.startsWith('dms_')) continue;
      this.cache.set(sessionId, { jti: record.jti, token: record.token, sessionId });
    }
  }

  #persistTokenCache() {
    const file = this.options.sessionTokenCachePath;
    if (!file) return;
    let temporary;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const onDisk = this.#readCacheFile(file, true);
      if (onDisk === null) {
        throw new Error('磁盘缓存损坏，拒绝覆盖；请先备份并修复缓存文件');
      }
      const tokens = { ...(onDisk?.tokens ?? {}) };
      for (const sessionId of this.deletedSessions) delete tokens[sessionId];
      for (const [sessionId, cached] of this.modifiedSessions) {
        if (!cached || typeof cached.jti !== 'string' || typeof cached.token !== 'string') {
          delete tokens[sessionId];
        } else {
          const copy = { sessionId, jti: cached.jti, token: cached.token };
          tokens[sessionId] = copy;
        }
      }
      // 落盘必须含 accessUrl（即使原缓存文件为坏旧版本）；按最终 tokens 完整序列化。
      const payload = JSON.stringify({ version: 1, accessUrl: this.accessUrl, tokens });
      temporary = `${file}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      fs.writeFileSync(temporary, payload, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      try { fs.chmodSync(temporary, 0o600); } catch { /* 临时文件已仅 owner 可读写 */ }
      fs.renameSync(temporary, file);
      try { fs.chmodSync(file, 0o600); } catch { /* 已有权限由落盘写入保证 */ }
      this.deletedSessions.clear();
      this.modifiedSessions.clear();
    } catch (error) {
      if (temporary) {
        try { fs.unlinkSync(temporary); } catch { /* 清理失败不影响内存缓存 */ }
      }
      this.#reportCacheDiagnostic('持久化', error);
    }
  }

  #recordCacheUpdate(sessionId) {
    const cached = this.cache.get(sessionId);
    this.deletedSessions.delete(sessionId);
    this.modifiedSessions.set(sessionId, cached
      ? { jti: cached.jti, token: cached.token }
      : undefined);
  }

  #recordCacheDelete(sessionId) {
    this.modifiedSessions.delete(sessionId);
    this.deletedSessions.add(sessionId);
  }

  #forgetCachedSession(sessionId) {
    const removed = this.cache.delete(sessionId);
    if (removed) {
      this.#recordCacheDelete(sessionId);
      this.#persistTokenCache();
    }
    return removed;
  }

  #forgetTaskTokensForJob(jobId) {
    let removed = 0;
    for (const [key, cached] of this.taskTokenCache) {
      if (cached?.jobId === jobId) {
        this.taskTokenCache.delete(key);
        removed += 1;
      }
    }
    this.taskTokens.delete(jobId);
    return removed;
  }

  #forgetTaskTokensForJti(jti) {
    let removed = 0;
    for (const [key, cached] of this.taskTokenCache) {
      if (cached?.jti === jti) {
        this.taskTokenCache.delete(key);
        removed += 1;
      }
    }
    for (const set of this.taskTokens.values()) set.delete(jti);
    return removed;
  }

  // ---------------------------------------------------------------------
  // dmi_ 单点读取与控制面 HTTP
  // ---------------------------------------------------------------------

  /** 读 `dmi_`：显式 issuerToken > DREAMMATE_ISSUER_TOKEN > issuerTokenPath 文件。读不到返回 undefined。 */
  readIssuerToken() {
    if (this.options.issuerToken) return this.options.issuerToken;
    const fromEnv = nonEmptyString(this.options.env?.[ISSUER_TOKEN_ENV]);
    if (fromEnv) return fromEnv;
    try {
      const fromFile = fs.readFileSync(this.options.issuerTokenPath, 'utf8').trim();
      return fromFile || undefined;
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') return undefined;
      throw new DreammateAuthError('ISSUER_TOKEN_UNREADABLE', `读取 dmi_ 根凭据失败: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  async requestControl(method, pathname, body) {
    const token = this.readIssuerToken();
    if (!token) {
      throw new DreammateAuthError('ISSUER_TOKEN_MISSING', '未找到 dmi_ 根凭据（~/.1agents/auth/issuer.token 或 DREAMMATE_ISSUER_TOKEN）');
    }
    const url = `${this.accessUrl}${pathname}`;
    let response;
    try {
      response = await fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(this.options.requestTimeoutMs),
        redirect: 'error',
      });
    } catch (error) {
      throw new DreammateAuthError('AUTH_UNAVAILABLE', `无法连接 :36910 控制面（${url}）: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
    const text = await response.text();
    let payload;
    try {
      payload = text ? JSON.parse(text) : undefined;
    } catch {
      payload = undefined;
    }
    if (!response.ok) {
      const code = (payload && (payload.error_code ?? payload.code)) || `HTTP_${response.status}`;
      const message = (payload && (payload.error ?? payload.message)) || `控制面返回 HTTP ${response.status}`;
      throw new DreammateAuthError(code, message.startsWith(code) ? message : `${code}: ${message}`, { status: response.status });
    }
    return payload;
  }

  // ---------------------------------------------------------------------
  // §5.2 契约方法
  // ---------------------------------------------------------------------

  /**
   * 幂等 upsert：同 sessionId 有活跃 dms_ → 原地刷新 scope 复用 jti（不换 token）；
   * 若不存在活跃 dms_（且未被显式吊销封禁）→ 签发新 dms_ 并写本地 Map 缓存。
   */
  async ensureSessionToken(input) {
    if (!input || typeof input !== 'object') throw new TypeError('ensureSessionToken input must be an object');
    const sessionId = input.sessionId;
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId 必填');
    const body = {
      sessionId,
      scope: input.scope,
      issuer: input.issuer ?? 'dsh-plugin',
      ...(input.originSessionId !== undefined ? { originSessionId: input.originSessionId } : {}),
      ...(input.roleLayer !== undefined ? { roleLayer: input.roleLayer } : {}),
      ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
      ...(input.superagentId !== undefined ? { superagentId: input.superagentId } : {}),
      ...(input.projectRoot !== undefined ? { projectRoot: input.projectRoot } : {}),
      ...(input.ttlSec !== undefined ? { ttlSec: input.ttlSec } : {}),
    };
    let result;
    try {
      result = await this.requestControl('POST', '/auth/tokens/ensure-session', body);
    } catch (error) {
      if (error instanceof DreammateAuthError && error.code === 'TOKEN_REVOKED') {
        this.revokedSessions.add(sessionId);
        this.#forgetCachedSession(sessionId);
      }
      throw error;
    }
    let token = typeof result?.token === 'string' ? result.token : undefined;
    if (!token) {
      const cached = this.cache.get(sessionId);
      if (cached && cached.jti === result.jti) token = cached.token;
    }
    if (typeof token !== 'string' || !token) {
      // M11：绝不静默 rotate（会立刻作废其他持有者手里的 dms_）；插件重载应命中 0600 会话缓存。
      throw new DreammateAuthError(
        'TOKEN_PLAINTEXT_UNAVAILABLE',
        `会话 ${sessionId} 的活跃 dms_ 没有本地明文缓存；拒绝静默 rotate`,
      );
    }
    this.cache.set(sessionId, { jti: result.jti, token, sessionId });
    this.#recordCacheUpdate(sessionId);
    this.#persistTokenCache();
    this.revokedSessions.delete(sessionId);
    return { jti: result.jti, created: result.created === true };
  }

  /**
   * 若本地缓存未命中，先向 :36910 查询 `GET /auth/tokens?sessionId=<id>&tokenType=session`，
   * 取未吊销、未过期的活跃记录 jti 再 PATCH 原地热更新 Scope（M11：插件重载后仍生效）。
   * 确实没有活跃记录才返回 { updated: false }。
   */
  async updateScope(sessionId, scope) {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId 必填');
    if (this.revokedSessions.has(sessionId)) return { updated: false };
    let jti = this.cache.get(sessionId)?.jti;
    if (!jti) {
      const query = new URLSearchParams({ sessionId, tokenType: 'session' }).toString();
      const listed = await this.requestControl('GET', `/auth/tokens?${query}`);
      const items = Array.isArray(listed?.items) ? listed.items : [];
      const now = Date.now();
      const active = items.find(record => record && typeof record.jti === 'string' && !record.revoked_at
        && (record.expires_at === null || record.expires_at === undefined || Date.parse(record.expires_at) > now));
      jti = active?.jti;
      if (!jti) return { updated: false };
    }
    await this.requestControl('PATCH', `/auth/tokens/${encodeURIComponent(jti)}/scope`, { scope });
    return { updated: true, jti };
  }

  /** 幂等按 sessionId 吊销并清本地缓存 + 本地封禁。 */
  async revokeSession(sessionId, reason) {
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('sessionId 必填');
    const result = await this.requestControl('POST', '/auth/tokens/revoke-by-session', {
      sessionId,
      ...(reason !== undefined ? { reason } : {}),
    });
    this.cache.delete(sessionId);
    this.#recordCacheDelete(sessionId);
    this.#persistTokenCache();
    this.revokedSessions.add(sessionId);
    return { revokedCount: Number(result?.revokedCount) || 0 };
  }

  /** 幂等按 jobId 吊销 L3 dmt_（供 1ACP 在任务终态调用）。 */
  async revokeJob(jobId, reason) {
    if (typeof jobId !== 'string' || !jobId) throw new Error('jobId 必填');
    // 本地封禁必须先于控制面请求生效：即使控制面短暂不可用，终态任务也绝不能被静默重签。
    this.revokedJobs.add(jobId);
    this.#forgetTaskTokensForJob(jobId);
    const result = await this.requestControl('POST', '/auth/tokens/revoke-by-job', {
      jobId,
      ...(reason !== undefined ? { reason } : {}),
    });
    return { revokedCount: Number(result?.revokedCount) || 0 };
  }

  /** 单条秒级吊销（DELETE /auth/tokens/:jti）。 */
  async revokeToken(jti, reason) {
    if (typeof jti !== 'string' || !jti) throw new Error('jti 必填');
    const result = await this.requestControl('DELETE', `/auth/tokens/${encodeURIComponent(jti)}`, {
      ...(reason !== undefined ? { reason } : {}),
    });
    let removed = false;
    for (const [sessionId, cached] of this.cache) {
      if (cached.jti === jti) {
        this.cache.delete(sessionId);
        this.#recordCacheDelete(sessionId);
        removed = true;
      }
    }
    if (this.#forgetTaskTokensForJti(jti) > 0) removed = true;
    if (removed) this.#persistTokenCache();
    return { revoked: result?.revoked === true, revokedAt: result?.revoked_at };
  }

  // ---------------------------------------------------------------------
  // §5.2 L2 懒签发 / 防吊销绕过
  // ---------------------------------------------------------------------

  /**
   * DSH 原生 ctx.tools execute(args, exec) 的会话凭据解析：
   * 1. SessionId 只取不可伪造的 `exec.agent.id`；header 取 `exec.agent.session.header`；
   * 2. 本地缓存命中直接返回；
   * 3. 本地已标记 revoked → 直接抛 TOKEN_REVOKED（绝不重新签发）；
   * 4. 否则按安全最小默认 Scope 懒签发 dms_（roleLayer: 'L2'）。
   *
   * 可选的第二个参数 `execution`（1ACP `executionForSession(sessionId)` 的返回）：
   * - 含非空 jobId → L3 dmt_（按 attempt 缓存、并发 single-flight、终态吊销后本地封禁）；
   * - 存在但无 jobId → 经 resolveForAcpContext 走受限 dms_（readOnly 硬锁不被忽略）。
   *
   * @returns {Promise<{ sessionId: string, jti: string, token: string, tokenType?: string,
   *   traceId?: string, jobId?: string, attemptId?: string, expiresAtMs?: number }>}
   */
  async resolveTokenForDshTool(exec, execution = undefined) {
    const sessionId = exec?.agent?.id;
    if (typeof sessionId !== 'string' || !sessionId) {
      throw new DreammateAuthError('SESSION_ID_MISSING', '无法从 exec.agent.id 取得不可伪造的 SessionId');
    }
    if (execution !== null && typeof execution === 'object' && !Array.isArray(execution)) {
      const jobId = nonEmptyString(execution.jobId);
      if (jobId) {
        return this.#resolveTaskTokenForDshTool({ exec, sessionId, execution, jobId });
      }
      return this.#resolveScopedSessionTokenForDshTool({ exec, sessionId, execution });
    }
    // 有可信调用层透传就采纳；没有则按调用生成（§6.1：dms_ 可回退默认或按调用生成）。
    const traceId = traceIdFromExec(exec) ?? `dmtr_${randomUUID()}`;
    const cached = this.cache.get(sessionId);
    if (cached) return { sessionId, jti: cached.jti, token: cached.token, traceId };
    if (this.revokedSessions.has(sessionId)) {
      throw new DreammateAuthError('TOKEN_REVOKED', `会话 ${sessionId} 的 dms_ 已被吊销，禁止静默重新签发`);
    }
    const header = exec?.agent?.session?.header ?? {};
    const cwd = nonEmptyString(header?.cwd);
    const scope = buildLazySessionScope({ cwd });
    const input = { sessionId, roleLayer: 'L2', scope };
    if (cwd) input.projectRoot = cwd;
    if (nonEmptyString(header?.parentSession)) input.originSessionId = header.parentSession;
    const { jti } = await this.ensureSessionToken(input);
    const issued = this.cache.get(sessionId);
    if (!issued) throw new DreammateAuthError('TOKEN_MISSING', '懒签发后本地缓存缺失 dms_');
    return { sessionId, jti: issued.jti ?? jti, token: issued.token, traceId };
  }

  /** execution 存在但无 jobId：走 ACP 的受限签发/复用路径，保证 readOnly 硬锁不被忽略。 */
  async #resolveScopedSessionTokenForDshTool({ exec, sessionId, execution }) {
    if (this.revokedSessions.has(sessionId)) {
      throw new DreammateAuthError('TOKEN_REVOKED', `会话 ${sessionId} 的 dms_ 已被吊销，禁止静默重新签发`);
    }
    const header = exec?.agent?.session?.header ?? {};
    const cwd = nonEmptyString(header?.cwd);
    const traceId = traceIdFromExec(exec) ?? `dmtr_${randomUUID()}`;
    const originSessionId = nonEmptyString(execution.originSessionId) ?? nonEmptyString(header?.parentSession);
    const normalizedExecution = originSessionId !== undefined && execution.originSessionId === undefined
      ? { ...execution, originSessionId }
      : execution;
    const resolved = await this.resolveForAcpContext({
      sessionId,
      ...(cwd !== undefined ? { cwd } : {}),
      traceId,
      execution: normalizedExecution,
    });
    if (!resolved || typeof resolved.token !== 'string' || !resolved.token) {
      throw new DreammateAuthError('TOKEN_MISSING', `会话 ${sessionId} 的受限执行上下文未返回可用凭据`);
    }
    return { ...resolved, sessionId, traceId };
  }

  /** 含 jobId 的 execution：按 (sessionId, jobId, attemptId) 签发/复用 dmt_。 */
  async #resolveTaskTokenForDshTool({ exec, sessionId, execution, jobId }) {
    if (this.revokedJobs.has(jobId)) {
      throw new DreammateAuthError('TOKEN_REVOKED', `任务 ${jobId} 的 dmt_ 已被吊销，禁止静默重新签发`);
    }
    const header = exec?.agent?.session?.header ?? {};
    const attemptId = nonEmptyString(execution.attemptId);
    const key = taskTokenCacheKey(sessionId, jobId, attemptId);
    const cached = this.taskTokenCache.get(key);
    if (cached) {
      if (cached.expiresAtMs > Date.now()) return taskGrantFromRecord(cached);
      this.taskTokenCache.delete(key);
    }

    let flight = this.taskTokenFlights.get(key);
    if (!flight) {
      const cwd = nonEmptyString(header?.cwd);
      const originSessionId = nonEmptyString(execution.originSessionId) ?? nonEmptyString(header?.parentSession);
      const normalizedExecution = originSessionId !== undefined && execution.originSessionId === undefined
        ? { ...execution, originSessionId }
        : execution;
      const execTraceId = traceIdFromExec(exec);
      flight = (async () => {
        const resolved = await this.resolveForAcpContext({
          sessionId,
          ...(cwd !== undefined ? { cwd } : {}),
          ...(execTraceId !== undefined ? { traceId: execTraceId } : {}),
          execution: normalizedExecution,
        });
        if (!resolved || typeof resolved.token !== 'string' || !resolved.token) {
          throw new DreammateAuthError('TOKEN_MISSING', `任务 ${jobId} 的 dmt_ 签发后缺少明文`);
        }
        if (this.revokedJobs.has(jobId)) {
          // 签发在途时收到终态吊销：立即作废刚签出的 Token，绝不写入缓存。
          try { await this.revokeToken(resolved.jti, 'revoked during dmt_ issuance'); } catch { /* best effort */ }
          throw new DreammateAuthError('TOKEN_REVOKED', `任务 ${jobId} 的 dmt_ 已被吊销，禁止静默重新签发`);
        }
        const lockedTraceId = isTraceIdUsable(resolved.traceId)
          ? resolved.traceId
          : isTraceIdUsable(resolved.lockedTraceId)
            ? resolved.lockedTraceId
            : isTraceIdUsable(execution.traceId)
              ? execution.traceId
              : (execTraceId ?? `dmtr_${randomUUID()}`);
        const parsedExpiry = typeof resolved.expires_at === 'string' ? Date.parse(resolved.expires_at) : NaN;
        const expiresAtMs = Number.isFinite(resolved.expiresAtMs)
          ? resolved.expiresAtMs
          : (Number.isFinite(parsedExpiry) ? parsedExpiry : Date.now() + 7200 * 1000);
        const record = {
          sessionId,
          jobId,
          ...(attemptId !== undefined ? { attemptId } : {}),
          jti: resolved.jti,
          token: resolved.token,
          traceId: lockedTraceId,
          expiresAtMs,
        };
        this.taskTokenCache.set(key, record);
        return taskGrantFromRecord(record);
      })();
      this.taskTokenFlights.set(key, flight);
    }
    try {
      return await flight;
    } finally {
      if (this.taskTokenFlights.get(key) === flight) this.taskTokenFlights.delete(key);
    }
  }

  /**
   * 数据面鉴权失败后的本地状态维护（由 DSH 工具通路 / ACP 调用方在拿到 401 后调用）：
   * - TOKEN_REVOKED → 清缓存 + 本地封禁（不回退、不重签）；
   * - TOKEN_INVALID / TOKEN_EXPIRED → 只清缓存（TOKEN_EXPIRED 的合法长会话可由 ensure 受控续签）。
   * - 传入 jobId 时只作用于该 L3 job（dmt_ 缓存），不误封禁 sessionId 的 L2 dms_ 映射。
   */
  noteDataPlaneAuthError(sessionId, code, jobId = undefined) {
    const taskJobId = nonEmptyString(jobId);
    if (taskJobId) {
      if (code === 'TOKEN_REVOKED') {
        this.revokedJobs.add(taskJobId);
        this.#forgetTaskTokensForJob(taskJobId);
        return;
      }
      if (code === 'TOKEN_INVALID' || code === 'TOKEN_EXPIRED') {
        this.#forgetTaskTokensForJob(taskJobId);
      }
      return;
    }
    if (typeof sessionId !== 'string' || !sessionId) return;
    if (code === 'TOKEN_REVOKED') {
      this.cache.delete(sessionId);
      this.#recordCacheDelete(sessionId);
      this.revokedSessions.add(sessionId);
      this.#persistTokenCache();
      return;
    }
    if (code === 'TOKEN_INVALID' || code === 'TOKEN_EXPIRED') {
      this.cache.delete(sessionId);
      this.#recordCacheDelete(sessionId);
      this.#persistTokenCache();
    }
  }

  /** 本地是否留有该 session 的活跃缓存（测试/诊断）。 */
  hasSession(sessionId) {
    return this.cache.has(sessionId);
  }

  /** 读取当前缓存的 dms_ 明文（仅进程内可信调用方）。 */
  getCachedSessionToken(sessionId) {
    const cached = this.cache.get(sessionId);
    return cached ? { jti: cached.jti, token: cached.token, sessionId: cached.sessionId } : undefined;
  }

  isSessionRevoked(sessionId) {
    return this.revokedSessions.has(sessionId);
  }

  isJobRevoked(jobId) {
    return this.revokedJobs.has(jobId);
  }

  // ---------------------------------------------------------------------
  // §5.3 外部 ACP / L3 Worker 注入
  // ---------------------------------------------------------------------

  /**
   * 为 L3 Worker（execution.jobId 存在）签发 dmt_。
   * - 默认 TTL 7200s；
   * - sandboxMode === 'read-only' 时强制并入 readOnly: true（不可被 execution.scope 放宽）；
   * - 锁定 lockedTraceId / attemptId / jobId / sessionId / originSessionId / roleId / roleLayer / projectRoot。
   */
  async issueTaskToken(input) {
    if (!input || typeof input !== 'object') throw new TypeError('issueTaskToken input must be an object');
    const jobId = input.jobId;
    if (typeof jobId !== 'string' || !jobId) throw new Error('jobId 必填');
    if (this.revokedJobs.has(jobId)) {
      throw new DreammateAuthError('TOKEN_REVOKED', `任务 ${jobId} 的 dmt_ 已被吊销，禁止静默重新签发`);
    }
    const sessionId = nonEmptyString(input.sessionId) ?? nonEmptyString(input.originSessionId);
    if (!sessionId) throw new Error('dmt_ 需要 sessionId（context.sessionId 或 execution.originSessionId）');
    const lockedTraceId = isTraceIdUsable(input.traceId)
      ? input.traceId
      : `dmtr_${randomUUID()}`;

    const baseScope = input.scope === undefined
      ? buildLazySessionScope({ cwd: nonEmptyString(input.projectRoot) })
      : cloneScope(input.scope);
    if (input.sandboxMode === 'read-only') baseScope.readOnly = true;
    if (baseScope.readOnly === true) enforceReadOnlyScope(baseScope);

    const claims = {
      sessionId,
      jobId,
      lockedTraceId,
      ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
      ...(input.originSessionId !== undefined ? { originSessionId: input.originSessionId } : {}),
      roleLayer: input.roleLayer ?? 'L3',
      ...(input.roleId !== undefined ? { roleId: input.roleId } : {}),
      ...(input.projectRoot !== undefined ? { projectRoot: input.projectRoot } : {}),
      issuer: 'dsh-plugin',
    };
    const result = await this.requestControl('POST', '/auth/tokens', {
      tokenType: 'task',
      claims,
      scope: baseScope,
      ttlSec: input.ttlSec ?? 7200,
    });
    if (typeof result?.token !== 'string' || !result.token) throw new DreammateAuthError('TOKEN_MISSING', '控制面未返回 dmt_ 明文');
    if (!this.taskTokens.has(jobId)) this.taskTokens.set(jobId, new Set());
    this.taskTokens.get(jobId).add(result.jti);
    const issuedClaims = result.claims && typeof result.claims === 'object' ? result.claims : claims;
    const parsedExpiry = typeof result.expires_at === 'string' ? Date.parse(result.expires_at) : NaN;
    const expiresAtMs = Number.isFinite(parsedExpiry)
      ? parsedExpiry
      : Date.now() + (input.ttlSec ?? 7200) * 1000;
    return {
      token: result.token,
      jti: result.jti,
      expires_at: result.expires_at ?? null,
      claims: result.claims,
      scope: result.scope,
      lockedTraceId: isTraceIdUsable(issuedClaims.lockedTraceId) ? issuedClaims.lockedTraceId : lockedTraceId,
      expiresAtMs,
    };
  }

  /**
   * `oneagentsAcpMcp.resolve(context)` 的统一入口：按 context.execution 签发/复用。
   * - execution.jobId → dmt_（issueTaskToken）
   * - 否则有 sessionId → ensureSessionToken 复用或签发 dms_
   * 返回 { token, jti, tokenType } 或 undefined（无任何身份时）。
   */
  async resolveForAcpContext(context) {
    const execution = context?.execution;
    const executionScope = execution?.scope !== undefined ? cloneScope(execution.scope) : undefined;
    const sandboxReadOnly = execution?.sandboxMode === 'read-only';
    if (executionScope !== undefined && (sandboxReadOnly || executionScope.readOnly === true)) {
      enforceReadOnlyScope(executionScope);
    }
    if (execution && typeof execution === 'object' && nonEmptyString(execution.jobId)) {
      const issued = await this.issueTaskToken({
        jobId: execution.jobId,
        attemptId: execution.attemptId,
        traceId: execution.traceId ?? context?.traceId,
        sessionId: context?.sessionId ?? execution.originSessionId,
        originSessionId: execution.originSessionId,
        roleId: execution.roleId,
        roleLayer: execution.roleLayer ?? 'L3',
        projectRoot: execution.projectRoot ?? context?.cwd,
        sandboxMode: execution.sandboxMode,
        scope: executionScope,
      });
      const lockedTraceId = isTraceIdUsable(issued.claims?.lockedTraceId)
        ? issued.claims.lockedTraceId
        : (isTraceIdUsable(execution.traceId)
          ? execution.traceId
          : (isTraceIdUsable(context?.traceId) ? context.traceId : `dmtr_${randomUUID()}`));
      return {
        token: issued.token,
        jti: issued.jti,
        tokenType: 'task',
        scope: issued.scope,
        sessionId: context?.sessionId ?? execution.originSessionId,
        jobId: execution.jobId,
        ...(execution.attemptId !== undefined ? { attemptId: execution.attemptId } : {}),
        lockedTraceId,
        traceId: lockedTraceId,
        expiresAtMs: issued.expiresAtMs,
      };
    }
    const sessionId = nonEmptyString(context?.sessionId) ?? nonEmptyString(execution?.originSessionId);
    if (!sessionId) return undefined;
    const cwd = nonEmptyString(execution?.projectRoot) ?? nonEmptyString(context?.cwd);
    const scope = executionScope !== undefined ? executionScope : buildLazySessionScope({ cwd });
    if (sandboxReadOnly || scope.readOnly === true) enforceReadOnlyScope(scope);
    const ensured = await this.ensureSessionToken({
      sessionId,
      roleLayer: execution?.roleLayer === 'L1' ? 'L1' : 'L2',
      ...(execution?.roleId !== undefined ? { roleId: execution.roleId } : {}),
      ...(execution?.originSessionId !== undefined ? { originSessionId: execution.originSessionId } : {}),
      ...(cwd !== undefined ? { projectRoot: cwd } : {}),
      scope,
    });
    const cached = this.cache.get(sessionId);
    return { token: cached?.token, jti: ensured.jti, tokenType: 'session' };
  }
}

export function createDreammateSessionAuth(options = {}, env = process.env) {
  return new DreammateSessionAuthService(options, env);
}

export default DreammateSessionAuthService;
