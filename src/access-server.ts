/**
 * 本机访问控制面（:36910）。
 *
 * 「这台机器要不要在公网上可达」是本机的决定，所以控制面单独绑一个只听回环的端口：
 * 即使网关的数据面被反代挡在后面、或者有人从别处改配置，控制面也够不着。
 *
 * Phase B-1（v1.0 契约 §4）起，本控制面同时是 Token 控制面：
 *   - 所有 /auth/* 与既有 /access* 路由统一强制 `Authorization: Bearer dmi_<...>`（默认）；
 *   - 新增 /auth/tokens 全套签发 / 查询 / 热改 Scope / 续期 / 轮换 / 吊销路由；
 *   - 保持只监听回环、拒绝 Origin 与转发头、所有响应 Cache-Control: no-store。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  accessStatePath,
  accessTokenPath,
  defaultAccessState,
  generateToken,
  hashToken,
  isValidZone,
  maskToken,
  readAccessState,
  readTokenFile,
  removeTokenFile,
  verifyToken,
  writeAccessState,
  writeTokenFile,
  type AccessSnapshot,
  type AccessState,
} from './access-control.js';
import { AuthStore, AuthStoreError } from './auth-store.js';
import { isAuthMode, isRecord, isTokenType, type AuthMode, type TokenRecord, type TokenScope, type TokenType } from './auth-types.js';

/** 控制面端口。只听回环，不对外。 */
export const ACCESS_CONTROL_PORT = 36910;

export type AccessAction = 'enable' | 'disable' | 'rotate' | 'show-token';

export interface AccessControlOptions {
  port?: number;
  /** 只接受回环地址。 */
  host?: string;
  statePath?: string;
  tokenPath?: string;
  /** Phase B-1 认证根目录（默认 ~/.1agents/auth，0700）。 */
  authDir?: string;
  /** dmi_ 根凭据明文文件路径（默认 <authDir>/issuer.token）。 */
  issuerTokenPath?: string;
  /** 可选：token 注册表 / 认证状态 / 审计日志路径覆盖（测试隔离）。 */
  tokensPath?: string;
  authStatePath?: string;
  auditPath?: string;
  /** 默认 true：所有路由强制 dmi_ 鉴权；显式 false 仅供测试。 */
  requireIssuerAuth?: boolean;
  /** 测试可注入 AuthStore。 */
  authStore?: AuthStore;
  /** 可注入时钟（毫秒）。 */
  now?: () => number;
}

export interface AccessStatus {
  enabled: boolean;
  require_token_outside_zones: boolean;
  trusted_zones: string[];
  token_hint: string | null;
  token_present: boolean;
  created_at: string | null;
  rotated_at: string | null;
  corrupt: boolean;
}

function statusOf(snapshot: AccessSnapshot, tokenFile: string): AccessStatus {
  const token = readTokenFile(tokenFile);
  return {
    enabled: snapshot.public_access.enabled,
    require_token_outside_zones: snapshot.public_access.require_token_outside_zones,
    trusted_zones: snapshot.public_access.trusted_zones,
    token_hint: maskToken(token),
    token_present: Boolean(token),
    created_at: snapshot.public_access.created_at,
    rotated_at: snapshot.public_access.rotated_at,
    corrupt: snapshot.corrupt,
  };
}

function json(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage, limitBytes = 64 * 1024): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > limitBytes) throw new Error('请求体过大');
    chunks.push(buffer);
  }
  if (!size) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new Error('请求体必须是有效 JSON');
  }
}

function loopbackHost(host: string | undefined): string {
  const value = host ?? '127.0.0.1';
  if (value === 'localhost' || value === '::1' || value === '127.0.0.1') return '127.0.0.1';
  throw new Error('访问控制面只监听本机回环，不接受公网或局域网地址');
}

