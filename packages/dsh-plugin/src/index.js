import { MCP_TOOLS, createMcpServer } from '@1agents/dreammate-node';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { acquireService, resolveServiceOptions } from './service-process.js';
import { registerRowConfigRpc } from './row-config.js';
import {
  DreammateAuthError,
  DreammateSessionAuthService,
  callDreammateMcpToolHttp,
  resolveSessionAuthOptions,
  toolResultErrorCode,
} from './session-auth.js';

export {
  DreammateAuthError,
  DreammateSessionAuthService,
  createDreammateSessionAuth,
} from './session-auth.js';

export const name = 'dreammate-node';
export const inject = ['tools'];
export const ACP_MCP_SERVICE = 'oneagentsAcpMcp';
export const ACP_MCP_SERVER_NAME = 'dreammate-node';
const ACP_MCP_STDIO_ENTRY = fileURLToPath(new URL('./acp-mcp-stdio.js', import.meta.url));

// Keep the complete MCP envelope, including structuredContent and non-text blocks.
// DSH's native tool output is JSON; nothing is silently flattened or discarded.
// dreammate_access 只属于本机 stdio / `dreammate-node access`。DSH 会话可以被远程接着用，
// 不能从工具列表里开关公网访问或读出明文 token。
export const DSH_TOOLS = MCP_TOOLS.filter(tool => tool.name !== 'dreammate_access');
const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];
const nodePackage = createRequire(import.meta.url)('@1agents/dreammate-node/package.json');
const legacyInvoke = nodePackage.version === '0.7.1';

function normalizeResult(name, result) {
  // 0.7.1 wraps successful HTTP JSON in a text block, even when that JSON is an
  // MCP error. Restore only its known invoke wrapper; newer gateways fix this.
  if (legacyInvoke && name === 'dreammate_invoke' && !result.isError
    && result.content.length === 1 && result.content[0].type === 'text') {
    try {
      const value = JSON.parse(result.content[0].text);
      const parsed = CallToolResultSchema.safeParse(value);
      if (parsed.success) return parsed.data;
    } catch { /* Ordinary non-MCP business output keeps its original envelope. */ }
  }
  return result;
}

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
function isLoopbackServiceUrl(serviceUrl) {
  try {
    const url = new URL(serviceUrl);
    return (url.protocol === 'http:' || url.protocol === 'https:') && LOOPBACK_HOSTNAMES.has(url.hostname);
  } catch {
    return false;
  }
}

/** 只有「控制面不可用」类错误才允许在 audit 过渡期退回无身份旧通路；吊销/越权必须报错。 */
function isSessionAuthUnavailable(error) {
  if (!error || typeof error !== 'object') return false;
  return error.code === 'ISSUER_TOKEN_MISSING'
    || error.code === 'AUTH_UNAVAILABLE'
    || error.status === 404
    || error.status >= 500;
}

/** Build the ACP MCP descriptor. HTTP is opt-in and only valid for a loopback gateway. */
export function buildAcpMcpServer(options, entry = ACP_MCP_STDIO_ENTRY, context = undefined, sessionAuth = undefined) {
  // 无 context（既有调用）保持完全同步的旧描述，不带任何凭据。
  if (context === undefined || context === null) return buildBaseAcpMcpServer(options, entry);
  // M9：本地 dms_/dmt_ Token 只允许发往回环网关；远端 serviceUrl 绝不签发也不附带 Token。
  if (!isLoopbackServiceUrl(options?.serviceUrl)) return buildBaseAcpMcpServer(options, entry);
  const auth = sessionAuthFromOptions(options, sessionAuth);
  if (!auth || typeof auth.resolveForAcpContext !== 'function') return buildBaseAcpMcpServer(options, entry);
  return buildAcpMcpServerWithAuth(options, entry, context, auth);
}

const optionSessionAuths = new WeakMap();

function sessionAuthFromOptions(options, sessionAuth) {
  if (sessionAuth && typeof sessionAuth.resolveForAcpContext === 'function') return sessionAuth;
  const fromOptions = options?.sessionAuth;
  if (fromOptions && typeof fromOptions.resolveForAcpContext === 'function') return fromOptions;
  if (options && (options.accessUrl !== undefined || options.issuerToken !== undefined || options.issuerTokenPath !== undefined)) {
    let service = optionSessionAuths.get(options);
    if (!service) {
      service = new DreammateSessionAuthService(resolveSessionAuthOptions(options));
      optionSessionAuths.set(options, service);
    }
    return service;
  }
  return undefined;
}

