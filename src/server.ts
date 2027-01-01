/**
 * node agent 的 HTTP 面。固定监听 36908。
 *
 * 它是整台机器对网络的唯一入口：外部节点探这一个端口就能知道这台机器上有什么，
 * 把 pull 探测的成本从「N 节点 × M 端口」降到「N × 1」。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { DEFAULT_PORTS, PROTOCOL_VERSION, type NodeManifest, type MethodDescriptor } from '@1agents/dreammate-network';
import { nodeIdentity } from './identity.js';
import { ServiceRegistry, type Registration, type RegisteredService } from './registry.js';
import { archiveSkill, type SkillDescriptorWithSource } from './skills.js';
import { parseEmbeddingAdvertisement } from './embedding-providers.js';
import { withRequestTimeout } from './request-timeout.js';
import { McpSourceError, McpSourceManager, type McpSourceManagerOptions } from './mcp-sources.js';
import { CatalogError } from './mcp-catalogs.js';
import { ToolNameError } from './mcp-tool-names.js';
import { createMcpHttpHandler, MCP_HTTP_PATH } from './mcp-http.js';
import { registeredSkillProvider, requiresLocalMethod, SkillProviderError } from './skill-provider.js';
import { deviceInfo, DEVICE_INFO_PROTOCOL } from './device-info.js';
import { parseTrustedProxyIps, resolveRequestOrigin, type RequestOrigin } from './request-origin.js';
import { accessStatePath, decidePublicAccess, readAccessState, verifyToken } from './access-control.js';
import { evaluatePhaseBPresentedCredential } from './access-server.js';
import { AuthStore } from './auth-store.js';
import {
  evaluateMethodInvoke,
  evaluateNodeAccess,
  evaluateServiceAccess,
  evaluateServiceSkillAccess,
  evaluateSkillAccess,
  filterServiceSkillEntriesForScope,
  generateTraceId,
  isMethodDescriptorReadOnly,
  resolveTraceId,
  type AuthContext,
  type SkillAccessTarget,
} from './auth-policy.js';
import type { VerifyDataTokenResult } from './auth-store.js';
import {
  isValidTraceId,
  type AuthErrorCode,
  type AuthMode,
  type AuditDecision,
  type AuditEventInput,
  type TokenRecord,
  type TokenScope,
} from './auth-types.js';

/** 固定端口。改它等于让全网的探测方同时失明。 */
export const NODE_AGENT_PORT: number = DEFAULT_PORTS['node-agent'];

export interface AgentOptions {
  port?: number;
  /**
   * 默认 0.0.0.0：agent 的存在意义就是让别的节点找到这台机器并经由它调用。
   * 服务内容仍由各服务自己把关；agent 只做发现与代理，不承担业务逻辑。
   */
  host?: string;
  registry?: ServiceRegistry;
  /** 关掉启动时的注册表重建（测试用）。 */
  rediscover?: boolean;
  /** Custom MCP connections are owned by this node, separately from the public registry. */
  mcpSources?: McpSourceManagerOptions;
  /**
   * 已登记的可信反向代理地址。只有它们说出来的客户端 IP 才采信。
   * 默认读 DREAMMATE_TRUSTED_PROXY_IPS。
   */
  trustedProxyIps?: string[];
  /**
   * 公网分区。默认关闭，避免测试读到本机真实的 access.json。
   * serveAgent 会打开它。
   */
  enforcePublicAccess?: boolean;
  /** 覆盖 ~/.1agents/access.json，测试用。 */
  accessStatePath?: string;
  /** 常驻网关自带的本机 Streamable HTTP MCP 入口（不需要额外 stdio 桥接进程）。 */
  mcpHttp?: {
    /** 覆盖工具回连的网关地址；默认指向本进程实际监听的 127.0.0.1 端口。 */
    agentUrl?: string;
    /** 只暴露这些工具名；本机管理工具始终排除。 */
    allowedTools?: readonly string[];
  };
  /** Phase B-1: 注入的 AuthStore（测试隔离）；传入即启用数据面 Token 鉴权。 */
  authStore?: AuthStore;
  /** Phase B-1: 认证根目录（默认 ~/.1agents/auth）；传入即启用数据面 Token 鉴权。 */
  authDir?: string;
  /** Phase B-1: 显式开启数据面 Token 鉴权（daemon 用）。默认 false，旧单测不受宿主机状态影响。 */
  enforceTokenAuth?: boolean;
}

const json = (res: http.ServerResponse, status: number, body: unknown): void => {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
};

/** Phase B-1 401：统一带 WWW-Authenticate: Bearer 与 Cache-Control: no-store；/mcp 走 JSON-RPC error.data.code。 */
function sendAuthError(res: http.ServerResponse, errorCode: AuthErrorCode, message: string, isMcp: boolean): void {
  res.setHeader('www-authenticate', 'Bearer');
  res.setHeader('cache-control', 'no-store');
  if (isMcp) {
    const payload = JSON.stringify({
      jsonrpc: '2.0',
      id: null,
      error_code: errorCode,
      error: { code: -32001, message: `${errorCode}: ${message}`, data: { code: errorCode, error_code: errorCode } },
    });
    res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
    return;
  }
  const payload = JSON.stringify({ error_code: errorCode, error: message });
  res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload) });
  res.end(payload);
}

const gzipAsync = promisify(gzip);

/**
 * S2：公网（可信网段之外）可用的 Phase B 数据面凭据。
 * - dmc_ 只有 clientKind === 'external' 才是远程凭据；local-cli / local-ide / host 是本机凭据，
 *   不允许从公网使用（既有语义保持不变）。
 * - dms_ / dmt_ 是会话 / 任务令牌，本就服务于远端 Agent。
 * 过期 / 已吊销的记录同样按本函数判定：它们必须进入 Phase B 统一鉴权分支，
 * 才能拿到精确的 401 与完整身份审计，而不是被旧公网门提前拦成模糊 401。
 */
function isRemotePhaseBCredential(record: TokenRecord | undefined): boolean {
  if (!record) return false;
  if (record.tokenType === 'session' || record.tokenType === 'task') return true;
  return record.tokenType === 'client' && record.claims.clientKind === 'external';
}

/** 公网来源携带的 Phase B 凭据形态：即使本机不认识，也必须进入统一鉴权拿精确 TOKEN_*。 */
function isPhaseBPresentedCredential(token: string): boolean {
  return /^dm[csit]_/.test(token);
}

/** Large vectors and skill catalogs negotiate compression with the same JSON schema. */
async function compressedJson(req: http.IncomingMessage, res: http.ServerResponse, body: unknown) {
  const compact = Buffer.from(JSON.stringify(body));
  const acceptsGzip = (req.headers['accept-encoding'] ?? '').split(',').some(entry => {
    const [name, ...parameters] = entry.trim().toLowerCase().split(';');
    return name === 'gzip' && !parameters.some(parameter => /^\s*q\s*=\s*0(?:\.0*)?\s*$/.test(parameter));
  });
  const payload = acceptsGzip ? await gzipAsync(compact) : compact;
  if (res.destroyed) return;
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': payload.length,
    vary: 'Accept-Encoding', ...(acceptsGzip ? { 'content-encoding': 'gzip' } : {}) });
  res.end(payload);
}

/** Strong conditional token for a registry snapshot, independent of the service implementation. */
function serviceEtag(service: RegisteredService): string {
  return `"${createHash('sha256').update(JSON.stringify(service)).digest('hex')}"`;
}

/**
 * 报备只接受来自本机的请求。
 *
 * 否则网络上任何人都能往你的节点里塞一个假服务，把调用方引到别处去——
 * 服务报备和 MCP 数据源管理都沿用这个本机写入边界。
 *
 * 判定本身在 request-origin.ts：只看 socket 对端地址会被反向代理绕过，
 * 经过转发的请求一律不算本机请求。
 */

function readBody(req: http.IncomingMessage, limitBytes = 64 * 1024): Promise<string> {
  // 超限之后仍要把剩下的请求体读完（丢弃即可），然后回 413。
  // 旧实现在这里直接 req.destroy()：连接被撕断，客户端只看到 ECONNRESET，
  // 分不清「报备体太大」和「agent 没运行」——这正是 64 KiB 暗墙的成因。
  // 读完再回应的另一个好处是响应能完整送达，连接也能正常复用。
  const HARD_CEILING = 8 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limitBytes) {
        tooLarge = true;
        chunks.length = 0;
        if (size > HARD_CEILING) {
          reject(new RequestBodyTooLargeError(`request body exceeds ${limitBytes} bytes`));
          req.destroy();
        }
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        reject(new RequestBodyTooLargeError(`request body exceeds ${limitBytes} bytes`));
        return;
      }
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
  });
}