/** 控制面拒绝的请求头：浏览器 Origin 与一切转发头（防 DNS rebinding / 代理穿透）。 */
const FORBIDDEN_REQUEST_HEADERS: readonly string[] = [
  'origin',
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'via',
];

function forbiddenRequestHeader(headers: http.IncomingHttpHeaders): string | null {
  for (const name of FORBIDDEN_REQUEST_HEADERS) {
    if (headers[name] !== undefined) return name;
  }
  return null;
}

function bearerCredential(header: string | string[] | undefined): string | undefined {
  if (typeof header !== 'string') return undefined;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match?.[1];
}

function isApiError(error: unknown): error is AuthStoreError {
  return error instanceof AuthStoreError;
}

/**
 * `/auth/*` 的业务错误 → HTTP：AuthStoreError 自带 status/code；其余按 INVALID_ARGUMENT 400。
 */
function sendError(res: http.ServerResponse, error: unknown): void {
  if (isApiError(error)) {
    json(res, error.status, { error_code: error.code, error: error.message });
    return;
  }
  json(res, 400, { error_code: 'INVALID_ARGUMENT', error: error instanceof Error ? error.message : String(error) });
}

function requireObjectBody(value: unknown, message: string): Record<string, unknown> {
  if (!isRecord(value)) throw new AuthStoreError('INVALID_ARGUMENT', message);
  return value;
}

function parseBooleanQuery(value: string | null): boolean | undefined {
  if (value === null) return undefined;
  if (value === 'true' || value === '1') return true;
  if (value === 'false' || value === '0') return false;
  throw new AuthStoreError('INVALID_ARGUMENT', 'includeRevoked 必须是 true 或 false');
}

function parseLimitQuery(value: string | null): number | undefined {
  if (value === null) return undefined;
  if (!/^\d+$/.test(value)) throw new AuthStoreError('INVALID_ARGUMENT', 'limit 必须是正整数');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new AuthStoreError('INVALID_ARGUMENT', 'limit 必须是正整数');
  return parsed;
}

/**
 * 解析 `/auth/tokens/:jti[/suffix]` 的路径段。
 * 返回 undefined 表示不匹配；`suffix` 为空表示 token 本体。
 */
function parseTokenPath(pathname: string): { jti: string; suffix: string } | undefined {
  const match = /^\/auth\/tokens\/([^/]+)(?:\/([^/]+))?\/?$/.exec(pathname);
  if (!match) return undefined;
  try {
    return { jti: decodeURIComponent(match[1]!), suffix: match[2] ?? '' };
  } catch {
    return undefined;
  }
}

const AUTH_STORES = new WeakMap<http.Server, AuthStore>();

/** 取回 createAccessControl 内部创建的 AuthStore（测试/运维观察 legacyUnauthSummary 用）。 */
export function getAccessControlAuthStore(server: http.Server): AuthStore | undefined {
  return AUTH_STORES.get(server);
}