function buildBaseAcpMcpServer(options, entry = ACP_MCP_STDIO_ENTRY) {
  if (options.acpMcpTransport === 'http') {
    const url = new URL(options.serviceUrl);
    if (LOOPBACK_HOSTNAMES.has(url.hostname)) {
      url.pathname = '/mcp';
      url.search = '';
      url.hash = '';
      return {
        type: 'http',
        name: ACP_MCP_SERVER_NAME,
        url: url.href,
        headers: [],
      };
    }
  }
  return {
    name: ACP_MCP_SERVER_NAME,
    command: process.execPath,
    args: [entry, '--agent', options.serviceUrl],
    env: [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'DREAMMATE_EXPOSE_ACCESS_CONTROL', value: '0' },
    ],
  };
}

function attachAcpMcpCredential(spec, token) {
  if (!token) return spec;
  if (spec.type === 'http') {
    return { ...spec, headers: [...(spec.headers ?? []), { name: 'Authorization', value: `Bearer ${token}` }] };
  }
  return { ...spec, env: [...(spec.env ?? []), { name: 'DREAMMATE_MCP_TOKEN', value: token }] };
}

async function buildAcpMcpServerWithAuth(options, entry, context, sessionAuth) {
  if (!isLoopbackServiceUrl(options?.serviceUrl)) return buildBaseAcpMcpServer(options, entry);
  let credential;
  try {
    credential = await sessionAuth.resolveForAcpContext(context);
  } catch (error) {
    // audit 过渡期：没有 dmi_ / 控制面未启动时退回无凭据描述，让旧链路继续可用；
    // TOKEN_REVOKED 等明确吊销错误照常抛出，绝不静默降级。
    if (isSessionAuthUnavailable(error)) credential = undefined;
    else throw error;
  }
  const spec = buildBaseAcpMcpServer(options, entry);
  if (!credential || typeof credential.token !== 'string' || !credential.token) return spec;
  return attachAcpMcpCredential(spec, credential.token);
}

/** Optionally register DreamMate progressive-discovery MCP into 1ACP's Cordis registry. */
export function registerAcpMcp(ctx, options, entry = ACP_MCP_STDIO_ENTRY, sessionAuth = undefined) {
  if (typeof ctx?.inject !== 'function') return;
  const auth = sessionAuthFromOptions(options, sessionAuth);
  ctx.inject([ACP_MCP_SERVICE], (acpCtx) => {
    const registry = acpCtx?.[ACP_MCP_SERVICE];
    if (typeof registry?.register !== 'function') return;
    acpCtx.effect(() => registry.register({
      id: ACP_MCP_SERVER_NAME,
      resolve: (context) => (isLoopbackServiceUrl(options?.serviceUrl)
        ? buildAcpMcpServer(options, entry, context, auth)
        : buildBaseAcpMcpServer(options, entry)),
    }));
  });
}

/**
 * 可选跟踪 1ACP 的 oneagentsAcpMcp 服务引用。
 * 不加入顶层 `inject`: 没有 1ACP 时 dreammate-node 必须照常启动；
 * 注入回调完成后用 effect 注册清理，卸载/重载时释放引用。
 */
function trackAcpMcpRegistry(ctx) {
  let tracked;
  try {
    if (typeof ctx?.inject === 'function') {
      ctx.inject([ACP_MCP_SERVICE], (acpCtx) => {
        const registry = acpCtx?.[ACP_MCP_SERVICE]
          ?? (typeof acpCtx?.get === 'function' ? acpCtx.get(ACP_MCP_SERVICE) : undefined);
        if (!registry || typeof registry !== 'object') return;
        if (typeof acpCtx?.effect === 'function') {
          acpCtx.effect(() => {
            tracked = registry;
            return () => { if (tracked === registry) tracked = undefined; };
          });
        } else {
          tracked = registry;
        }
      });
    }
  } catch { /* 可选服务：注入失败不得阻断 dreammate-node 加载 */ }
  return () => {
    if (tracked) return tracked;
    try {
      const direct = typeof ctx?.get === 'function' ? ctx.get(ACP_MCP_SERVICE) : undefined;
      return direct ?? ctx?.[ACP_MCP_SERVICE];
    } catch {
      return undefined;
    }
  };
}