class EmbeddingRequestError extends Error {
  constructor(message: string, readonly status: number) { super(message); }
}

/**
 * 请求体超限。必须回 413，不能断开连接——断开的话客户端只会看到 ECONNRESET，
 * 根本不知道是「报备体太大」，会误以为是 agent 没运行。
 */
class RequestBodyTooLargeError extends Error {
  constructor(message: string, readonly status = 413) { super(message); }
}

/** Bound this protocol separately from generic business-method request bodies. */
function readEmbeddingBody(req: http.IncomingMessage): Promise<string> {
  const limit = 256 * 1024;
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    const cleanup = () => {
      req.off('data', data);
      req.off('end', end);
      req.off('error', error);
      req.off('aborted', aborted);
    };
    const error = (cause: Error) => { cleanup(); reject(cause); };
    const aborted = () => error(new Error('Embedding client disconnected'));
    const data = (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        chunks.length = 0;
        cleanup();
        req.resume();
        reject(new EmbeddingRequestError('Embedding request exceeds 256 KiB', 413));
      } else chunks.push(chunk);
    };
    const end = () => { cleanup(); resolve(Buffer.concat(chunks).toString('utf8')); };
    req.on('data', data);
    req.on('end', end);
    req.on('error', error);
    req.on('aborted', aborted);
  });
}