export function createAccessControl(options: AccessControlOptions = {}): http.Server {
  const statePath = options.statePath ?? accessStatePath();
  const tokenPath = options.tokenPath ?? accessTokenPath();
  const requireIssuerAuth = options.requireIssuerAuth !== false;
  const authStore = options.authStore ?? new AuthStore({
    authDir: options.authDir,
    issuerTokenPath: options.issuerTokenPath,
    tokensPath: options.tokensPath,
    statePath: options.authStatePath,
    auditPath: options.auditPath,
    now: options.now,
  });
  // 首次启动根凭据自举（0 手动）：issuer.token 不存在就自动生成 dmi_ 落盘 0600。
  if (requireIssuerAuth) authStore.ensureIssuerToken();

  const handleAuthRoute = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<boolean> => {
    const method = req.method ?? 'GET';
    const pathname = url.pathname;

    if (pathname === '/auth/tokens' && method === 'POST') {
      const body = requireObjectBody(await readJsonBody(req), '请求体必须是 JSON 对象');
      const tokenType = body.tokenType;
      if (!isTokenType(tokenType)) {
        throw new AuthStoreError('INVALID_ARGUMENT', 'tokenType 必须是 client、session 或 task');
      }
      if (!isRecord(body.claims)) throw new AuthStoreError('INVALID_ARGUMENT', 'claims 必须是对象');
      const issued = authStore.issueToken({
        tokenType: tokenType as TokenType,
        claims: body.claims,
        scope: body.scope as TokenScope | undefined,
        ttlSec: body.ttlSec as number | undefined,
        label: typeof body.label === 'string' ? body.label : (body.label === null ? null : undefined),
      });
      json(res, 201, {
        token: issued.token,
        jti: issued.jti,
        token_hint: issued.token_hint,
        tokenType: issued.tokenType,
        claims: issued.claims,
        scope: issued.scope,
        created_at: issued.created_at,
        expires_at: issued.expires_at,
        ...(issued.label !== null ? { label: issued.label } : {}),
      });
      return true;
    }

    if (pathname === '/auth/tokens' && method === 'GET') {
      const tokenType = url.searchParams.get('tokenType') ?? undefined;
      if (tokenType !== undefined && !isTokenType(tokenType)) {
        throw new AuthStoreError('INVALID_ARGUMENT', 'tokenType 必须是 client、session 或 task');
      }
      const includeRevoked = parseBooleanQuery(url.searchParams.get('includeRevoked')) === true;
      const items = authStore.listTokens({
        tokenType: tokenType as TokenType | undefined,
        clientId: url.searchParams.get('clientId') ?? undefined,
        sessionId: url.searchParams.get('sessionId') ?? undefined,
        jobId: url.searchParams.get('jobId') ?? undefined,
        includeRevoked,
      });
      json(res, 200, { items });
      return true;
    }

    if (pathname === '/auth/tokens/ensure-session' && method === 'POST') {
      const body = requireObjectBody(await readJsonBody(req), '请求体必须是 JSON 对象');
      if (typeof body.sessionId !== 'string' || !body.sessionId) {
        throw new AuthStoreError('INVALID_ARGUMENT', 'sessionId 必填');
      }
      if (!isRecord(body.scope)) throw new AuthStoreError('INVALID_ARGUMENT', 'scope 必须是对象');
      const result = authStore.ensureSessionToken({
        sessionId: body.sessionId,
        originSessionId: typeof body.originSessionId === 'string' ? body.originSessionId : undefined,
        roleLayer: body.roleLayer === 'L1' || body.roleLayer === 'L2' ? body.roleLayer : undefined,
        roleId: typeof body.roleId === 'string' ? body.roleId : undefined,
        superagentId: typeof body.superagentId === 'string' ? body.superagentId : undefined,
        projectRoot: typeof body.projectRoot === 'string' ? body.projectRoot : undefined,
        scope: body.scope as unknown as TokenScope,
        issuer: typeof body.issuer === 'string' ? body.issuer : undefined,
        ttlSec: body.ttlSec as number | undefined,
      });
      json(res, 200, {
        jti: result.jti,
        created: result.created,
        ...(result.token !== undefined ? { token: result.token } : {}),
        token_hint: result.record.token_hint,
        tokenType: result.record.tokenType,
        claims: result.record.claims,
        scope: result.record.scope,
        created_at: result.record.created_at,
        expires_at: result.record.expires_at,
      });
      return true;
    }

    if (pathname === '/auth/tokens/revoke-by-session' && method === 'POST') {
      const body = requireObjectBody(await readJsonBody(req), '请求体必须是 JSON 对象');
      if (typeof body.sessionId !== 'string' || !body.sessionId) {
        throw new AuthStoreError('INVALID_ARGUMENT', 'sessionId 必填');
      }
      const result = authStore.revokeBySession(body.sessionId, typeof body.reason === 'string' ? body.reason : undefined);
      json(res, 200, result);
      return true;
    }

    if (pathname === '/auth/tokens/revoke-by-job' && method === 'POST') {
      const body = requireObjectBody(await readJsonBody(req), '请求体必须是 JSON 对象');
      if (typeof body.jobId !== 'string' || !body.jobId) {
        throw new AuthStoreError('INVALID_ARGUMENT', 'jobId 必填');
      }
      const result = authStore.revokeByJob(body.jobId, typeof body.reason === 'string' ? body.reason : undefined);
      json(res, 200, result);
      return true;
    }

    if (pathname === '/auth/mode' && method === 'GET') {
      json(res, 200, { mode: authStore.getMode(), legacyUnauthSummary: authStore.getLegacyUnauthSummary() });
      return true;
    }

    if (pathname === '/auth/mode' && method === 'PATCH') {
      const body = requireObjectBody(await readJsonBody(req), '请求体必须是 JSON 对象');
      if (!isAuthMode(body.mode)) {
        throw new AuthStoreError('INVALID_ARGUMENT', 'mode 必须是 "audit" 或 "strict"');
      }
      json(res, 200, authStore.setMode(body.mode as AuthMode));
      return true;
    }

    if (pathname === '/auth/audit' && method === 'GET') {
      const sinceRaw = url.searchParams.get('since');
      const since = sinceRaw === null ? undefined : (/^\d+$/.test(sinceRaw) ? Number(sinceRaw) : sinceRaw);
      const items = authStore.queryAuditEvents({
        traceId: url.searchParams.get('traceId') ?? undefined,
        sessionId: url.searchParams.get('sessionId') ?? undefined,
        jobId: url.searchParams.get('jobId') ?? undefined,
        limit: parseLimitQuery(url.searchParams.get('limit')),
        since,
      });
      json(res, 200, { items });
      return true;
    }

    const parsed = parseTokenPath(pathname);
    if (parsed) {
      const { jti, suffix } = parsed;
      if (suffix === '' && method === 'GET') {
        const record = authStore.getToken(jti);
        if (!record) throw new AuthStoreError('NOT_FOUND', `Token 不存在: ${jti}`, 404);
        json(res, 200, record);
        return true;
      }
      if (suffix === '' && method === 'DELETE') {
        const body = await readJsonBody(req) as { reason?: unknown } | undefined;
        const record = authStore.revokeToken(jti, typeof body?.reason === 'string' ? body.reason : undefined);
        json(res, 200, { jti, revoked: true, revoked_at: record.revoked_at });
        return true;
      }
      if (suffix === 'scope' && method === 'PATCH') {
        const body = requireObjectBody(await readJsonBody(req), '请求体必须是 JSON 对象');
        if (!isRecord(body.scope)) throw new AuthStoreError('INVALID_ARGUMENT', 'scope 必须是对象');
        json(res, 200, authStore.updateScope(jti, body.scope as unknown as TokenScope));
        return true;
      }
      if (suffix === 'renew' && method === 'POST') {
        const body = await readJsonBody(req) as { extendSec?: unknown } | undefined;
        const extendSec = body?.extendSec === undefined ? 7200 : body.extendSec as number;
        json(res, 200, authStore.renewToken(jti, extendSec));
        return true;
      }
      if (suffix === 'rotate' && method === 'POST') {
        const body = await readJsonBody(req) as { graceSec?: unknown } | undefined;
        const graceSec = body?.graceSec === undefined ? 0 : body.graceSec as number;
        json(res, 200, authStore.rotateToken(jti, graceSec));
        return true;
      }
    }

    return false;
  };

  const server = http.createServer((req, res) => {
    void (async () => {
      res.setHeader('cache-control', 'no-store');
      try {
        // ① 拒绝 Origin 与转发头（在鉴权之前：这些请求根本不该到达控制面）。
        const forbidden = forbiddenRequestHeader(req.headers);
        if (forbidden) {
          return json(res, 403, { error_code: 'FORBIDDEN_HEADER', error: `控制面拒绝 ${forbidden} 请求头` });
        }

        // ② 强制 dmi_ 硬鉴权：所有 /auth/* 与既有 /access* 路由统一保护。
        if (requireIssuerAuth) {
          const credential = bearerCredential(req.headers.authorization);
          if (!credential) {
            return json(res, 401, { error_code: 'TOKEN_MISSING', error: '控制面要求 Authorization: Bearer dmi_<...>' });
          }
          if (!authStore.verifyIssuerToken(credential)) {
            return json(res, 401, { error_code: 'TOKEN_INVALID', error: 'dmi_ 根凭据无效' });
          }
        }

        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        const snapshot = readAccessState(statePath);

        if (url.pathname.startsWith('/auth/')) {
          const handled = await handleAuthRoute(req, res, url);
          if (handled) return;
          return json(res, 404, { error_code: 'NOT_FOUND', error: `no route: ${req.method} ${url.pathname}` });
        }

        if (req.method === 'GET' && url.pathname === '/access') {
          return json(res, 200, statusOf(snapshot, tokenPath));
        }

        if (req.method === 'POST' && url.pathname === '/access') {
          const body = await readJsonBody(req) as { action?: unknown } | undefined;
          const action = body?.action;
          if (action !== 'enable' && action !== 'disable' && action !== 'rotate' && action !== 'show-token') {
            return json(res, 400, { error: 'action 必须是 enable、disable、rotate 或 show-token' });
          }
          const state: AccessState = {
            version: snapshot.version,
            public_access: { ...snapshot.public_access },
          };

          if (action === 'enable') {
            let token = readTokenFile(tokenPath);
            if (!token) {
              token = generateToken();
              writeTokenFile(token, tokenPath);
              state.public_access.token_hash = hashToken(token);
              state.public_access.created_at = new Date().toISOString();
            }
            state.public_access.enabled = true;
            writeAccessState(state, statePath);
            return json(res, 200, { ...statusOf({ ...state, corrupt: false }, tokenPath), token });
          }

          if (action === 'disable') {
            state.public_access.enabled = false;
            writeAccessState(state, statePath);
            return json(res, 200, statusOf({ ...state, corrupt: false }, tokenPath));
          }

          if (action === 'rotate') {
            const token = generateToken();
            writeTokenFile(token, tokenPath);
            state.public_access.token_hash = hashToken(token);
            state.public_access.enabled = true;
            state.public_access.rotated_at = new Date().toISOString();
            if (!state.public_access.created_at) state.public_access.created_at = state.public_access.rotated_at;
            writeAccessState(state, statePath);
            return json(res, 200, { ...statusOf({ ...state, corrupt: false }, tokenPath), token });
          }

          // show-token：明文只在这一个出口出现，且只在文件还在时。
          const token = readTokenFile(tokenPath);
          if (!token) return json(res, 404, { error: '本机没有保存明文 token；用 rotate 生成一枚新的' });
          return json(res, 200, { ...statusOf({ ...state, corrupt: false }, tokenPath), token });
        }

        if (req.method === 'PATCH' && url.pathname === '/access/zones') {
          const body = await readJsonBody(req) as { trusted_zones?: unknown } | undefined;
          const zones = body?.trusted_zones;
          if (!Array.isArray(zones) || zones.some(zone => typeof zone !== 'string' || !isValidZone(zone))) {
            return json(res, 400, { error: 'trusted_zones 必须是裸 IP 或 CIDR 的数组' });
          }
          const state: AccessState = {
            version: snapshot.version,
            public_access: { ...snapshot.public_access, trusted_zones: zones.map(zone => zone.trim()) },
          };
          writeAccessState(state, statePath);
          return json(res, 200, statusOf({ ...state, corrupt: false }, tokenPath));
        }

        if (req.method === 'DELETE' && url.pathname === '/access/token') {
          removeTokenFile(tokenPath);
          const state: AccessState = {
            version: snapshot.version,
            public_access: { ...snapshot.public_access, enabled: false, token_hash: null },
          };
          writeAccessState(state, statePath);
          return json(res, 200, statusOf({ ...state, corrupt: false }, tokenPath));
        }

        return json(res, 404, { error: `no route: ${req.method} ${url.pathname}` });
      } catch (error) {
        sendError(res, error);
      }
    })();
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  AUTH_STORES.set(server, authStore);
  return server;
}

export async function startAccessControl(
  options: AccessControlOptions = {},
): Promise<{ server: http.Server; port: number; close: () => Promise<void>; authStore: AuthStore }> {
  const host = loopbackHost(options.host);
  const port = options.port ?? ACCESS_CONTROL_PORT;
  const server = createAccessControl(options);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const bound = server.address() as AddressInfo;
  return {
    server,
    port: bound.port,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
    // 便于测试/运维观察同一个 store（legacyUnauthSummary 是内存聚合）。
    authStore: getAccessControlAuthStore(server)!,
  };
}

/**
 * 数据面用这个判断一个请求要不要 token。
 *
 * 顺序：可信网段免 token；网段之外且开关打开时要求 token；
 * 开关关着时公网来源一律拿不到服务。
 */
export function requiresToken(snapshot: AccessSnapshot, clientIp: string, isLoopback: boolean, trusted: (ip: string) => boolean): boolean {
  if (isLoopback) return false;
  if (trusted(clientIp)) return false;
  if (!snapshot.public_access.enabled) return true;
  return snapshot.public_access.require_token_outside_zones;
}

/**
 * Phase B-1 M1：数据面统一 Bearer 中间件的公网准入复核（在 decidePublicAccess 放行之后执行）。
 *
 * - 既有 dmk_ 公网兼容：只有同时命中旧公网 token 哈希时才保留 trusted-full 兼容；伪造 dmk_ 一律拒绝；
 * - 其余任何已呈现 Bearer（dmc_/dms_/dmt_/dmi_/非法格式）：交给 Phase B verifyDataToken
 *   做精确 TOKEN_* 判定（含公网访问已关闭时的 403 也按既有栅栏由外层处理），绝不回流到 legacy-unauth。
 *
 * `verifyLoginToken` 返回 null 表示不是登录/数据面 Token；返回 `{ ok:false }` 表示应拒绝并回报精确错误码。
 */
export type PhaseBCredentialDecision =
  | { kind: 'public-legacy' }
  | { kind: 'token'; record: TokenRecord; errorCode?: undefined }
  | { kind: 'deny'; errorCode: 'TOKEN_INVALID' | 'TOKEN_EXPIRED' | 'TOKEN_REVOKED'; reason: string; matchedRecord?: TokenRecord }
  | null;

export function evaluatePhaseBPresentedCredential(
  presented: string | undefined,
  publicLegacyAuthorized: boolean,
  verifyLoginToken: (credential: string) => { ok: true; record: TokenRecord } | { ok: false; errorCode: 'TOKEN_INVALID' | 'TOKEN_EXPIRED' | 'TOKEN_REVOKED'; reason: string; matchedRecord?: TokenRecord },
): PhaseBCredentialDecision {
  if (!presented) return null;
  if (presented.startsWith('dmk_')) {
    return publicLegacyAuthorized ? { kind: 'public-legacy' } : { kind: 'deny', errorCode: 'TOKEN_INVALID', reason: 'dmk_ 不是有效的公网兼容 token' };
  }
  const verified = verifyLoginToken(presented);
  if (!verified.ok) {
    return {
      kind: 'deny', errorCode: verified.errorCode, reason: verified.reason,
      ...(verified.matchedRecord ? { matchedRecord: verified.matchedRecord } : {}),
    };
  }
  return { kind: 'token', record: verified.record };
}

export { defaultAccessState, readAccessState, verifyToken };