export async function apply(ctx, input = {}) {
  const options = resolveServiceOptions(input);
  registerRowConfigRpc(ctx);
  await ctx.effect(() => acquireService(options));

  // Phase B-1 WP-4：DSH 进程内单点 dreammateSessionAuth（单点持 dmi_，按 sessionId 缓存 dms_）。
  const sessionAuth = new DreammateSessionAuthService(resolveSessionAuthOptions(input));
  if (typeof ctx.provide === 'function') {
    await ctx.effect(() => ctx.provide('dreammateSessionAuth', sessionAuth));
  }

  const toolTransport = input.toolTransport ?? 'auto';
  const allowSessionAuthFallback = input.sessionAuthFallback !== 'error';
  const getAcpMcpRegistry = trackAcpMcpRegistry(ctx);

  /**
   * 可选只读查询：1ACP 负责把 (sessionId → 当前 L3 execution) 映射暴露给标准 preset。
   * 服务/方法不存在或返回 null/undefined/非对象 → 返回 undefined，调用方严格回退 L2 dms_。
   * 方法抛错不降级为 L2：readOnly 硬锁不能因接缝故障被绕过。
   */
  async function executionForSession(sessionId) {
    const registry = getAcpMcpRegistry();
    if (typeof registry?.executionForSession !== 'function') return undefined;
    const execution = await registry.executionForSession(sessionId);
    return execution && typeof execution === 'object' && !Array.isArray(execution) ? execution : undefined;
  }

  /** Legacy / 非回环网关路径：进程内 MCP client（仅在无法拿到会话凭据时使用，不再常驻共享 client）。 */
  async function callToolInMemory(toolName, args) {
    const client = new Client({ name: nodePackage.name, version: nodePackage.version });
    const server = createMcpServer({ agentUrl: options.serviceUrl, exposeAccessControl: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      return await client.callTool({ name: toolName, arguments: args }, undefined, { timeout: 180_000 });
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  }

  for (const tool of DSH_TOOLS) {
    ctx.effect(() => ctx.tools.register({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      output: { schema: { type: 'object' }, render },
      async execute(args, exec) {
        exec?.signal?.throwIfAborted();
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          throw new TypeError('DreamMate tool arguments must be an object');
        }

        const sessionId = exec?.agent?.id;
        const useSessionHttp = toolTransport !== 'inmemory'
          && typeof sessionId === 'string' && sessionId.length > 0
          && isLoopbackServiceUrl(options.serviceUrl);

        if (useSessionHttp) {
          const execution = await executionForSession(sessionId);
          let grant;
          try {
            grant = await sessionAuth.resolveTokenForDshTool(exec, execution);
          } catch (error) {
            if (allowSessionAuthFallback && isSessionAuthUnavailable(error)) {
              // audit 过渡期：控制面未启动/无 dmi_ → 退回无身份旧通路（strict 模式数据面会 401）。
              const legacy = normalizeResult(tool.name, await callToolInMemory(tool.name, args));
              exec?.signal?.throwIfAborted();
              if (legacy.isError) throw new Error(JSON.stringify(legacy));
              return legacy;
            }
            throw error;
          }

          let raw;
          try {
            raw = await callDreammateMcpToolHttp({
              serviceUrl: options.serviceUrl,
              token: grant.token,
              toolName: tool.name,
              args,
              traceId: grant.traceId,
              signal: exec?.signal,
            });
          } catch (error) {
            if (error instanceof DreammateAuthError) {
              sessionAuth.noteDataPlaneAuthError(grant.sessionId, error.code, grant.jobId);
            }
            throw error;
          }
          exec?.signal?.throwIfAborted();

          const result = normalizeResult(tool.name, raw);
          if (result.isError) {
            const code = toolResultErrorCode(result);
            // S5：CallToolResult.isError 内嵌 TOKEN_REVOKED 也要立即清缓存并本地封禁，不留重试竞态窗口。
            // 带上 grant.jobId：L3 只封禁该 job 的 dmt_ 缓存，不误伤同 sessionId 的 L2 dms_。
            if (code === 'TOKEN_REVOKED'
              || (grant.jobId && (code === 'TOKEN_EXPIRED' || code === 'TOKEN_INVALID'))) {
              sessionAuth.noteDataPlaneAuthError(sessionId, code, grant.jobId);
            }
            const error = new Error(JSON.stringify(result));
            if (code) error.code = code;
            throw error;
          }
          return result;
        }

        // 无 SessionId（老调用方 / 非会话上下文）或非回环网关：保持原 MCP 语义的进程内通路。
        // The upstream gateway owns request timeouts. Await settlement rather than
        // abandoning a write and giving the caller a false cancellation guarantee.
        const result = normalizeResult(tool.name, await callToolInMemory(tool.name, args));
        exec?.signal?.throwIfAborted();
        // Returning isError:true as a normal value would look successful to DSH.
        if (result.isError) {
          const code = toolResultErrorCode(result);
          if (code === 'TOKEN_REVOKED' && typeof sessionId === 'string' && sessionId) {
            sessionAuth.noteDataPlaneAuthError(sessionId, 'TOKEN_REVOKED');
          }
          throw new Error(JSON.stringify(result));
        }
        return result;
      },
    }));
  }
  registerAcpMcp(ctx, options, undefined, sessionAuth);
}