function embeddingPayload(raw: string, model: string): { model: string; texts: string[]; input_type: 'query' | 'document' } {
  let body: unknown;
  try { body = JSON.parse(raw); } catch { throw new EmbeddingRequestError('Embedding request must be valid JSON', 400); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new EmbeddingRequestError('Embedding request must be an object', 400);
  const entry = body as Record<string, unknown>;
  if (Object.keys(entry).some(key => !['model', 'texts', 'input_type'].includes(key))) {
    throw new EmbeddingRequestError('Embedding request only accepts model, texts and input_type', 400);
  }
  if (entry.model !== undefined && entry.model !== model) throw new EmbeddingRequestError('Requested model does not match the registered provider', 400);
  if (!Array.isArray(entry.texts) || entry.texts.length < 1 || entry.texts.length > 64
    || entry.texts.some(text => typeof text !== 'string' || !text.trim() || text.length > 8192)) {
    throw new EmbeddingRequestError('texts must contain 1..64 non-empty strings of at most 8192 characters', 400);
  }
  if (entry.input_type !== 'query' && entry.input_type !== 'document') throw new EmbeddingRequestError('input_type must be query or document', 400);
  return { model, texts: entry.texts as string[], input_type: entry.input_type };
}

async function proxyEmbedding(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  service: RegisteredService,
  canAccess: () => boolean,
): Promise<void> {
  if (service.metadata?.enabled === false || service.liveness === 'down') {
    return json(res, 503, { error: 'Embedding provider is disabled or down' });
  }
  if (!Number.isInteger(service.port) || service.port! < 1 || service.port! > 65535
    || (service.execution !== undefined && service.execution !== 'http') || service.command !== undefined) {
    return json(res, 503, { error: 'Embedding provider requires a registered local HTTP port without a CLI command' });
  }
  const rawAdvertisement = service.metadata?.embedding_provider;
  if (rawAdvertisement === undefined) return json(res, 404, { error: 'Service does not advertise an embedding provider' });
  const advertisement = parseEmbeddingAdvertisement(service);
  if (!advertisement) {
    const notReady = rawAdvertisement && typeof rawAdvertisement === 'object' && (rawAdvertisement as { ready?: unknown }).ready === false;
    return json(res, notReady ? 503 : 400, { error: notReady ? 'Embedding provider is not ready' : 'Invalid embedding provider advertisement' });
  }
  const disconnected = new AbortController();
  const abort = () => disconnected.abort(new DOMException('Embedding client disconnected', 'AbortError'));
  const close = () => { if (!res.writableEnded) abort(); };
  req.on('aborted', abort);
  res.on('close', close);
  try {
    if (req.aborted || res.destroyed) return;
    const payload = embeddingPayload(await readEmbeddingBody(req), advertisement.model);
    if (disconnected.signal.aborted || req.aborted || res.destroyed) return;
    // A body may arrive slowly while the provider is switched back to local.
    // Recheck the current owner/registration policy before waking the model.
    if (!canAccess()) return json(res, 404, { error: 'no such service' });
    const result = await withRequestTimeout(async deadline => {
      const response = await fetch(`http://127.0.0.1:${service.port}/embed`, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload), signal: AbortSignal.any([deadline, disconnected.signal]),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Embedding upstream returned HTTP ${response.status}`);
      }
      const data = await response.json() as { model?: unknown; embeddings?: unknown; encoding?: unknown } | null;
      if (!data || data.model !== `${advertisement.model}@${advertisement.revision}` || data.encoding !== advertisement.encoding
        || !Array.isArray(data.embeddings) || data.embeddings.length !== payload.texts.length) {
        throw new Error('Embedding upstream response does not match the registered model, encoding or batch size');
      }
      return { model: data.model, embeddings: data.embeddings, encoding: data.encoding };
    }, 60000);
    if (!disconnected.signal.aborted && !res.destroyed) await compressedJson(req, res, result);
  } catch (error) {
    if (disconnected.signal.aborted || res.destroyed) return;
    const timeout = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const status = error instanceof EmbeddingRequestError ? error.status : timeout ? 504 : 502;
    json(res, status, { error: error instanceof Error ? error.message : String(error), kind: timeout ? 'timeout' : status >= 500 ? 'upstream' : 'request' });
  } finally {
    req.off('aborted', abort);
    res.off('close', close);
  }
}

function validate(body: unknown): Registration {
  if (typeof body !== 'object' || body === null) throw new Error('body must be an object');
  const entry = body as Partial<Registration>;
  if (!entry.id?.trim()) throw new Error('missing id');
  if (entry.port !== undefined) {
    if (typeof entry.port !== 'number' || entry.port < 1 || entry.port > 65535) {
      throw new Error('port must be 1-65535');
    }
  } else if (entry.execution !== 'cli' && !entry.command) {
    throw new Error('port is required unless execution is "cli" or command is provided');
  }
  if (entry.execution !== undefined && !['cli', 'http', 'hybrid'].includes(entry.execution)) {
    throw new Error('execution must be "cli", "http", or "hybrid"');
  }
  if (entry.command !== undefined && (typeof entry.command !== 'string' || !entry.command.trim())) {
    throw new Error('command must be a non-empty string');
  }
  if (entry.lifecycle !== undefined && (typeof entry.lifecycle !== 'object' || entry.lifecycle === null)) {
    throw new Error('lifecycle must be an object');
  }
  if (entry.capabilities !== undefined && !Array.isArray(entry.capabilities)) {
    throw new Error('capabilities must be an array');
  }
  const localMethods = entry.metadata?.local_only_methods;
  if (localMethods !== undefined && (!Array.isArray(localMethods)
    || localMethods.some(method => typeof method !== 'string' || !method.trim()))) {
    throw new Error('metadata.local_only_methods must be an array of non-empty method names');
  }
  if (entry.reachability && entry.reachability !== 'localhost' && entry.reachability !== 'network') {
    throw new Error('reachability must be "localhost" or "network"');
  }
  if (entry.sharing !== undefined && entry.sharing !== 'local' && entry.sharing !== 'network') {
    throw new Error('sharing must be "local" or "network"');
  }
  if (entry.methods !== undefined) {
    if (typeof entry.methods !== 'object' || entry.methods === null || Array.isArray(entry.methods)) {
      throw new Error('methods must be an object');
    }
    for (const [mName, mDesc] of Object.entries(entry.methods)) {
      if (!mDesc || typeof mDesc !== 'object') {
        throw new Error(`method "${mName}" must be an object`);
      }
      const desc = mDesc as MethodDescriptor;
      if (typeof desc.description !== 'string' || !desc.description.trim()) {
        throw new Error(`method "${mName}" requires a non-empty description`);
      }
      if (!desc.parameters || typeof desc.parameters !== 'object' || desc.parameters.type !== 'object') {
        throw new Error(`method "${mName}" parameters must be an object schema with type: "object"`);
      }
    }
  }
  if (entry.skills !== undefined) {
    if (typeof entry.skills !== 'string' && (typeof entry.skills !== 'object' || entry.skills === null)) {
      throw new Error('skills must be an object, array or directory path');
    }
  }
  return entry as Registration;
}

interface ExecutionResult {
  status: number;
  data: unknown;
}

async function executeViaCli(
  command: string,
  payload: { method: string; capability?: string; params?: unknown },
  timeoutMs = 120_000,
): Promise<ExecutionResult> {
  return new Promise((resolve) => {
    let resolved = false;
    const proc = spawn(command, ['invoke'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env },
    });

    let stdout = '';
    let stderr = '';

    const timer = setTimeout(() => {
      if (resolved) return;
      resolved = true;
      proc.kill('SIGTERM');
      resolve({
        status: 504,
        data: { error: `CLI command "${command} invoke" timed out after ${timeoutMs}ms` },
      });
    }, timeoutMs);

    proc.stdout.on('data', (d) => {
      stdout += d.toString();
    });
    proc.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    proc.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      resolve({
        status: 502,
        data: { error: `Failed to spawn CLI "${command}": ${err.message}` },
      });
    });

    proc.on('close', (code) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);

      if (code !== 0) {
        try {
          const parsedErr = JSON.parse(stdout.trim() || stderr.trim());
          return resolve({ status: 500, data: parsedErr });
        } catch {
          return resolve({
            status: 500,
            data: { error: `CLI "${command} invoke" exited with code ${code}: ${stderr || stdout}` },
          });
        }
      }

      const trimmed = stdout.trim();
      try {
        const parsed = JSON.parse(trimmed);
        return resolve({ status: 200, data: parsed });
      } catch {
        // 容错兜底：尝试从输出中提取完整的 JSON 对象或数组
        const match = trimmed.match(/(\{[\s\S]*\}|\[[\s\S]*\])/);
        if (match) {
          try {
            const parsed = JSON.parse(match[1]!);
            return resolve({ status: 200, data: parsed });
          } catch {}
        }
        resolve({
          status: 502,
          data: {
            error: `CLI "${command} invoke" output is not valid JSON: ${stdout.slice(0, 500)}`,
            raw: stdout,
          },
        });
      }
    });

    proc.stdin.write(JSON.stringify(payload));
    proc.stdin.end();
  });
}

/** §7 预留：转发到下游 HTTP 服务时注入的只读审计头（绝不转发调用方原始 Authorization）。 */
interface DownstreamAuditHeaders {
  traceId?: string | null;
  sessionId?: string | null;
  roleId?: string | null;
}

function downstreamAuditHeaders(context: AuthContext | undefined): DownstreamAuditHeaders {
  if (!context) return {};
  return {
    traceId: context.traceId,
    sessionId: context.record?.claims.sessionId ?? null,
    roleId: context.record?.claims.roleId ?? null,
  };
}

/** AuthContext → 审计事件通用字段（jti / attemptId / traceId / traceOverrideIgnored 等全量）。 */
function authAuditFields(context: AuthContext | null | undefined): AuditEventInput {
  const record = context?.record ?? null;
  return {
    jti: record?.jti ?? null,
    tokenType: record?.tokenType ?? null,
    clientId: record?.claims.clientId ?? null,
    sessionId: record?.claims.sessionId ?? null,
    originSessionId: record?.claims.originSessionId ?? null,
    jobId: record?.claims.jobId ?? null,
    attemptId: record?.claims.attemptId ?? null,
    roleId: record?.claims.roleId ?? null,
    roleLayer: record?.claims.roleLayer ?? null,
    traceId: context?.traceId ?? null,
    traceOverrideIgnored: context?.traceOverrideIgnored ?? false,
    authMode: context?.authMode ?? 'audit',
    transport: context?.transport ?? 'http',
  };
}

/** 按 Scope 裁剪数据面服务/方法列表（readOnly 下只保留可调用方法；附带 Skill 同样按 skillScope 裁剪）。 */
function scopeFilterService<T extends {
  id: string;
  methods?: Record<string, MethodDescriptor>;
  capabilities?: string[];
  skills?: unknown;
  metadata?: Record<string, unknown>;
}>(
  service: T,
  scope: TokenScope,
): T | undefined {
  if (!evaluateServiceAccess({ scope, serviceId: service.id, node: 'localhost', action: 'list' }).allow) return undefined;
  const methods: Record<string, MethodDescriptor> = {};
  for (const [name, descriptor] of Object.entries(service.methods ?? {})) {
    if (evaluateMethodInvoke({
      scope, serviceId: service.id, method: name, node: 'localhost',
      methodReadOnly: isMethodDescriptorReadOnly(descriptor),
    }).allow) methods[name] = descriptor;
  }
  const capabilities = (service.capabilities ?? []).filter(name => evaluateMethodInvoke({
    scope, serviceId: service.id, method: name, node: 'localhost',
    methodReadOnly: isMethodDescriptorReadOnly(service.methods?.[name]),
  }).allow);
  let filtered: T = { ...service, methods, ...(service.capabilities !== undefined ? { capabilities } : {}) };
  if (service.skills !== undefined) {
    filtered = { ...filtered, skills: filterServiceSkillEntriesForScope(service.skills, scope) };
  }
  const metadata = service.metadata;
  if (metadata && typeof metadata === 'object') {
    const nextMetadata: Record<string, unknown> = { ...metadata };
    if (metadata.skills !== undefined) {
      nextMetadata.skills = filterServiceSkillEntriesForScope(metadata.skills, scope);
    }
    // M8：metadata.remote_skill 与 service.skills / metadata.skills 同权判定，
    // 受限 Token 不允许时直接删除（/services、/services/:id、/manifest 都不泄露）。
    if (metadata.remote_skill !== undefined && metadata.remote_skill !== null) {
      const remote = metadata.remote_skill as Record<string, unknown>;
      const name = typeof remote.name === 'string' && remote.name ? remote.name : 'default';
      if (!evaluateServiceSkillAccess(scope, name, remote, 'search').allow) delete nextMetadata.remote_skill;
    }
    filtered = { ...filtered, metadata: nextMetadata };
  }
  return filtered;
}

async function executeViaHttp(
  port: number,
  payload: unknown,
  timeoutMs = 15_000,
  auditHeaders?: DownstreamAuditHeaders,
): Promise<ExecutionResult> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const forwardHeaders: Record<string, string> = { 'content-type': 'application/json' };
    if (auditHeaders?.traceId) forwardHeaders['x-dreammate-trace-id'] = auditHeaders.traceId;
    if (auditHeaders?.sessionId) forwardHeaders['x-dreammate-caller-session'] = auditHeaders.sessionId;
    if (auditHeaders?.roleId) forwardHeaders['x-dreammate-caller-role'] = auditHeaders.roleId;
    const forwardRes = await fetch(`http://127.0.0.1:${port}/invoke`, {
      method: 'POST',
      headers: forwardHeaders,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const forwardText = await forwardRes.text();
    let parsed: unknown;
    try {
      parsed = JSON.parse(forwardText);
    } catch {
      parsed = forwardText;
    }
    return { status: forwardRes.status, data: parsed };
  } catch (err: unknown) {
    const timedOut = controller.signal.aborted;
    return {
      status: timedOut ? 504 : 502,
      data: {
        error: `failed to reach service at port ${port}: ${err instanceof Error ? err.message : String(err)}`,
        kind: timedOut ? 'timeout' : 'transport',
        upstream_status: null,
        retryable: false,
      },
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function executeService(
  service: RegisteredService,
  payload: { method: string; capability?: string; params?: unknown },
  auditHeaders?: DownstreamAuditHeaders,
): Promise<ExecutionResult> {
  const mode = service.execution ?? (service.command ? 'hybrid' : 'http');
  const advertisedTimeout = service.metadata?.invoke_timeout_ms;
  const httpTimeout = typeof advertisedTimeout === 'number' && Number.isInteger(advertisedTimeout)
    && advertisedTimeout >= 1 && advertisedTimeout <= 120_000 ? advertisedTimeout : 15_000;

  // 1. execution === 'cli': 仅本地 CLI
  if (mode === 'cli') {
    const cmd = service.command ?? service.id;
    return executeViaCli(cmd, payload);
  }

  // 2. execution === 'http': 仅常驻 HTTP
  if (mode === 'http') {
    if (!service.port) {
      return {
        status: 500,
        data: { error: `Service "${service.id}" has execution: 'http' but no port specified` },
      };
    }
    return executeViaHttp(service.port, payload, httpTimeout, auditHeaders);
  }

  // 3. execution === 'hybrid': 双模兼容，优先 CLI！
  const cmd = service.command ?? service.id;
  const cliRes = await executeViaCli(cmd, payload);
  if (cliRes.status === 200) {
    return cliRes;
  }

  // 如果执行 CLI 失败是由于命令不存在/找不到程序 (ENOENT) 且 HTTP 端口有效，则降级为 HTTP
  const isSpawnNotFound =
    typeof (cliRes.data as any)?.error === 'string' &&
    (cliRes.data as any).error.includes('Failed to spawn CLI');
  if (isSpawnNotFound && service.port && service.liveness !== 'down') {
    return executeViaHttp(service.port, payload, httpTimeout, auditHeaders);
  }

  return cliRes;
}

export function createAgent(options: AgentOptions = {}): { server: http.Server; registry: ServiceRegistry; mcpSources: McpSourceManager; authStore?: AuthStore } {
  const registry = options.registry ?? new ServiceRegistry();
  const mcpSources = new McpSourceManager(registry, options.mcpSources);
  // Phase B-1：只有显式传入 authStore/authDir 或 enforceTokenAuth:true 才启用数据面 Token 鉴权，
  // 旧单测（不传 authDir）不会读用户真实 ~/.1agents/auth，也不受宿主机状态影响。
  const authEnabled = options.enforceTokenAuth === true
    || (options.enforceTokenAuth !== false && (options.authStore !== undefined || options.authDir !== undefined));
  const authStore = authEnabled ? (options.authStore ?? new AuthStore({ authDir: options.authDir })) : undefined;
  const execute = (
    service: RegisteredService,
    payload: { method: string; capability?: string; params?: unknown },
    auditHeaders?: DownstreamAuditHeaders,
  ): Promise<ExecutionResult> =>
    mcpSources.owns(service.id) ? mcpSources.invoke(service.id, payload) : executeService(service, payload, auditHeaders);
  const trustedProxies = options.trustedProxyIps ?? parseTrustedProxyIps(process.env.DREAMMATE_TRUSTED_PROXY_IPS);
  let server: http.Server;
  // Same stateless Streamable HTTP semantics as the standalone 8787 bridge, but
  // hosted by the daemon itself: no extra `dreammate-node mcp` subprocess.
  const mcpHttpPort = (): number => {
    const bound = server.address();
    return bound && typeof bound !== 'string' ? bound.port : options.port ?? NODE_AGENT_PORT;
  };
  const mcpAuthContexts = new WeakMap<http.IncomingMessage, AuthContext>();
  const mcpHandler = createMcpHttpHandler({
    mcpOptions: () => ({
      agentUrl: options.mcpHttp?.agentUrl ?? `http://127.0.0.1:${mcpHttpPort()}`,
      exposeAccessControl: false,
      allowedTools: options.mcpHttp?.allowedTools,
    }),
    authContext: (req: http.IncomingMessage) => mcpAuthContexts.get(req),
    authStore,
    loopbackOnly: true,
    allowedHosts: () => {
      const port = mcpHttpPort();
      return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`];
    },
  });
  server = http.createServer((req, res) => {
    void (async () => {
      const requestStarted = Date.now();
      let auditPathname = '';
      let auditDecision: AuditDecision = 'allow';
      let auditDenyReason: string | null = null;
      let auditEmitted = false;
      let requestAuthContext: AuthContext | undefined;
      let auditNode: string | null = null;
      let auditServiceId: string | null = null;
      let auditMethod: string | null = null;
      let auditSkillId: string | null = null;
      const emitAudit = (fields: AuditEventInput): void => {
        if (!authStore) return;
        authStore.appendAuditEvent({ ...fields, latencyMs: fields.latencyMs ?? Date.now() - requestStarted });
        auditEmitted = true;
      };
      try {
        const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
        const { pathname } = url;
        auditPathname = pathname;
        const identity = await nodeIdentity();
        // Sharing belongs to the owning source, independently of the upstream
        // transport/reachability. A forwarded request never counts as local:
        // a proxy in front of the gateway would otherwise turn the public
        // internet into the owning machine.
        const origin: RequestOrigin = resolveRequestOrigin(req, trustedProxies);
        const local = origin.isLoopback;
        // 常驻网关自带的本机 MCP 入口。公网/LAN/Tailnet 来源一律拒绝；即使带
        // 公网 token 也不能从这里调用工具，避免把本机管理面暴露给外部。
        if (pathname === MCP_HTTP_PATH && (!local || origin.forwarded)) {
          return json(res, 403, { error: 'MCP HTTP endpoint is loopback-only' });
        }
        const presented = presentedAccessToken(req);
        // 公网 token 证明来访者是本人或已授权的人。sharing 是另一件事：
        // local 表示这个服务不向未授权的外部调用方公开，授权访问仍可见。
        let authorized = local;
        let publicLegacyAuthorized = false;
        if (options.enforcePublicAccess) {
          let snapshot;
          try {
            snapshot = readAccessState(options.accessStatePath ?? accessStatePath());
          } catch {
            if (!local) return json(res, 403, { error: '公网访问状态不可读' });
            snapshot = undefined;
          }
          if (snapshot) {
            // Phase B 外部凭据（dmc_ clientKind==='external'、dms_、dmt_）：公网访问开关开启时
            // 一律交给后续 Phase B 统一鉴权判定，不能被旧的 dmk_ 公网 token 检查抢先拒绝。
            // S2：过期 / 已吊销的外部凭据也必须进入这条分支 —— 返回精确的 401
            // TOKEN_EXPIRED / TOKEN_REVOKED，并在审计里落下完整的 jti/clientId/sessionId/jobId/attemptId。
            let phaseBCredential = false;
            let validRemotePhaseB = false;
            if (authStore && !local && !snapshot.corrupt && snapshot.public_access.enabled && presented) {
              if (isPhaseBPresentedCredential(presented)) {
                const candidate = authStore?.verifyDataToken(presented);
                validRemotePhaseB = Boolean(candidate?.ok && isRemotePhaseBCredential(candidate.record));
                // 有效 remote 与所有验不过的凭据都交给 Phase B 统一鉴权；
                // 有效本机 dmc_ 仍受旧公网门约束，不能从公网使用。
                phaseBCredential = validRemotePhaseB || !candidate?.ok;
              }
            }
            if (phaseBCredential) {
              // S2/Fix-R3：绝不因 !candidate.ok 而授权；仅跳过旧的 dmk_ 公网门。
              if (validRemotePhaseB) authorized = true;
            } else {
              const decision = decidePublicAccess({
                isLoopback: local,
                clientIp: origin.clientIp,
                snapshot,
                token: presented,
              });
              if (!decision.allow) {
                if (decision.status === 401) res.setHeader('www-authenticate', 'Bearer');
                return json(res, decision.status ?? 403, { error: decision.error ?? '公网访问被拒绝' });
              }
              if (!snapshot.corrupt && snapshot.public_access.enabled
                && presented && verifyToken(presented, snapshot.public_access.token_hash)) {
                authorized = true;
                publicLegacyAuthorized = true;
              }
            }
          }
        }

        // ---- Phase B-1 统一 Bearer Token 鉴权中间件（§3.3 / §3.4 / §8.1）----
        // 除无 Bearer 的 GET /health 外，:36908 全部路由（含 POST /mcp）都先过这里；
        // 公网携带 Phase B 凭据访问 /health 也必须走精确 TOKEN_* 拒签，不能返回 200。
        const authMode: AuthMode = authStore ? authStore.getMode() : 'audit';
        let authContext: AuthContext | undefined;
        if (authStore && (pathname !== '/health' || (!local && presented))) {
          // tokens.json 损坏时绝不当空状态、绝不降级：数据面一律 fail-closed（401 TOKEN_INVALID）。
          const corruption = authStore.getTokensCorruption();
          if (corruption.corrupt) {
            return sendAuthError(res, 'TOKEN_INVALID', corruption.reason ?? 'tokens.json 已损坏，已 fail-closed', pathname === MCP_HTTP_PATH);
          }
          const transport = pathname === MCP_HTTP_PATH ? 'mcp-http' : 'http';
          const rawTraceHeader = req.headers['x-dreammate-trace-id'];
          const headerTraceId = typeof rawTraceHeader === 'string' ? rawTraceHeader : null;
          const traceFromHeader = headerTraceId && isValidTraceId(headerTraceId) ? headerTraceId : undefined;
          // M1：只要携带已呈现的 Bearer，先按有效性判定：有效 dmk_（仅 publicLegacyAuthorized=true）
          // 才走公网兼容；其余任何凭据（伪造 dmk_ / 非法 / 过期 / 吊销 / 错用 dmi_ / dmc_）都进 verifyDataToken。
          const credential = evaluatePhaseBPresentedCredential(presented, publicLegacyAuthorized, candidate =>
            authStore.verifyDataToken(candidate) as Exclude<VerifyDataTokenResult, { ok: true }> | Extract<VerifyDataTokenResult, { ok: true }>);
          if (credential?.kind === 'public-legacy') {
            // 既有 dmk_ 公网兼容（等价 public-legacy / trusted-full），不得被 TOKEN_INVALID 误杀。
            authContext = {
              record: null, scope: { profile: 'trusted-full' },
              traceId: traceFromHeader ?? generateTraceId(), traceOverrideIgnored: false,
              authMode, transport, kind: 'public-legacy',
            };
          } else if (credential?.kind === 'deny') {
            const matched = credential.matchedRecord;
            emitAudit({
              event: 'auth_denied', decision: 'deny', denyReason: credential.errorCode,
              authMode, transport, traceId: headerTraceId ?? null, tool: null,
              ...(matched ? {
                jti: matched.jti,
                tokenType: matched.tokenType,
                clientId: matched.claims.clientId ?? null,
                sessionId: matched.claims.sessionId ?? null,
                originSessionId: matched.claims.originSessionId ?? null,
                jobId: matched.claims.jobId ?? null,
                attemptId: matched.claims.attemptId ?? null,
                roleId: matched.claims.roleId ?? null,
                roleLayer: matched.claims.roleLayer ?? null,
              } : {}),
            });
            return sendAuthError(res, credential.errorCode, credential.reason, pathname === MCP_HTTP_PATH);
          } else if (credential?.kind === 'token') {
            const record = credential.record;
            const resolved = resolveTraceId(record, headerTraceId);
            authContext = {
              record, scope: record.scope,
              traceId: resolved.traceId, traceOverrideIgnored: resolved.traceOverrideIgnored,
              authMode, transport, token: presented, kind: 'token',
            };
          } else if (authMode === 'strict') {
            emitAudit({
              event: 'auth_denied', decision: 'deny', denyReason: 'TOKEN_MISSING',
              authMode, transport, traceId: headerTraceId ?? null,
            });
            return sendAuthError(res, 'TOKEN_MISSING', 'strict 模式必须携带 Bearer Token', pathname === MCP_HTTP_PATH);
          } else if (local) {
            // audit 混合模式：无 Token 的本机回环旧请求暂时放行，按 UA + 路径汇总统计。
            const userAgent = typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : 'unknown';
            authStore.recordLegacyUnauth(`${userAgent} ${pathname}`);
            authContext = {
              record: null, scope: { profile: 'trusted-full' },
              traceId: traceFromHeader ?? generateTraceId(), traceOverrideIgnored: false,
              authMode, transport, kind: 'legacy-unauth',
            };
            auditDecision = 'allow_legacy_unauth';
          } else {
            emitAudit({
              event: 'auth_denied', decision: 'deny', denyReason: 'TOKEN_MISSING',
              authMode, transport, traceId: headerTraceId ?? null,
            });
            return sendAuthError(res, 'TOKEN_MISSING', '未携带 Bearer Token', pathname === MCP_HTTP_PATH);
          }
        }
        requestAuthContext = authContext;

        if (pathname === MCP_HTTP_PATH) {
          if (authContext) mcpAuthContexts.set(req, authContext);
          return await mcpHandler(req, res);
        }

        const scope: TokenScope | undefined = authContext?.scope ?? authContext?.record?.scope;
        const auditForward = downstreamAuditHeaders(authContext);
        const scopeDenied = (reason: string | undefined): void => {
          auditDecision = 'deny';
          auditDenyReason = 'SCOPE_DENIED';
          res.setHeader('cache-control', 'no-store');
          json(res, 403, { error_code: 'SCOPE_DENIED', error: reason ?? '超出 Token Scope 的访问被拒绝' });
        };

        const canAccessService = (id: string): boolean => authorized
          || (mcpSources.sharing(id) ?? registry.get(id)?.sharing) !== 'local';
        const skillRequest = (method: string, params: unknown = {}): Promise<ExecutionResult> =>
          execute(registeredSkillProvider(registry, service => canAccessService(service.id)), { method, params });

        if (req.method === 'GET' && pathname === '/health') {
          return json(res, 200, {
            status: 'ok',
            node_id: identity.node_id,
            service: 'node-agent',
            service_sharing: 'dreammate.service-sharing.v1',
            device_info: DEVICE_INFO_PROTOCOL,
            services: registry.list().filter(service => canAccessService(service.id)).length,
          });
        }

        if (req.method === 'GET' && pathname === '/manifest') {
          if (scope && !evaluateNodeAccess(scope, 'localhost').allow) {
            return scopeDenied('节点 localhost 不在 allowedNodes 白名单');
          }
          const host = identity.dnsName ?? identity.name;
          let manifestServices = registry.toServices(host, identity.ipv4).filter(service => canAccessService(service.id));
          if (scope) {
            manifestServices = manifestServices.flatMap(service => {
              const filtered = scopeFilterService(service, scope);
              return filtered ? [filtered] : [];
            });
          }
          const manifest: NodeManifest = {
            node_id: identity.node_id,
            name: identity.name,
            type: identity.type,
            tailscale_name: identity.dnsName ?? null,
            online: true,
            metadata: { protocol_version: PROTOCOL_VERSION, identity_source: identity.source, skill_catalog: '/skills', service_sharing: 'dreammate.service-sharing.v1',
              device: await deviceInfo(identity.node_id) },
            services: manifestServices,
          };
          return json(res, 200, manifest);
        }

        if (req.method === 'GET' && pathname === '/services') {
          const listServices = registry.list().filter(service => canAccessService(service.id));
          const visibleServices = scope
            ? listServices.flatMap(service => {
              const filtered = scopeFilterService(service, scope);
              return filtered ? [filtered] : [];
            })
            : listServices;
          return json(res, 200, { node: identity.name, services: visibleServices });
        }

        if (req.method === 'GET' && pathname === '/nodes') {
          const { listNetworkNodes } = await import('./identity.js');
          let nodes = await listNetworkNodes();
          if (scope) {
            nodes = nodes.filter(node => evaluateNodeAccess(scope, node.name).allow
              || evaluateNodeAccess(scope, node.node_id).allow
              || (node.dnsName ? evaluateNodeAccess(scope, node.dnsName).allow : false)
              || (node.ipv4 ? evaluateNodeAccess(scope, node.ipv4).allow : false)
              || (node.is_self && evaluateNodeAccess(scope, 'localhost').allow));
          }
          const self = nodes.find(node => node.is_self);
          if (self) self.device = await deviceInfo(self.node_id);
          return json(res, 200, { node: identity.name, nodes });
        }

        if (req.method === 'GET' && pathname === '/device') {
          if (scope && !evaluateNodeAccess(scope, 'localhost').allow) {
            return scopeDenied('节点 localhost 不在 allowedNodes 白名单');
          }
          return json(res, 200, await deviceInfo(identity.node_id));
        }
        // Publishing a directory is a local management operation; only published skills are readable over the network.
        if (pathname === '/skills/sources' || pathname.startsWith('/skills/sources/')) {
          if (!local) return json(res, 403, { error: 'Skill source management is loopback-only' });
          if (scope) {
            const management = evaluateServiceAccess({ scope, action: 'manage' });
            if (!management.allow) return scopeDenied(management.reason);
          }
          if (pathname === '/skills/sources' && req.method === 'GET') {
            const result = await skillRequest('sources');
            return json(res, result.status, result.data);
          }
          if (pathname === '/skills/sources' && req.method === 'POST') {
            const result = await skillRequest('add_source', JSON.parse(await readBody(req)));
            return json(res, result.status === 200 ? 201 : result.status, result.data);
          }
          if (pathname === '/skills/sources/discover' && req.method === 'POST') {
            const body = JSON.parse(await readBody(req)) as Record<string, unknown> | null;
            if (!body || typeof body !== 'object' || Array.isArray(body)
              || Object.keys(body).some(key => key !== 'projects')
              || (body.projects !== undefined && typeof body.projects !== 'boolean')) {
              return json(res, 400, { error: 'Skill discovery only accepts an optional projects boolean' });
            }
            const result = await skillRequest('discover_sources', { projects: body.projects !== false });
            return json(res, result.status, result.data);
          }
          if (pathname === '/skills/sources/refresh' && req.method === 'POST') {
            const result = await skillRequest('refresh_sources');
            return json(res, result.status, result.data);
          }
          const sourceRoute = /^\/skills\/sources\/([^/]+)(\/refresh)?$/.exec(pathname);
          if (sourceRoute) {
            const id = decodeURIComponent(sourceRoute[1]!);
            if ((!sourceRoute[2] && req.method === 'DELETE') || (sourceRoute[2] && req.method === 'POST')) {
              const result = await skillRequest(sourceRoute[2] ? 'refresh_sources' : 'remove_source', { id });
              return json(res, result.status, result.data);
            }
          }
          return json(res, 404, { error: 'no such skill source route' });
        }

        if (req.method === 'GET' && pathname === '/skills') {
          if (scope && !evaluateNodeAccess(scope, 'localhost').allow) {
            return scopeDenied('节点 localhost 不在 allowedNodes 白名单');
          }
          const limit = Number(url.searchParams.get('limit') ?? 100);
          const offset = Number(url.searchParams.get('offset') ?? 0);
          if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200 || !Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) {
            return json(res, 400, { error: 'Skill catalog limit must be 1..200 and offset 0..1000000' });
          }
          const filterScope = url.searchParams.get('scope') ?? undefined;
          const projectId = url.searchParams.get('project_id') ?? undefined;
          if (filterScope !== undefined && !['user', 'system', 'project'].includes(filterScope)) return json(res, 400, { error: 'Invalid skill scope' });
          if (projectId !== undefined && !/^[a-f0-9]{20}$/.test(projectId)) return json(res, 400, { error: 'Invalid project_id' });
          const result = await skillRequest('catalog', { limit, offset, ...(filterScope ? { scope: filterScope } : {}), ...(projectId ? { project_id: projectId } : {}) });
          if (result.status === 200 && result.data && typeof result.data === 'object') {
            const payload = result.data as Record<string, unknown>;
            if (scope && Array.isArray(payload.skills)) {
              const visible = (payload.skills as unknown[]).filter(skill =>
                evaluateSkillAccess({ scope, skill: skill as Record<string, unknown>, action: 'search' }).allow);
              payload.skills = visible;
              if (typeof payload.total === 'number') payload.total = visible.length;
            }
            return await compressedJson(req, res, { ...payload, node: identity.name });
          }
          return json(res, result.status, result.data);
        }

        if (pathname === '/skills/resolve' && req.method === 'POST') {
          const result = await skillRequest('resolve', JSON.parse(await readBody(req)));
          if (result.status === 200 && result.data && typeof result.data === 'object') {
            const data = result.data as Record<string, unknown>;
            const withNode = (item: unknown): unknown => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
              const { description: _description, ...rest } = item as Record<string, unknown>;
              return { ...rest, node: identity.name };
            };
            const resolved = Array.isArray(data.resolved) ? data.resolved.map(item => {
              const base = withNode(item);
              if (!base || typeof base !== 'object' || Array.isArray(base)) return base;
              const record = base as Record<string, unknown>;
              return { ...record, ...(Array.isArray(record.alternatives) ? { alternatives: record.alternatives.map(withNode) } : {}) };
            }) : data.resolved;
            const unresolved = Array.isArray(data.unresolved) ? data.unresolved.map(item => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
              const record = item as Record<string, unknown>;
              return { ...record, ...(Array.isArray(record.candidates) ? { candidates: record.candidates.map(withNode) } : {}) };
            }) : data.unresolved;
            return await compressedJson(req, res, { ...data, resolved, unresolved });
          }
          return json(res, result.status, result.data);
        }

        if (pathname === '/skills/verify' && req.method === 'POST') {
          if (!local) return json(res, 403, { error: 'Skill verification is loopback-only' });
          const result = await skillRequest('verify', JSON.parse(await readBody(req)));
          return json(res, result.status, result.data);
        }

        const readSkill = /^\/skills\/([^/]+)$/.exec(pathname);
        if (req.method === 'GET' && readSkill) {
          if (scope && !evaluateNodeAccess(scope, 'localhost').allow) {
            return scopeDenied('节点 localhost 不在 allowedNodes 白名单');
          }
          const revision = url.searchParams.get('revision') ?? '';
          const resource = url.searchParams.get('resource') ?? undefined;
          if (!/^[a-f0-9]{64}$/.test(revision)) return json(res, 400, { error: 'A 64-character lowercase SHA256 skill revision is required' });
          if (resource !== undefined && (!resource || resource.includes('\\') || resource.includes('\0')
            || resource.startsWith('/') || /^[A-Za-z]:/.test(resource) || resource.split('/').some(part => part === '..' || part === '.'))) {
            return json(res, 400, { error: 'Invalid skill resource path' });
          }
          const result = await skillRequest('read', { skill_id: decodeURIComponent(readSkill[1]!), revision, ...(resource !== undefined ? { resource } : {}) });
          if (scope && result.status === 200 && result.data && typeof result.data === 'object') {
            const decision = evaluateSkillAccess({ scope, skill: result.data as Record<string, unknown>, action: 'read' });
            if (!decision.allow) return scopeDenied(decision.reason);
          }
          return json(res, result.status, result.data);
        }

        // Connecting an MCP may spawn a local program or read local credentials.
        // Only the owning machine can configure connections and sharing. The
        // sharing policy controls publication independently of the connection.
        if (pathname === '/mcp/sources' || pathname.startsWith('/mcp/sources/')) {
          if (!local) return json(res, 403, { error: 'MCP source management is loopback-only' });
          if (scope) {
            const management = evaluateServiceAccess({ scope, action: 'manage' });
            if (!management.allow) return scopeDenied(management.reason);
          }
          if (pathname === '/mcp/sources' && req.method === 'GET') {
            return json(res, 200, { sources: mcpSources.list() });
          }
          if (pathname === '/mcp/sources' && req.method === 'POST') {
            let body: unknown;
            try { body = JSON.parse(await readBody(req, 256 * 1024)); }
            catch { return json(res, 400, { error: 'MCP source request must be valid JSON within 256 KiB' }); }
            const wrapped = body && typeof body === 'object' && !Array.isArray(body) && Object.hasOwn(body, 'config');
            const request = body as { config?: unknown; name?: unknown };
            if (wrapped && request.name !== undefined && typeof request.name !== 'string') {
              return json(res, 400, { error: 'name must be a string' });
            }
            const result = await mcpSources.import(wrapped ? request.config : body, wrapped ? request.name as string | undefined : undefined);
            return json(res, 201, result);
          }
          const sharingRoute = /^\/mcp\/sources\/([^/]+)\/sharing$/.exec(pathname);
          if (sharingRoute && req.method === 'PATCH') {
            let body: unknown;
            try { body = JSON.parse(await readBody(req)); }
            catch { return json(res, 400, { error: 'MCP sharing request must be valid JSON' }); }
            if (!body || typeof body !== 'object' || Array.isArray(body)
              || Object.keys(body).some(key => key !== 'sharing') || !('sharing' in body)
              || (body.sharing !== 'local' && body.sharing !== 'network')) {
              return json(res, 400, { error: 'MCP sharing request only accepts sharing: local or network' });
            }
            return json(res, 200, mcpSources.setSharing(decodeURIComponent(sharingRoute[1]!), body.sharing));
          }
          const sourceRoute = /^\/mcp\/sources\/([^/]+)(\/refresh)?$/.exec(pathname);
          if (sourceRoute) {
            const id = decodeURIComponent(sourceRoute[1]!);
            if (!mcpSources.owns(id)) return json(res, 404, { error: 'no such MCP source' });
            if (!sourceRoute[2] && req.method === 'DELETE') {
              await mcpSources.remove(id);
              return json(res, 200, { removed: id });
            }
            if (sourceRoute[2] && req.method === 'POST') {
              return json(res, 200, await mcpSources.refresh(id));
            }
          }
          return json(res, 404, { error: 'no such MCP source route' });
        }

        // Apply the same source policy to every service subroute, including
        // direct schema reads, invocation, lifecycle and skill/embedding routes.
        // Hidden sources look absent even when a caller cached their IDs.
        const serviceRoute = /^\/services\/([^/]+)(?:\/|$)/.exec(pathname);
        if (serviceRoute) {
          const routeServiceId = decodeURIComponent(serviceRoute[1]!);
          if (!canAccessService(routeServiceId)) return json(res, 404, { error: 'no such service' });
          if (scope) {
            const serviceDecision = evaluateServiceAccess({ scope, serviceId: routeServiceId, node: 'localhost', action: 'list' });
            if (!serviceDecision.allow) return scopeDenied(serviceDecision.reason);
          }
        }

        const getSkillArchive = /^\/services\/([^/]+)\/skills\/([^/]+)\/archive$/.exec(pathname);
        if (req.method === 'GET' && getSkillArchive) {
          if (scope && !evaluateNodeAccess(scope, 'localhost').allow) {
            return scopeDenied('节点 localhost 不在 allowedNodes 白名单');
          }
          const serviceId = decodeURIComponent(getSkillArchive[1]!);
          const skillName = decodeURIComponent(getSkillArchive[2]!);
          const service = registry.get(serviceId);
          if (!service) {
            return json(res, 404, { error: `no such service: ${serviceId}` });
          }
          let targetSkill: SkillDescriptorWithSource | undefined;
          if (service.skills) {
            if (Array.isArray(service.skills)) {
              targetSkill = service.skills.find((s) => s.name === skillName);
            } else {
              targetSkill = service.skills[skillName];
            }
          }
          if (!targetSkill) {
            return json(res, 404, { error: `no such skill "${skillName}" in service "${serviceId}"` });
          }
          if (scope) {
            const skillDecision = evaluateSkillAccess({
              scope, action: 'download',
              skill: { ...(targetSkill as unknown as Record<string, unknown>), skillId: skillName, id: skillName } as unknown as SkillAccessTarget,
            });
            if (!skillDecision.allow) return scopeDenied(skillDecision.reason);
          }

          const { stream, cleanup } = archiveSkill({ skill: targetSkill, skillName });
          res.writeHead(200, {
            'content-type': 'application/gzip',
            'content-disposition': `attachment; filename="${encodeURIComponent(skillName)}.tar.gz"`,
          });
          stream.pipe(res);
          req.on('close', () => {
            cleanup();
          });
          return;
        }

        const embedService = /^\/services\/([^/]+)\/embed$/.exec(pathname);
        if (req.method === 'POST' && embedService) {
          const id = decodeURIComponent(embedService[1]!);
          const service = registry.get(id);
          if (!service) return json(res, 404, { error: `no such service: ${id}` });
          if (scope) {
            // 完整方法与 readOnly 硬鉴权（不能只做服务级检查；embed 不享受 readOnly 豁免）。
            const embedDecision = evaluateMethodInvoke({
              scope, serviceId: service.id, method: 'embed', node: 'localhost', methodReadOnly: false,
            });
            if (!embedDecision.allow) return scopeDenied(embedDecision.reason);
          }
          return proxyEmbedding(req, res, service, () => Boolean(registry.get(id)) && canAccessService(id));
        }

        const getMethod = /^\/services\/([^/]+)\/methods\/([^/]+)$/.exec(pathname);
        if (req.method === 'GET' && getMethod) {
          const id = decodeURIComponent(getMethod[1]!);
          if (!mcpSources.owns(id)) return json(res, 404, { error: 'no such managed MCP source' });
          const methodName = decodeURIComponent(getMethod[2]!);
          const described = await mcpSources.describe(id, methodName);
          if (scope) {
            const descriptor = described?.details ?? registry.get(id)?.methods?.[methodName];
            const methodDecision = evaluateMethodInvoke({
              scope, serviceId: id, method: methodName, node: 'localhost',
              methodReadOnly: isMethodDescriptorReadOnly(descriptor),
            });
            if (!methodDecision.allow) return scopeDenied(methodDecision.reason);
          }
          return json(res, 200, described);
        }

        const getSingle = /^\/services\/([^/]+)$/.exec(pathname);
        if (req.method === 'GET' && getSingle) {
          const id = decodeURIComponent(getSingle[1]!);
          const service = registry.get(id);
          if (service) res.setHeader('etag', serviceEtag(service));
          if (!service) return json(res, 404, { error: `no such service: ${id}` });
          if (scope) {
            const filtered = scopeFilterService(service, scope);
            if (!filtered) return scopeDenied('服务不在当前 Token Scope 内');
            return json(res, 200, filtered);
          }
          return json(res, 200, service);
        }

        if (req.method === 'POST' && pathname === '/services') {
          if (!local) {
            return json(res, 403, { error: 'registration is loopback-only' });
          }
          const entry = validate(JSON.parse(await readBody(req, 512 * 1024)));
          if (scope) {
            const createDecision = evaluateServiceAccess({ scope, serviceId: entry.id, node: 'localhost', action: 'create' });
            if (!createDecision.allow) return scopeDenied(createDecision.reason);
          }
          if (mcpSources.owns(entry.id) || entry.metadata?.mcp_source !== undefined) {
            return json(res, 409, { error: 'managed MCP services must be configured through /mcp/sources' });
          }
          return json(res, 201, registry.register(entry));
        }

        const invokeService = /^\/services\/([^/]+)\/invoke$/.exec(pathname);
        if (req.method === 'POST' && invokeService) {
          const id = decodeURIComponent(invokeService[1]!);
          const service = registry.get(id);
          if (!service) {
            return json(res, 404, { error: `no such service: ${id}` });
          }
          if (service.metadata?.enabled === false) {
            return json(res, 400, { error: `service "${id}" is disabled` });
          }
          const raw = await readBody(req);
          const payload = raw ? JSON.parse(raw) : {};
          // Recheck after reading the body: sharing may have changed meanwhile.
          if (!registry.get(id) || !canAccessService(id)) return json(res, 404, { error: 'no such service' });
          const invokeMethod = typeof (payload as { method?: unknown }).method === 'string'
            ? (payload as { method: string }).method
            : (typeof (payload as { capability?: unknown }).capability === 'string'
              ? (payload as { capability: string }).capability : undefined);
          auditServiceId = id;
          auditMethod = invokeMethod ?? null;
          if (scope) {
            const serviceDecision = evaluateServiceAccess({ scope, serviceId: id, node: 'localhost', action: 'invoke' });
            if (!serviceDecision.allow) return scopeDenied(serviceDecision.reason);
            const methodDecision = evaluateMethodInvoke({
              scope, serviceId: id, method: invokeMethod ?? '', node: 'localhost',
              methodReadOnly: isMethodDescriptorReadOnly(service.methods?.[invokeMethod ?? '']),
            });
            if (!methodDecision.allow) return scopeDenied(methodDecision.reason);
          }
          if (!local && requiresLocalMethod(service, payload)) {
            return json(res, 403, { error: 'Service method is loopback-only' });
          }
          const result = await execute(service, payload, auditForward);
          return json(res, result.status, result.data);
        }

        const invokeCap = /^\/capabilities\/([^/]+)\/invoke$/.exec(pathname);
        if (req.method === 'POST' && invokeCap) {
          const capability = decodeURIComponent(invokeCap[1]!);
          const target = registry.list().find(
            (s) =>
              canAccessService(s.id) &&
              (!scope || evaluateServiceAccess({ scope, serviceId: s.id, node: 'localhost', action: 'invoke' }).allow) &&
              (Boolean(s.capabilities?.includes(capability)) || Boolean(s.methods && capability in s.methods)) &&
              s.metadata?.enabled !== false &&
              s.liveness !== 'down',
          );
          if (!target) {
            return json(res, 404, { error: `no active service found for capability/method: ${capability}` });
          }
          const raw = await readBody(req);
          const payload = raw ? JSON.parse(raw) : {};
          if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
            return json(res, 400, { error: 'capability invoke body must be a JSON object' });
          }
          const body = payload as Record<string, unknown>;
          for (const field of ['method', 'capability'] as const) {
            if (body[field] !== undefined && body[field] !== capability) {
              return json(res, 400, { error_code: 'INVALID_ARGUMENT', error: `request body ${field} does not match the capability in the URL` });
            }
          }
          // 鉴权目标与执行目标必须一致：URL 的 capability 放在 payload 之后锁定，禁止 body 覆盖。
          const invocation = { ...body, method: capability, capability };
          if (!registry.get(target.id) || !canAccessService(target.id)) return json(res, 404, { error: 'no active service found for capability/method' });
          auditServiceId = target.id;
          auditMethod = capability;
          if (scope) {
            const methodDecision = evaluateMethodInvoke({
              scope, serviceId: target.id, method: capability, node: 'localhost',
              methodReadOnly: isMethodDescriptorReadOnly(target.methods?.[capability]),
            });
            if (!methodDecision.allow) return scopeDenied(methodDecision.reason);
          }
          if (!local && requiresLocalMethod(target, invocation, capability)) {
            return json(res, 403, { error: 'Service method is loopback-only' });
          }
          const result = await execute(target, invocation, auditForward);
          return json(res, result.status, result.data);
        }

        const startService = /^\/services\/([^/]+)\/start$/.exec(pathname);
        if (req.method === 'POST' && startService) {
          const id = decodeURIComponent(startService[1]!);
          const service = registry.get(id);
          if (!service) {
            return json(res, 404, { error: `no such service: ${id}` });
          }
          if (scope) {
            const startDecision = evaluateServiceAccess({ scope, serviceId: id, node: 'localhost', action: 'start' });
            if (!startDecision.allow) return scopeDenied(startDecision.reason);
          }
          if (!service.lifecycle?.can_spawn || !service.lifecycle?.start_command) {
            return json(res, 400, {
              error: `service "${id}" cannot be spawned (missing lifecycle.start_command or can_spawn is false)`,
            });
          }

          if (service.liveness === 'up' && service.port) {
            return json(res, 200, { ok: true, status: 'already_running', port: service.port });
          }

          const child = spawn(service.lifecycle.start_command, {
            shell: true,
            detached: true,
            stdio: 'ignore',
          });
          child.unref();

          const port = service.port;
          const healthPath = service.health ?? '/health';
          let isUp = false;
          if (port) {
            const deadline = Date.now() + 5000;
            while (Date.now() < deadline) {
              await new Promise((r) => setTimeout(r, 400));
              try {
                const hRes = await fetch(`http://127.0.0.1:${port}${healthPath}`);
                if (hRes.ok) {
                  isUp = true;
                  break;
                }
              } catch {}
            }
          }

          if (isUp) {
            service.liveness = 'up';
            return json(res, 200, { ok: true, status: 'started', port });
          } else {
            return json(res, 202, {
              ok: true,
              status: 'spawned',
              port,
              message: 'service process spawned, health check pending',
            });
          }
        }

        const stopService = /^\/services\/([^/]+)\/stop$/.exec(pathname);
        if (req.method === 'POST' && stopService) {
          const id = decodeURIComponent(stopService[1]!);
          const service = registry.get(id);
          if (!service) {
            return json(res, 404, { error: `no such service: ${id}` });
          }
          if (scope) {
            const stopDecision = evaluateServiceAccess({ scope, serviceId: id, node: 'localhost', action: 'stop' });
            if (!stopDecision.allow) return scopeDenied(stopDecision.reason);
          }
          if (!service.lifecycle?.can_shutdown || !service.lifecycle?.stop_endpoint || !service.port) {
            return json(res, 400, {
              error: `service "${id}" cannot be stopped via HTTP (missing stop_endpoint, no port, or can_shutdown is false)`,
            });
          }

          try {
            const stopRes = await fetch(`http://127.0.0.1:${service.port}${service.lifecycle.stop_endpoint}`, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
            });
            service.liveness = 'down';
            return json(res, 200, { ok: true, status: 'stopped', statusCode: stopRes.status });
          } catch (err: unknown) {
            service.liveness = 'down';
            return json(res, 200, {
              ok: true,
              status: 'stopped',
              message: `service stopped: ${err instanceof Error ? err.message : String(err)}`,
            });
          }
        }

        const remove = /^\/services\/([^/]+)$/.exec(pathname);
        if (req.method === 'DELETE' && remove) {
          if (!local) {
            return json(res, 403, { error: 'deregistration is loopback-only' });
          }
          const id = decodeURIComponent(remove[1]!);
          if (scope) {
            const deleteDecision = evaluateServiceAccess({ scope, serviceId: id, node: 'localhost', action: 'delete' });
            if (!deleteDecision.allow) return scopeDenied(deleteDecision.reason);
          }
          if (mcpSources.owns(id)) {
            return json(res, 409, { error: 'remove managed MCP services through /mcp/sources/:id' });
          }
          const expected = req.headers['if-match'];
          if (expected !== undefined) {
            const current = registry.get(id);
            if (!current || expected !== serviceEtag(current)) {
              return json(res, 412, { error: 'Service registration changed; conditional deregistration was skipped' });
            }
          }
          return registry.deregister(id)
            ? json(res, 200, { removed: id })
            : json(res, 404, { error: `no such service: ${id}` });
        }

        json(res, 404, { error: `no route: ${req.method} ${pathname}` });
      } catch (error: unknown) {
        json(res, error instanceof McpSourceError || error instanceof CatalogError || error instanceof ToolNameError || error instanceof SkillProviderError || error instanceof RequestBodyTooLargeError ? error.status : 400,
          { error: error instanceof Error ? error.message : String(error), ...(error instanceof ToolNameError ? { candidates: error.candidates } : {}),
            ...(error instanceof SkillProviderError ? { code: error.code } : {}) });
      } finally {
        if (authStore && auditPathname && auditPathname !== '/health' && !auditEmitted) {
          authStore.appendAuditEvent({
            ...authAuditFields(requestAuthContext),
            event: 'dataplane_request',
            tool: null,
            node: auditNode,
            serviceId: auditServiceId,
            method: auditMethod,
            skillId: auditSkillId,
            decision: auditDecision,
            denyReason: auditDenyReason,
            latencyMs: Date.now() - requestStarted,
          });
        }
      }
    })();
  });

  server.on('close', () => {
    registry.stop();
    void mcpSources.stop();
  });
  if (authStore) AGENT_AUTH_STORES.set(server, authStore);
  return { server, registry, mcpSources, ...(authStore ? { authStore } : {}) };
}

const AGENT_AUTH_STORES = new WeakMap<http.Server, AuthStore>();

/** 取回 createAgent 内部使用的 AuthStore（测试/运维观察 legacyUnauthSummary 等）。 */
export function getAgentAuthStore(server: http.Server): AuthStore | undefined {
  return AGENT_AUTH_STORES.get(server);
}

/** Phase B-1 文档用名：与 createAgent 等价的兼容别名。 */
export function createServer(options: AgentOptions = {}): ReturnType<typeof createAgent> {
  return createAgent(options);
}

function presentedAccessToken(req: http.IncomingMessage): string | undefined {
  const header = req.headers.authorization;
  if (typeof header === 'string') {
    const match = /^Bearer\s+(\S+)$/.exec(header);
    if (match?.[1]) return match[1];
  }
  const alternate = req.headers['x-dreammate-token'];
  return typeof alternate === 'string' && alternate.trim() ? alternate.trim() : undefined;
}

export async function serveAgent(
  options: AgentOptions = {},
): Promise<{ server: http.Server; registry: ServiceRegistry; mcpSources: McpSourceManager; port: number; rebuilt: number }> {
  const { server, registry, mcpSources } = createAgent({ ...options, enforcePublicAccess: options.enforcePublicAccess ?? true });
  const host = options.host ?? '0.0.0.0';
  const port = options.port ?? NODE_AGENT_PORT;
  await new Promise<void>((resolve) => server.listen(port, host, resolve));

  // 报备只在服务启动时发生一次，所以 agent 一重启，还在跑的服务就从注册表里
  // 消失了。扫一遍约定端口把它们捡回来——端口不多且都在回环，代价很小。
  const { rediscover } = await import('./rediscover.js');
  const identity = await nodeIdentity();
  const rebuilt = options.rediscover === false
    ? 0
    : await rediscover(registry, { ...(identity.ipv4 ? { ipv4: identity.ipv4 } : {}) }).catch(() => 0);

  registry.start();
  await mcpSources.start();
  return { server, registry, mcpSources, port: (server.address() as AddressInfo).port, rebuilt };
}
