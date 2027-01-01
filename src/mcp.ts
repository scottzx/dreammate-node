/**
 * DreamMate MCP Gateway — 基于 Model Context Protocol 的分布式大模型能力网关。
 *
 * 采用「两阶段渐进式发现（Progressive Discovery）」与全网分布式节点拓扑架构：
 * 1. dreammate_list_nodes: 列出局域网/Tailnet 内所有在线设备节点（设备级发现）；
 * 2. dreammate_search_tools: 按用户意图检索少量具体方法摘要（推荐）；
 *    dreammate_search_skills / dreammate_read_skill: 独立项目技能的检索与固定版本按需读取；
 *    dreammate_list_services: 有界分页浏览本机或远端节点上的服务概况；
 *    dreammate_list_capabilities 为其向后兼容别名；
 * 3. dreammate_inspect: 按需获取目标节点上特定服务的方法契约与参数 Schema；
 * 4. dreammate_invoke: 通用分布式执行器，透明跨节点路由并执行服务；
 * 5. dreammate_download_skill: 从目标节点下载并安装/预览配套技能包；
 * 6. dreammate_manage_service: 部分生命周期管理（start / stop / status）。
 */
import { isIP } from 'node:net';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  CallToolResultSchema,
  ListToolsRequestSchema,
  type Tool,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_PORTS } from '@1agents/dreammate-network';
import type { RegisteredService, MethodDescriptor } from './registry.js';
import type { NetworkNode } from './identity.js';
import { directoryNodeUrl, findDirectoryNode, type DirectoryNode, type NodeDirectory } from './node-directory.js';
import { installSkillPackage, listSkillArchive } from './skills.js';
import { withRequestTimeout } from './request-timeout.js';
import { pageResponse, parsePageOptions } from './tool-search.js';
import { discoverEmbeddingProviders } from './embedding-providers.js';
import { scanSkillCatalog, type SkillCatalogScan } from './skill-catalog.js';
import type { SkillSummary } from './skill-sources.js';
import { installMcpReload } from './mcp-runtime.js';
import { loadPrivateMcpSources, type PrivateMcpSources } from './mcp-client-sources.js';
import { DEVICE_INFO_PROTOCOL, parseDeviceInfo } from './device-info.js';
import { needsTypeRestore, restoreTypedParams } from './param-types.js';
import { resolveAutoAuthToken, resolveIssuerToken } from './auth-cli.js';
import {
  authContextScope,
  evaluateMcpTool,
  evaluateMethodInvoke,
  evaluateNodeAccess,
  evaluateServiceAccess,
  evaluateServiceSkillAccess,
  evaluateSkillAccess,
  filterServiceSkillEntriesForScope,
  isMethodDescriptorReadOnly,
  applySkillHints,
  resolveTraceId,
  type AuthContext,
} from './auth-policy.js';
import { AuthStore, defaultAuthDir } from './auth-store.js';
import { isValidTokenFormat, type TokenScope } from './auth-types.js';

// Follow the handler generation during SIGHUP reloads so a resident client does
// not retain the old search deadlines through Node's dependency module cache.
const retrievalUrl = new URL(new URL(import.meta.url).pathname.endsWith('.ts') ? './tool-search.ts' : './tool-search.js', import.meta.url);
const generation = new URL(import.meta.url).searchParams.get('build');
if (generation) retrievalUrl.searchParams.set('build', generation);
const { searchTools, searchSkills } = await import(retrievalUrl.href) as typeof import('./tool-search.js');

export interface McpOptions {
  agentUrl?: string;
  /** Startup-only private sources. Never registered with an HTTP node or selected by tool arguments. */
  privateMcpSources?: PrivateMcpSources;
  /** Private client configuration file; used by the stdio entry point only. */
  mcpConfig?: string;
  /** Explicitly imported address snapshot. No live topology queries in this mode. */
  nodeDirectory?: NodeDirectory;
  /** Optional local embedding endpoint, shared by method and skill searches. */
  embeddingUrl?: string;
  embeddingModel?: string;
  embeddingTimeoutMs?: number;
  /** 本机访问控制面。stdio 入口默认可用；公网 HTTP 入口必须关掉。 */
  exposeAccessControl?: boolean;
  accessUrl?: string;
  /** 只暴露这些工具。不设则暴露当前入口允许的全部工具。 */
  allowedTools?: readonly string[];
  /**
   * Phase B-1 统一鉴权上下文（:36908 数据面 / POST /mcp 按请求解析后注入）。
   * 未设置表示旧入口（stdio 本地 / 无鉴权单测）不做 Scope 过滤。
   */
  authContext?: AuthContext;
  /** Phase B-1 审计落盘；每次 MCP tools/call 追加一条结构化审计记录。 */
  authStore?: AuthStore;
  /**
   * Phase B-1 §5.4：stdio / 一次性 CLI 自动取证的本机 dmc_。
   * 只在本机回环 :36908 网关请求附带 Bearer；远端节点绝不透传本机 Token 原文。
   */
  authToken?: string;
  /** Phase B-1：认证根目录（默认 ~/.1agents/auth），stdio 自动取证缓存用。 */
  authDir?: string;
  /** stdio 模式本地验证 authToken 失败时的 TOKEN_* 错误（fail-closed，禁止执行）。 */
  authTokenError?: { errorCode: 'TOKEN_INVALID' | 'TOKEN_EXPIRED' | 'TOKEN_REVOKED'; reason: string };
  /**
   * 内部状态：携带了合法形态的 authToken，但本机既验不过也不能证明由本机签发。
   * 远端网关可能认得它，所以不伪造 TOKEN_*；但所有本地执行面必须 fail-closed。
   */
  unverifiedAuthToken?: boolean;
}

/** 运行时鉴权用的本机 AuthStore 缓存（按认证根目录复用；Token 记录每次都从磁盘重读）。 */
const RUNTIME_AUTH_STORES = new Map<string, AuthStore>();

function runtimeAuthStore(options: McpOptions): AuthStore {
  if (options.authStore) return options.authStore;
  const authDir = options.authDir ?? defaultAuthDir();
  const cached = RUNTIME_AUTH_STORES.get(authDir);
  if (cached) return cached;
  const store = new AuthStore({ authDir });
  RUNTIME_AUTH_STORES.set(authDir, store);
  return store;
}

/**
 * Phase B-1 M5：stdio / CLI 模式的运行时鉴权解析（每次请求都重算）。
 *
 * - 传了 authToken：每次 tools/list 与 tools/call 都用本机 AuthStore 重新验证它，
 *   长驻 stdio 进程启动之后的吊销 / 过期 / 热改 Scope 立即生效（不再沿用启动时的快照）。
 * - 只传了静态 authContext（HTTP/DSH 入口按请求注入）：直接使用，不做二次判定。
 *
 * 判定权威：本机 AuthStore 只对本机签发的 Token 有话语权。
 * - 命中本机签发记录 → 过期 / 已吊销一律 fail-closed（TOKEN_EXPIRED / TOKEN_REVOKED）。
 * - 形态非法 → fail-closed（TOKEN_INVALID）：它不可能是任何网关的合法凭据。
 * - 本机不认识的合法形态 Token（例如 DREAMMATE_MCP_TOKEN 指向别处网关）→ 不越权臆断，
 *   交由目标网关按自己的鉴权判定。
 */
function resolveRuntimeAuth(options: McpOptions): McpOptions {
  if (options.authTokenError) return options;
  if (!options.authToken) return options;
  const store = runtimeAuthStore(options);
  let verified: ReturnType<AuthStore['verifyDataToken']>;
  try { verified = store.verifyDataToken(options.authToken); }
  catch (error) {
    return {
      ...options,
      authContext: undefined,
      authTokenError: { errorCode: 'TOKEN_INVALID', reason: `Token 校验失败: ${error instanceof Error ? error.message : String(error)}` },
    };
  }
  if (verified.ok) {
    const resolved = resolveTraceId(verified.record, undefined);
    return {
      ...options,
      authContext: {
        record: verified.record,
        scope: verified.record.scope,
        traceId: resolved.traceId,
        traceOverrideIgnored: resolved.traceOverrideIgnored,
        authMode: store.getMode(),
        transport: 'stdio',
        token: options.authToken,
        kind: 'token',
      },
      authTokenError: undefined,
    };
  }
  if (verified.matchedRecord) {
    // 本机签发的 Token 已过期 / 已吊销：一律 fail-closed，并把身份留给审计链。
    return { ...options, authContext: undefined, authTokenError: { errorCode: verified.errorCode, reason: verified.reason } };
  }
  if (!isValidTokenFormat(options.authToken)) {
    return { ...options, authContext: undefined, authTokenError: { errorCode: 'TOKEN_INVALID', reason: verified.reason } };
  }
  if (isLocalTokenAuthority(store, options)) {
    // 本机就是签发方：它不认识的凭据一律按非法处理，绝不静默放行。
    return { ...options, authContext: undefined, authTokenError: { errorCode: 'TOKEN_INVALID', reason: verified.reason } };
  }
  // 本机不认识的合法形态 Token：本地不臆断并禁用所有本地执行面；交给目标网关按自己的鉴权判定。
  return { ...options, authContext: undefined, authTokenError: undefined, unverifiedAuthToken: true };
}

/**
 * 本机是否是这个 Token 的签发方：只有回环入口且确有本机签发记录时才成立。
 * 省略 authDir 时运行时 store 仍指向 defaultAuthDir()；空目录不冤枉任何凭据。
 */
function isLocalTokenAuthority(store: AuthStore, options: McpOptions): boolean {
  if (!isLoopbackGatewayUrl(options.agentUrl ?? DEFAULT_AGENT_URL)) return false;
  // 省略 authDir 时 runtimeAuthStore() 仍解析到默认目录，本机有记录就必须权威验签。
  try {
    if (store.listTokens({ includeRevoked: true }).length > 0) return true;
  } catch { /* 单份状态损坏不直接放行；继续检查显式目录 */ }
  if (!options.authDir) return false;
  try { return new AuthStore({ authDir: options.authDir }).listTokens({ includeRevoked: true }).length > 0; }
  catch { return false; }
}

const DEFAULT_AGENT_URL = `http://127.0.0.1:${DEFAULT_PORTS['node-agent']}`;

function nodeBaseUrl(localAgentUrl: string, node: NetworkNode): string {
  return node.is_self ? localAgentUrl : `http://${node.ipv4 || node.dnsName || node.name}:${DEFAULT_PORTS['node-agent']}`;
}

/** Resolve before sending a request. Never replay a mutation after a network error. */
async function resolveNodeBaseUrl(localAgentUrl: string, node?: string, directory?: NodeDirectory, options?: McpOptions): Promise<string> {
  if (node === '@client') throw new Error('@client 仅支持当前进程私有 MCP 的 search/services/inspect/invoke，不是网络节点');
  if (!node || node === 'localhost' || node === '127.0.0.1') return localAgentUrl;
  if (/^https?:\/\//.test(node)) return node.replace(/\/+$/, '');
  const cached = directory ? findDirectoryNode(directory, node) : undefined;
  if (cached) return directoryNodeUrl(cached);
  if (isIP(node)) return `http://${isIP(node) === 6 ? `[${node}]` : node}:${DEFAULT_PORTS['node-agent']}`;
  // Preserve an explicitly supplied host:port.
  if (node.includes(':')) return `http://${node}`;
  if (directory) {
    throw new Error(`节点不在导入的地址簿中: ${node}；请重新导入、指定完整 URL 或使用 --live`);
  }
  const wanted = node.toLowerCase().replace(/\.$/, '');
  let nodes: NetworkNode[] = [];
  try {
    const response = await fetch(`${localAgentUrl}/nodes`, {
      signal: AbortSignal.timeout(3000),
      headers: options ? authOutboundHeaders(localAgentUrl, localAgentUrl, options) : undefined,
    });
    if (response.ok) {
      const data = await response.json() as { nodes?: NetworkNode[] };
      if (Array.isArray(data.nodes)) nodes = data.nodes;
    } else await response.body?.cancel();
  } catch { /* An unregistered DNS host remains usable without the local agent. */ }
  const matches = nodes.filter(n => n && [n.node_id, n.name, n.dnsName, n.ipv4]
    .some(alias => typeof alias === 'string' && alias.toLowerCase().replace(/\.$/, '') === wanted));
  if (matches.length > 1) throw new Error(`节点名称不唯一: ${node}，请指定 IP 或完整域名`);
  return matches[0] ? nodeBaseUrl(localAgentUrl, matches[0]) : `http://${node}:${DEFAULT_PORTS['node-agent']}`;
}

function serviceHealth(service: RegisteredService) {
  return {
    status: service.lastProbedAt ? service.liveness : 'unknown',
    checked_at: service.lastProbedAt ?? null,
    scope: 'registered_health_endpoint',
    methods_verified: false,
  };
}

function jsonResult(data: Record<string, unknown>, isError = false) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: data, ...(isError ? { isError: true } : {}) };
}

function timedOut(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

interface NodeScan {
  node: string;
  url: string;
  status: 'ok' | 'http_error' | 'timeout' | 'unreachable' | 'invalid_response' | 'unsupported';
  checked_at: string;
  http_status?: number;
  error?: string;
  error_code?: string;
}

async function scanServices(url: string, node: string, options?: McpOptions, agentUrl?: string) {
  const networkNode = node === '@client' ? url : node;
  const scan: NodeScan = { node: networkNode, url, status: 'ok', checked_at: new Date().toISOString() };
  let services: (RegisteredService & { node: string; gateway_url: string })[] = [];
  try {
    const res = await withRequestTimeout(async signal => {
      const response = await fetch(`${url}/services`, {
        signal,
        headers: agentUrl && options ? authOutboundHeaders(agentUrl, url, options) : undefined,
      });
      const data = response.ok ? await response.json() : await response.body?.cancel();
      return { status: response.status, ok: response.ok, data };
    }, 3000);
    scan.http_status = res.status;
    if (!res.ok) {
      scan.status = 'http_error';
    } else {
      const data = res.data as { node?: string; services: RegisteredService[] } | null;
      if (!data || !Array.isArray(data.services) || data.services.some(s => !s || typeof s.id !== 'string')) {
        scan.status = 'invalid_response';
      } else services = data.services.map(s => ({ ...s, node: data.node === '@client' ? networkNode : data.node ?? networkNode, gateway_url: url }));
    }
  } catch (error) {
    scan.status = timedOut(error) ? 'timeout' : error instanceof SyntaxError ? 'invalid_response' : 'unreachable';
    scan.error = error instanceof Error ? error.message : String(error);
    const cause = error instanceof Error ? error.cause as { code?: string } | undefined : undefined;
    if (typeof cause?.code === 'string') scan.error_code = cause.code;
  }
  return { scan, services };
}

function extractSkillsMap(service: RegisteredService): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (service.skills) {
    if (Array.isArray(service.skills)) {
      for (const item of service.skills) {
        if (item && typeof item === 'object' && 'name' in item) {
          result[String(item.name)] = item;
        }
      }
    } else if (typeof service.skills === 'object') {
      Object.assign(result, service.skills);
    }
  }
  if (service.metadata?.skills && typeof service.metadata.skills === 'object') {
    if (Array.isArray(service.metadata.skills)) {
      for (const item of service.metadata.skills) {
        if (item && typeof item === 'object' && 'name' in item) {
          result[String(item.name)] = item;
        }
      }
    } else {
      Object.assign(result, service.metadata.skills);
    }
  }
  if (service.metadata?.remote_skill && typeof service.metadata.remote_skill === 'object') {
    const rs = service.metadata.remote_skill as { name?: string };
    const key = rs.name || 'default';
    if (!result[key]) {
      result[key] = rs;
    }
  }
  return result;
}

/** 本机节点别名：allowedNodes 里只出现这些别名时，Scope 只能触达本机。 */
const LOCAL_NODE_ALIASES = new Set(['localhost', '127.0.0.1', '::1', 'local']);

/**
 * Phase B-1 M6：Scope 的 allowedNodes 判定权威在「任何网络 I/O 之前」。
 * allowedNodes 只有本机别名（没有通配 `*`，也没有别的远端节点）时，
 * 连远端节点清单都不许发现，更不许发起任何远端 HTTP 扫描。
 */
function scopeAllowsRemoteNodes(scope: TokenScope): boolean {
  const allowedNodes = scope.allowedNodes ?? (scope.profile === 'restricted' ? ['localhost'] : undefined);
  if (allowedNodes === undefined) return true;
  return allowedNodes.some(pattern => !LOCAL_NODE_ALIASES.has(pattern.trim().toLowerCase()));
}

/** 地址簿节点是否在 Scope 内（本机节点按 localhost 判定，其余按节点别名判定）。 */
function directoryNodeAllowed(scope: TokenScope, node: DirectoryNode, agentUrl: string): boolean {
  if (isLocalGatewayUrl(agentUrl, node.agent_url)) return evaluateNodeAccess(scope, 'localhost').allow;
  return nodeRecordAllowed(scope, node);
}

/** Shared discovery preserves failed scans even when a search has no matches. */
async function discoverTargets(agentUrl: string, node: string | undefined, options: McpOptions) {
  let discovery: { status: string; error?: string; exported_at?: string; scope?: string } = { status: 'ok' };
  let targets: { url: string; name: string }[];
  const scope = scopeOf(options);
  const localAllowed = !scope || evaluateNodeAccess(scope, 'localhost').allow;
  const remoteAllowed = !scope || scopeAllowsRemoteNodes(scope);
  if (node === 'all' && options.nodeDirectory) {
    discovery = { status: 'cached', exported_at: options.nodeDirectory.exported_at, scope: 'imported_nodes_only' };
    targets = options.nodeDirectory.nodes
      .filter(n => !scope || directoryNodeAllowed(scope, n, agentUrl))
      .map(n => ({ url: directoryNodeUrl(n), name: n.name }));
    if (scope && localAllowed && !targets.some(t => isLocalGatewayUrl(agentUrl, t.url))) {
      targets.unshift({ url: agentUrl, name: 'local' });
    }
  } else if (node === 'all' && scope && !remoteAllowed) {
    // M6：仅本机可达的 Scope —— 不发现远端节点，只扫本机网关。
    discovery = { status: 'ok', scope: 'localhost_only' };
    targets = localAllowed ? [{ url: agentUrl, name: 'local' }] : [];
  } else if (node === 'all') {
    try {
      const response = await fetch(`${agentUrl}/nodes`, {
        signal: AbortSignal.timeout(3000),
        headers: authOutboundHeaders(agentUrl, agentUrl, options),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`HTTP ${response.status}`); }
      const data = await response.json() as { nodes: NetworkNode[] };
      if (!Array.isArray(data.nodes) || data.nodes.length === 0) throw new Error('Invalid or empty node topology');
      const self = data.nodes.find(n => n.is_self);
      if (self && self.network_online !== undefined && self.network_online !== true) {
        discovery = { status: 'partial', error: 'Tailnet 状态不可用，节点清单可能仅包含本机' };
      }
      // M6：候选远端节点先过 evaluateNodeAccess，再决定要不要发起 HTTP 扫描。
      targets = data.nodes.filter(n => n.online || n.is_self)
        .filter(n => !scope || nodeRecordAllowed(scope, n))
        .map(n => ({ url: nodeBaseUrl(agentUrl, n), name: n.name }));
    } catch (error) {
      discovery = { status: 'failed', error: `节点发现失败，仅扫描本机: ${error instanceof Error ? error.message : String(error)}` };
      targets = localAllowed ? [{ url: agentUrl, name: 'local' }] : [];
    }
  } else if (node === undefined) {
    // 省略 node：只查本机网关（Scope 不允许本机时一个目标都不扫）。
    targets = localAllowed ? [{ url: agentUrl, name: 'local' }] : [];
  } else {
    // 点名访问：显式远端 node（含完整 URL、IP 或主机名）先过 Scope 硬边界；
    // 越权直接不发网络请求，不能靠目标网关响应来间接探测可达性。
    const normalized = normalizedNodeName(node);
    const explicitRemoteNode = node !== '@client' && normalized !== 'localhost';
    // allowedNodes 只含本机别名时，任何显式远端目标都在发请求前拒绝；
    // 已开放远端 Scope 时保留按节点名/URL 点名的旧能力，由结果侧继续做服务级裁剪。
    if (scope && explicitRemoteNode && !evaluateNodeAccess(scope, normalized).allow
      && !scopeAllowsRemoteNodes(scope)) {
      return {
        targets: [],
        discovery: { status: 'ok', scope: 'scope_denied', error: `节点 ${normalized} 不在 allowedNodes 白名单` },
      };
    }
    targets = [{ url: await resolveNodeBaseUrl(agentUrl, node, options.nodeDirectory, options), name: node || 'local' }];
  }
  return { targets, discovery };
}

async function discoverServices(agentUrl: string, node: string | undefined, options: McpOptions) {
  if (options.unverifiedAuthToken && node === '@client') {
    const scan: NodeScan = { node: '@client', url: 'client-private:', status: 'unsupported',
      checked_at: new Date().toISOString(), error: 'TOKEN_INVALID: 未验证的 authToken 不能访问私有 MCP' };
    return {
      services: [],
      evidence: { scope: '@client', partial: false,
        discovery: { status: 'ok', scope: 'unverified_auth_token', error: undefined },
        scans: [scan] },
      allFailed: true,
      scopeDenied: undefined,
    };
  }
  const { targets, discovery } = node === '@client' ? { targets: [], discovery: { status: 'ok' } }
    : await discoverTargets(agentUrl, node, options);
  if (discovery.scope === 'scope_denied') {
    return {
      services: [],
      evidence: { scope: node || 'local', partial: false, discovery, scans: [] },
      allFailed: false,
      scopeDenied: discovery.error,
    };
  }
  const batches = await Promise.all(targets.map(t => scanServices(t.url, t.name, options, agentUrl)));
  if (!options.unverifiedAuthToken && (node === undefined || node === 'all' || node === '@client')) {
    if (options.privateMcpSources) batches.push({
      scan: { node: '@client', url: 'client-private:', status: 'ok', checked_at: new Date().toISOString() },
      services: options.privateMcpSources.list().map(service => ({ ...service,
        node: '@client', gateway_url: 'client-private:', metadata: { ...service.metadata, client_private: true } })),
    });
    else if (node === '@client') batches.push({ scan: { node: '@client', url: 'client-private:',
      status: 'unsupported', checked_at: new Date().toISOString(), error: '未配置当前进程私有 MCP' }, services: [] });
  }
  const scans = batches.map(b => b.scan);
  return {
    services: batches.flatMap(b => b.services),
    evidence: {
      scope: node || 'local',
      partial: discovery.status !== 'ok' || scans.length === 0 || scans.some(s => s.status !== 'ok'),
      discovery,
      scans,
    },
    allFailed: scans.length === 0 || scans.every(s => s.status !== 'ok'),
    scopeDenied: undefined,
  };
}

async function discoverSkills(agentUrl: string, node: string, options: McpOptions) {
  const { targets, discovery } = await discoverTargets(agentUrl, node, options);
  const batches = await Promise.all(targets.map(async target => {
    // A failed gateway probe already bounds unreachable nodes to three seconds.
    // Reachable skill providers get a separate budget for each catalog page.
    const services = await scanServices(target.url, target.name, options, agentUrl);
    if (services.scan.status !== 'ok') return { scan: services.scan, skills: [], services: [], providerScan: services.scan };
    const catalog = options.authContext
      ? await scanSkillCatalogAuthorized(agentUrl, target.url, target.name, options)
      : await scanSkillCatalog(target.url, target.name);
    return { ...catalog, services: services.services, providerScan: services.scan };
  }));
  const scans = batches.map(batch => batch.scan);
  return {
    skills: batches.flatMap(batch => batch.skills), services: batches.flatMap(batch => batch.services),
    providerDiscoveryPartial: batches.some(batch => batch.providerScan.status !== 'ok'),
    evidence: { scope: node, discovery, scans,
      partial: discovery.status !== 'ok' || scans.length === 0
        || scans.some(scan => scan.status !== 'ok' || ('catalog_truncated' in scan && scan.catalog_truncated)
          || ('diagnostics_count' in scan && scan.diagnostics_count)),
    },
    allFailed: batches.every(batch => batch.skills.length === 0) && (scans.length === 0 || scans.every(scan => scan.status !== 'ok')),
  };
}

const PAGE_PROPERTIES = {
  limit: { type: 'integer', minimum: 1, maximum: 20, description: '每页最多返回条数（浏览默认 10，上限 20）' },
  offset: { type: 'integer', minimum: 0, description: '分页起始位置（默认 0）；优先细化查询，需要更多候选时使用 next_offset' },
  max_chars: { type: 'integer', minimum: 1000, maximum: 12000, description: '返回摘要的字符预算（默认 6000，上限 12000）' },
};

function shortText(value: unknown, max = 240): string {
  const text = typeof value === 'string' ? value : '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function methodNames(service: RegisteredService) {
  return [...new Set([...Object.keys(service.methods ?? {}), ...(service.capabilities ?? [])])];
}

function boundedEvidence(evidence: Awaited<ReturnType<typeof discoverServices>>['evidence'], args: Record<string, unknown>) {
  const { maxChars } = parsePageOptions(args);
  const scanLimit = Math.min(4, Math.max(1, Math.floor(maxChars / 2000)));
  const scans = evidence.scans.length > scanLimit
    ? [...evidence.scans.filter(s => s.status !== 'ok'), ...evidence.scans.filter(s => s.status === 'ok')].slice(0, scanLimit)
    : evidence.scans;
  const result = {
    scope: shortText(evidence.scope, 40), partial: evidence.partial,
    discovery: { ...evidence.discovery, ...(evidence.discovery.error ? { error: shortText(evidence.discovery.error, 80) } : {}) },
    scan_count: evidence.scans.length,
    scans_omitted: evidence.scans.length - scans.length,
    scan_status_counts: Object.fromEntries([...new Set(evidence.scans.map(s => s.status))]
      .map(status => [status, evidence.scans.filter(s => s.status === status).length])),
    scans: scans.map(s => ({ node: shortText(s.node, 40), url: shortText(s.url, 160),
      status: s.status, checked_at: s.checked_at,
      ...(s.http_status ? { http_status: s.http_status } : {}),
      ...(s.error ? { error: shortText(s.error, 60) } : {}),
      ...(s.error_code ? { error_code: shortText(s.error_code, 40) } : {}),
      ...('catalog_truncated' in s && s.catalog_truncated ? { catalog_truncated: true } : {}),
      ...('diagnostics_count' in s && s.diagnostics_count ? { diagnostics_count: s.diagnostics_count } : {}),
    })),
  };
  // Reserve most of even the smallest budget for method/service results and paging metadata.
  const evidenceBudget = Math.min(1000, Math.max(500, maxChars - 500));
  while (result.scans.length > 1 && JSON.stringify(result, null, 2).length > evidenceBudget) {
    result.scans.pop();
    result.scans_omitted++;
  }
  return result;
}

export const MCP_TOOLS: Tool[] = [
  {
    name: 'dreammate_search_skills',
    description: '按任务跨节点检索项目或独立目录发布的 Skill，只返回名称、用途、来源和内容版本；支持 source_id、scope、project_id 过滤，关键词检索可用时结合已发现的本地向量模型。选中后用 dreammate_read_skill 读取完整指南及按需资源；如需一键复制到本地 .agents/skills/，可调用本机 dreammate-skill-manager 服务的 copy 方法。搜索不会安装技能或执行脚本。',
    inputSchema: { type: 'object', properties: {
      query: { type: 'string', minLength: 1, maxLength: 2000, description: '任务描述或技能名称，不能为空' },
      node: { type: 'string', default: 'all', description: '默认跨已知节点；localhost 限定入口网关，也可指定节点名、IP 或 URL' },
      source_id: { type: 'string', description: '可选技能来源 ID，来自搜索结果或本机 skills list' },
      scope: { type: 'string', enum: ['user', 'system', 'project'], description: '可选技能范围过滤' },
      project_id: { type: 'string', pattern: '^[a-f0-9]{20}$', description: '可选项目 ID，仅返回该项目来源的技能' },
      ...PAGE_PROPERTIES,
      limit: { ...PAGE_PROPERTIES.limit, default: 15 },
      max_chars: { ...PAGE_PROPERTIES.max_chars, default: 12000 },
    }, required: ['query'] },
  },
  {
    name: 'dreammate_read_skill',
    description: '从搜索结果指定的节点读取完整 Skill 指南，或按相对路径读取一个配套资源。必须带搜索返回的 revision；源文件变化会返回版本冲突，应重新检索。内容来自源节点，路径和运行依赖属于该节点；读取不会安装技能或执行脚本。',
    inputSchema: { type: 'object', properties: {
      skill_id: { type: 'string', description: '搜索结果中的技能 id' },
      revision: { type: 'string', pattern: '^[a-f0-9]{64}$', description: '搜索结果中的整包内容哈希，保证指南与资源版本一致' },
      node: { type: 'string', description: '搜索结果中的节点名、IP 或 URL；省略时读取入口网关' },
      resource: { type: 'string', description: '可选技能包内相对文件路径，例如 references/stages.md；省略时返回完整指南和资源清单' },
    }, required: ['skill_id', 'revision'] },
  },
  {
    name: 'dreammate_search_tools',
    description:
      '首选工具发现入口：默认跨节点搜索具体方法，最多返回 15 条相关方法摘要，并遵守字符预算；相关性允许时优先覆盖 2–3 个工具集。支持本地语义检索，未配置或不可用时降级为有界词法检索。先搜索，再对选中的方法 dreammate_inspect 获取 Schema；低匹配时细化 query 或分页。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 2000, description: '要完成的具体任务或工具名称；应描述动作和对象，不能为空' },
        node: { type: 'string', default: 'all', description: '默认 all：扫描已知节点与本进程私有来源；@client 仅查私有 MCP，localhost 仅查入口网关，也可指定节点名/IP/URL' },
        kind: { type: 'string', description: '可选服务类型过滤' },
        service_id: { type: 'string', description: '可选：仅搜索指定服务的方法' },
        include_disabled: { type: 'boolean', description: '是否包含禁用服务（默认 false）' },
        ...PAGE_PROPERTIES,
        limit: { ...PAGE_PROPERTIES.limit, default: 15, description: '每页最多返回条数（默认 15，上限 20）；字符预算不足时可能更少' },
        max_chars: { ...PAGE_PROPERTIES.max_chars, default: 12000, description: '搜索摘要的字符预算（默认及上限 12000）；可调小以节省上下文，返回条数可能相应减少' },
      },
      required: ['query'],
    },
  },
  {
    name: 'dreammate_list_nodes',
    description:
      '发现局域网/Tailnet 中所有已知设备节点，展示原有网络状态、网关探活，以及设备型号、系统和本地网卡信息（需新版网关）；网络在线不代表服务可用。',
    inputSchema: {
      type: 'object',
      properties: {
        online_only: {
          type: 'boolean',
          description: '是否仅列出当前在线的设备节点（默认 true）',
        },
        keyword: {
          type: 'string',
          description: '可选关键词（模糊匹配节点名称或操作系统类型）',
        },
      },
    },
  },
  {
    name: 'dreammate_list_services',
    description:
      '分页浏览已注册服务的短摘要；寻找具体任务的方法时优先使用 dreammate_search_tools。默认最多 10 个服务，每个服务最多 6 项方法名；支持描述关键词，不返回入参 Schema。',
    inputSchema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: '指定设备名/IP 或 all；@client 仅查本进程私有 MCP。省略时查询入口网关与私有来源。',
        },
        keyword: {
          type: 'string',
          description: '可选关键词（匹配服务 ID、名称、分类、方法名称和描述、技能名称和描述）',
        },
        kind: {
          type: 'string',
          description: '可选服务类型过滤（如 generic, agent_runtime, session_registry, resource_provider 等）',
        },
        include_disabled: {
          type: 'boolean',
          description: '是否包含已被软禁用的服务（默认 false）',
        },
        ...PAGE_PROPERTIES,
      },
    },
  },
  {
    name: 'dreammate_list_capabilities',
    description:
      'dreammate_list_services 的分页浏览兼容别名。寻找具体任务的方法时优先使用 dreammate_search_tools。',
    inputSchema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: '指定设备名/IP；@client 仅查私有 MCP。省略时查询入口网关与私有来源。',
        },
        keyword: {
          type: 'string',
          description: '可选关键词',
        },
        kind: {
          type: 'string',
          description: '可选服务类型过滤',
        },
        include_disabled: {
          type: 'boolean',
          description: '是否包含已禁用服务',
        },
        ...PAGE_PROPERTIES,
      },
    },
  },
  {
    name: 'dreammate_inspect',
    description:
      '搜索选定方法后，指定 service_id 和 method 获取该方法完整 Schema；省略 method 仅返回分页方法描述目录（默认 10 项），不会展开整个服务的参数。也可指定 skill 查看业务 SOP。',
    inputSchema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: '使用搜索结果的 node；@client 表示本进程私有 MCP。省略时为入口网关。',
        },
        service_id: {
          type: 'string',
          description: '要查询的目标服务 ID',
        },
        method: {
          type: 'string',
          description: '可选：指定要查询的具体某项方法契约与入参 JSON Schema（例如 "asr.transcribe"）',
        },
        skill: {
          type: 'string',
          description: '可选：指定要查看的配套业务 SOP 或技能指南名称（查看操作规范、多步骤指导书）',
        },
        capability: {
          type: 'string',
          description: '可选（向后兼容别名，同 method）：指定要查询的方法名',
        },
        ...PAGE_PROPERTIES,
      },
      required: ['service_id'],
    },
  },
  {
    name: 'dreammate_invoke',
    description:
      '通用分布式执行器：通过 DreamMate 网关透明路由并执行指定节点与服务的方法。',
    inputSchema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: '使用搜索结果的 node；@client 表示本进程私有 MCP。省略时为入口网关。',
        },
        service_id: {
          type: 'string',
          description: '目标服务 ID',
        },
        method: {
          type: 'string',
          description: '要调用的方法名（例如 "asr.transcribe"）',
        },
        capability: {
          type: 'string',
          description: '可选（向后兼容别名，同 method）：要调用的方法名',
        },
        params: {
          type: 'object',
          additionalProperties: true,
          description: '传递给该方法的参数键值对。数字和布尔值保持 JSON 类型，不要写成字符串。',
        },
      },
      required: ['service_id'],
    },
  },
  {
    name: 'dreammate_download_skill',
    description:
      '分布式 SkillsHub：从目标节点下载指定服务的配套完整技能包（包含 SKILL.md、脚本与静态资源），可直接安装到本地技能目录供 Agent 使用，或以内存预览模式查看。',
    inputSchema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: '可选：目标服务所在的设备节点名称或 IP（省略时为本机）',
        },
        service_id: {
          type: 'string',
          description: '目标服务 ID（例如 "transcribe"）',
        },
        skill: {
          type: 'string',
          description: '要下载的技能名称（例如 "transcribe"）',
        },
        target_dir: {
          type: 'string',
          description: '安装目标根目录（默认 "~/.gemini/config/skills"）。若 install 为 true，则解压到该目录下以技能名命名的子目录。',
        },
        install: {
          type: 'boolean',
          description: '是否落盘解压安装到 target_dir（默认 true；若为 false 则仅在内存中解析并返回技能文件列表与 SOP 内容）。',
        },
      },
      required: ['service_id', 'skill'],
    },
  },
  {
    name: 'dreammate_manage_service',
    description:
      '管理服务的生命周期（按需启动常驻 HTTP 服务、优雅停止常驻服务释放显存/内存、或查看运行状态与执行模式）。',
    inputSchema: {
      type: 'object',
      properties: {
        node: {
          type: 'string',
          description: '可选：目标服务所在的设备节点名称或 IP（省略时为本机）',
        },
        service_id: {
          type: 'string',
          description: '目标服务 ID（例如 "transcribe"）',
        },
        action: {
          type: 'string',
          enum: ['start', 'stop', 'status'],
          description: '操作类型：start（按需启动常驻服务）、stop（停止服务释放资源）、status（查询服务状态与启停能力）',
        },
      },
      required: ['service_id', 'action'],
    },
  },
  {
    name: 'dreammate_access',
    description: '管理本机公网访问开关。只在本机 stdio 入口可用；明文 token 不会出现在公网 HTTP 入口。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'enable', 'disable', 'rotate', 'show-token'],
          description: 'status 只返回掩码；enable/rotate/show-token 在本机返回明文 token。',
        },
      },
      required: ['action'],
    },
  },
];

/** 公网 HTTP 入口永远不暴露的本机管理工具。 */
export const LOCAL_ONLY_MCP_TOOLS = ['dreammate_access'] as const;

// ---------------------------------------------------------------------------
// Phase B-1 统一 Scope 过滤（四点一致：tools/list、发现、执行期硬拦截、Skill）
// ---------------------------------------------------------------------------

function scopeOf(options: McpOptions): TokenScope | undefined {
  return authContextScope(options.authContext);
}

function scopeDeniedResult(reason?: string): CallToolResult {
  return jsonResult({ error_code: 'SCOPE_DENIED', error: reason ?? '超出 Token Scope 的访问被拒绝', decision: 'deny' }, true);
}

/** Phase B-1：节点参数规范化（localhost 别名 / URL host）；用于任何网络 I/O 之前的 evaluateNodeAccess 硬边界。 */
function normalizedNodeName(node: string | undefined | null): string {
  if (node === undefined || node === null) return 'localhost';
  const trimmed = String(node).trim();
  if (!trimmed) return 'localhost';
  if (/^https?:\/\//i.test(trimmed)) {
    try { return new URL(trimmed).hostname.replace(/^\[|\]$/g, '').toLowerCase() || 'localhost'; } catch { return trimmed; }
  }
  const lowered = trimmed.toLowerCase();
  if (lowered === 'local' || lowered === 'localhost' || lowered === '127.0.0.1' || lowered === '::1') return 'localhost';
  return trimmed;
}

type ScopeService = RegisteredService & { node?: string; gateway_url?: string };

function isLocalGatewayUrl(agentUrl: string, url: string | undefined): boolean {
  if (!url) return false;
  return url.replace(/\/+$/, '') === agentUrl.replace(/\/+$/, '');
}

function isLoopbackGatewayUrl(agentUrl: string): boolean {
  try {
    const host = new URL(agentUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  } catch { return false; }
}

/**
 * 内部回环调用的转发头（§3.4 跨节点调用 + §7 下游预留头）：
 * - 同机回环（targetUrl === agentUrl）复用同一个 Bearer Token，防止 strict 模式被 401 拦掉；
 * - 远端节点绝不透传本机 dms_/dmt_ 原文，只透传 X-DreamMate-Trace-Id 与只读审计头。
 */
function authOutboundHeaders(agentUrl: string, targetUrl: string | undefined, options: McpOptions): Record<string, string> {
  const context = options.authContext;
  const sameGateway = isLocalGatewayUrl(agentUrl, targetUrl ?? agentUrl);
  // §5.4 stdio / 一次性 CLI 的 authToken 只属于本机 :36908：必须是回环且同 origin，绝不发给远端节点。
  const localAuthToken = sameGateway && isLoopbackGatewayUrl(agentUrl) ? options.authToken : undefined;
  if (!context) return localAuthToken ? { authorization: `Bearer ${localAuthToken}` } : {};
  const headers: Record<string, string> = {};
  if (context.traceId) headers['x-dreammate-trace-id'] = context.traceId;
  const claims = context.record?.claims;
  if (claims?.sessionId) headers['x-dreammate-caller-session'] = claims.sessionId;
  if (claims?.roleId) headers['x-dreammate-caller-role'] = claims.roleId;
  const bearer = context.token ?? localAuthToken;
  if (sameGateway && bearer) {
    headers.authorization = `Bearer ${bearer}`;
  }
  return headers;
}

function catalogueSummary(raw: unknown, node: string): (SkillSummary & { node: string }) | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Record<string, unknown>;
  if (typeof source.id !== 'string' || !source.id || typeof source.source_id !== 'string'
    || typeof source.name !== 'string' || typeof source.description !== 'string' || typeof source.revision !== 'string') {
    return null;
  }
  const summary: SkillSummary & { node: string } = {
    id: source.id, source_id: source.source_id, name: source.name,
    description: source.description, revision: source.revision, node,
  };
  if (typeof source.compatibility === 'string') summary.compatibility = source.compatibility;
  if (source.scope === 'user' || source.scope === 'system' || source.scope === 'project') summary.scope = source.scope;
  if (source.visibilityScope === 'project' || source.visibilityScope === 'shared' || source.visibilityScope === 'global') {
    summary.visibilityScope = source.visibilityScope;
  }
  if (typeof source.project_root === 'string') summary.project_root = source.project_root;
  if (Array.isArray(source.tags)) summary.tags = source.tags.filter((tag): tag is string => typeof tag === 'string');
  return summary;
}

/**
 * Phase B-1：带鉴权头的技能目录扫描。原 scanSkillCatalog 不接受 headers，
 * 这里在 authContext 存在时按同样的分页/校验语义附上回环 Bearer 与 trace 头。
 */
async function scanSkillCatalogAuthorized(
  agentUrl: string, url: string, node: string, options: McpOptions,
): Promise<{ scan: SkillCatalogScan; skills: (SkillSummary & { node: string })[] }> {
  const scan: SkillCatalogScan = { node, url, status: 'ok', checked_at: new Date().toISOString() };
  const skills: (SkillSummary & { node: string })[] = [];
  let offset = 0;
  try {
    for (let page = 0; page < 5; page += 1) {
      const res = await fetch(`${url}/skills?limit=200&offset=${offset}`, {
        signal: AbortSignal.timeout(10000), redirect: 'error',
        headers: authOutboundHeaders(agentUrl, url, options),
      });
      scan.http_status = res.status;
      if (!res.ok) {
        await res.body?.cancel();
        scan.status = res.status === 404 && skills.length === 0 ? 'unsupported' : 'http_error';
        return { scan, skills };
      }
      const data = await res.json() as { skills?: unknown; has_more?: unknown; next_offset?: unknown; diagnostics?: unknown };
      if (!Array.isArray(data.skills)) throw new SyntaxError('Invalid skill catalog');
      for (const raw of data.skills) {
        const summary = catalogueSummary(raw, node);
        if (summary) skills.push(summary);
      }
      if (Array.isArray(data.diagnostics) && data.diagnostics.length) scan.diagnostics_count = data.diagnostics.length;
      if (!data.has_more) return { scan, skills };
      if (typeof data.next_offset !== 'number' || !Number.isSafeInteger(data.next_offset) || data.next_offset <= offset) {
        throw new SyntaxError('Invalid skill catalog cursor');
      }
      offset = data.next_offset;
    }
    scan.catalog_truncated = true;
  } catch (error) {
    scan.status = error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name) ? 'timeout'
      : error instanceof SyntaxError ? 'invalid_response' : 'unreachable';
    scan.error = error instanceof Error ? error.message : String(error);
  }
  return { scan, skills };
}

function serviceNodeForScope(service: ScopeService, agentUrl: string): string {
  return isLocalGatewayUrl(agentUrl, service.gateway_url) ? 'localhost' : (service.node ?? 'localhost');
}

/** 按 Scope 裁剪单个发现结果：服务白/黑名单 + allowedNodes + 方法级可见性（readOnly fail-closed）。 */
function pruneServiceForScope<T extends ScopeService>(service: T, scope: TokenScope, agentUrl: string): T | undefined {
  const node = serviceNodeForScope(service, agentUrl);
  if (!evaluateServiceAccess({ scope, serviceId: service.id, node, action: 'list' }).allow) return undefined;
  const methodAllowed = (name: string, descriptor: unknown): boolean => evaluateMethodInvoke({
    scope, serviceId: service.id, method: name, node, methodReadOnly: isMethodDescriptorReadOnly(descriptor),
  }).allow;
  const methods: Record<string, MethodDescriptor> = {};
  for (const [name, descriptor] of Object.entries(service.methods ?? {})) {
    if (methodAllowed(name, descriptor)) methods[name] = descriptor;
  }
  const capabilities = (service.capabilities ?? []).filter(name => methodAllowed(name, service.methods?.[name]));
  let pruned: T = { ...service, methods, ...(service.capabilities !== undefined ? { capabilities } : {}) };
  // M8：受限 Token 过滤服务列表时，一并裁剪 service.skills / metadata.skills 中不在 skillScope 内的条目。
  if (service.skills !== undefined) {
    pruned = { ...pruned, skills: filterServiceSkillEntriesForScope(service.skills, scope) as T['skills'] };
  }
  const metadata = service.metadata as Record<string, unknown> | undefined;
  if (metadata && typeof metadata === 'object') {
    const nextMetadata: Record<string, unknown> = { ...metadata };
    if (metadata.skills !== undefined) {
      nextMetadata.skills = filterServiceSkillEntriesForScope(metadata.skills, scope);
    }
    // M8：metadata.remote_skill 与 service.skills / metadata.skills 同权判定，
    // 受限 Token 不允许时直接删除，绝不泄露远端技能正文。
    if (metadata.remote_skill !== undefined && metadata.remote_skill !== null) {
      const remote = metadata.remote_skill as Record<string, unknown>;
      const name = typeof remote.name === 'string' && remote.name ? remote.name : 'default';
      if (!evaluateServiceSkillAccess(scope, name, remote, 'search').allow) delete nextMetadata.remote_skill;
    }
    pruned = { ...pruned, metadata: nextMetadata as T['metadata'] };
  }
  return pruned;
}

function filterServicesForScope<T extends ScopeService>(services: readonly T[], scope: TokenScope, agentUrl: string): T[] {
  const out: T[] = [];
  for (const service of services) {
    const pruned = pruneServiceForScope(service, scope, agentUrl);
    if (pruned) out.push(pruned);
  }
  return out;
}

/** 发现结果里的本地节点别名（用于 allowedNodes 默认 ["localhost"] 的本地判定）。 */
function localScanNodeNames(scans: readonly { node?: string; url?: string }[] | undefined, agentUrl: string): Set<string> {
  const names = new Set<string>();
  for (const scan of scans ?? []) {
    if (typeof scan.node === 'string' && isLocalGatewayUrl(agentUrl, scan.url)) names.add(scan.node);
  }
  return names;
}

function skillNodeAllowed(scope: TokenScope, node: string | undefined, localNames: ReadonlySet<string>): boolean {
  if (evaluateNodeAccess(scope, node).allow) return true;
  if (node && localNames.has(node) && evaluateNodeAccess(scope, 'localhost').allow) return true;
  return false;
}

function nodeRecordAllowed(scope: TokenScope, record: {
  name?: string | null; node_id?: string | null; dnsName?: string | null; ipv4?: string | null; is_self?: boolean;
}): boolean {
  const candidates = [record.name, record.node_id, record.dnsName, record.ipv4]
    .filter((value): value is string => typeof value === 'string' && value.length > 0);
  if (candidates.some(candidate => evaluateNodeAccess(scope, candidate).allow)) return true;
  if (record.is_self === true && evaluateNodeAccess(scope, 'localhost').allow) return true;
  return false;
}

function structurallyVisibleMcpTools(options: McpOptions = {}): typeof MCP_TOOLS {
  const hidden = options.exposeAccessControl === false ? new Set<string>(LOCAL_ONLY_MCP_TOOLS) : new Set<string>();
  const allow = options.allowedTools ? new Set(options.allowedTools) : undefined;
  return MCP_TOOLS.filter(tool => !hidden.has(tool.name) && (!allow || allow.has(tool.name)));
}

export function visibleMcpTools(options: McpOptions = {}): typeof MCP_TOOLS {
  const resolved = resolveRuntimeAuth(options);
  return visibleToolsFor(resolved);
}

/** 已完成鉴权解析的可见工具清单（避免同一请求里重复校验 Token）。 */
function visibleToolsFor(resolved: McpOptions): typeof MCP_TOOLS {
  // authToken 存在但本地验不出来：fail-closed，不暴露任何工具。
  if (resolved.authTokenError || resolved.unverifiedAuthToken) return [];
  const base = structurallyVisibleMcpTools(resolved);
  const scope = scopeOf(resolved);
  const context = resolved.authContext;
  if (!context || !scope) return base;
  return base.filter(tool => evaluateMcpTool({ scope, tool: tool.name, transport: context.transport }).allow);
}

export function createMcpServer(options: McpOptions = {}): Server {
  const server = new Server(
    {
      name: 'dreammate-mcp',
      version: '0.10.0',
    },
    {
      capabilities: {
        tools: {},
      },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    // M5：每次 tools/list 都实时重验 authToken（吊销 / 过期立即清空工具列表）。
    const runtime = resolveRuntimeAuth(options);
    if (runtime.authTokenError || runtime.unverifiedAuthToken) return { tools: [] };
    return { tools: visibleToolsFor(runtime) };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) =>
    // M5：每次 tools/call 都实时重验 authToken（吊销 / 过期 / 非法一律 fail-closed）。
    callDreammateTool(request.params.name, request.params.arguments ?? {}, options),
  );

  return server;
}

/**
 * 宿主把无类型 params 里的数字收成字符串。方法 Schema 仍在服务契约里，转发前按契约还原。
 * 读不到 Schema 或超时则原样转发，不把一次类型修复变成调用失败。
 */
async function methodParameterSchema(
  agentUrl: string,
  node: string | undefined,
  serviceId: string,
  method: string,
  options: McpOptions,
): Promise<unknown> {
  if (node === '@client') {
    const details = await options.privateMcpSources?.describe(serviceId, method);
    return details?.details.parameters;
  }
  const targetUrl = await resolveNodeBaseUrl(agentUrl, node, options.nodeDirectory, options);
  const response = await fetch(`${targetUrl}/services/${encodeURIComponent(serviceId)}`, {
    signal: AbortSignal.timeout(5000),
    headers: authOutboundHeaders(agentUrl, targetUrl, options),
  });
  if (!response.ok) return undefined;
  const service = await response.json() as RegisteredService;
  const declared = service.methods?.[method] as (MethodDescriptor & { schema_loaded?: boolean }) | undefined;
  if (declared?.parameters && declared.schema_loaded !== false) return declared.parameters;
  if (!service.metadata?.mcp_source) return declared?.parameters;
  const details = await withRequestTimeout(async signal => {
    const methodResponse = await fetch(
      `${targetUrl}/services/${encodeURIComponent(serviceId)}/methods/${encodeURIComponent(method)}`,
      { signal, headers: authOutboundHeaders(agentUrl, targetUrl, options) },
    );
    return {
      ok: methodResponse.ok,
      data: await methodResponse.json() as { details?: { parameters?: unknown; schema_loaded?: boolean } },
    };
  }, 8000);
  if (!details.ok || details.data.details?.schema_loaded === false) return declared?.parameters;
  return details.data.details?.parameters ?? declared?.parameters;
}

async function typedInvokeParams(
  agentUrl: string,
  node: string | undefined,
  serviceId: string,
  method: string,
  params: Record<string, unknown>,
  options: McpOptions,
): Promise<Record<string, unknown>> {
  if (!needsTypeRestore(params)) return params;
  try {
    const restored = restoreTypedParams(params, await methodParameterSchema(agentUrl, node, serviceId, method, options));
    return restored && typeof restored === 'object' && !Array.isArray(restored) ? restored : params;
  } catch {
    return params;
  }
}

async function callAccessTool(args: Record<string, unknown>, options: McpOptions): Promise<CallToolResult> {
  const action = args.action;
  if (action !== 'status' && action !== 'enable' && action !== 'disable' && action !== 'rotate' && action !== 'show-token') {
    return jsonResult({ error: 'action 必须是 status、enable、disable、rotate 或 show-token' }, true);
  }
  const accessUrl = (options.accessUrl ?? 'http://127.0.0.1:36910').replace(/\/+$/, '');
  let parsed: URL;
  try { parsed = new URL(accessUrl); } catch { return jsonResult({ error: '访问控制地址无效' }, true); }
  const host = parsed.hostname.toLowerCase();
  if (!['http:', 'https:'].includes(parsed.protocol) || !(host === 'localhost' || host === '127.0.0.1' || host === '::1')) {
    return jsonResult({ error: '访问控制只能连本机回环' }, true);
  }
  // Phase B-1 M13：仅本地 stdio 入口（exposeAccessControl: true）自动附带本机 dmi_；
  // 优先 DREAMMATE_ISSUER_TOKEN → <authDir>/issuer.token；绝不用数据面 authToken 冒充控制面凭据。
  const headers: Record<string, string> = action === 'status' ? {} : { 'content-type': 'application/json' };
  if (options.exposeAccessControl === true) {
    const issuerToken = resolveIssuerToken({ authDir: options.authDir });
    if (issuerToken) headers.authorization = `Bearer ${issuerToken}`;
  }
  try {
    const response = await fetch(`${parsed.origin}/access`, {
      method: action === 'status' ? 'GET' : 'POST',
      headers,
      body: action === 'status' ? undefined : JSON.stringify({ action }),
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    const data = await response.json() as Record<string, unknown>;
    if (!response.ok) return jsonResult({ ...data, http_status: response.status }, true);
    return jsonResult(data);
  } catch (error) {
    return jsonResult({ error: `无法连接本机访问控制面: ${error instanceof Error ? error.message : String(error)}` }, true);
  }
}

function toolAuditBase(context: AuthContext | undefined) {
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
    transport: context?.transport ?? 'mcp-stdio',
  };
}

/**
 * Phase B-1：MCP tools/call 的统一入口 —— 先做工具级硬鉴权（evaluateMcpTool），
 * 每次调用都写一条结构化审计记录（含 jti/attemptId/traceId/decision 等字段）。
 */
export async function callDreammateTool(
  name: string,
  args: Record<string, unknown> = {},
  options: McpOptions = {},
): Promise<CallToolResult> {
  options = resolveRuntimeAuth(options);
  if (options.authTokenError || options.unverifiedAuthToken) {
    return jsonResult({
      error_code: options.authTokenError?.errorCode ?? 'TOKEN_INVALID',
      error: options.authTokenError?.reason ?? 'authToken 未完成本机验签，本地执行面禁止调用',
      decision: 'deny',
    }, true);
  }
  const started = Date.now();
  const context = options.authContext;
  const scope = scopeOf(options);
  const nodeName = typeof args.node === 'string' && args.node ? args.node : 'localhost';
  const serviceId = typeof args.service_id === 'string' ? args.service_id : null;
  const method = typeof args.method === 'string'
    ? args.method
    : (typeof args.capability === 'string' ? args.capability : null);
  const skillId = typeof args.skill_id === 'string'
    ? args.skill_id
    : (typeof args.skill === 'string' ? args.skill : null);
  const emitAudit = (decision: 'allow' | 'deny', denyReason: string | null) => {
    if (!options.authStore) return;
    options.authStore.appendAuditEvent({
      event: 'mcp_tool_call',
      ...toolAuditBase(context),
      transport: context?.transport ?? 'mcp-stdio',
      tool: name,
      node: nodeName,
      serviceId,
      method,
      skillId,
      decision,
      denyReason,
      latencyMs: Date.now() - started,
    });
  };
  if (scope && context) {
    const decision = evaluateMcpTool({ scope, tool: name, transport: context.transport });
    if (!decision.allow) {
      emitAudit('deny', decision.errorCode ?? 'SCOPE_DENIED');
      return scopeDeniedResult(decision.reason);
    }
  }
  const result = await callDreammateToolInternal(name, args, options);
  const deniedCode = result && typeof result === 'object'
    ? (result.structuredContent as { error_code?: unknown } | undefined)?.error_code
    : undefined;
  emitAudit(deniedCode === 'SCOPE_DENIED' || deniedCode === 'TOKEN_INVALID' ? 'deny' : 'allow',
    typeof deniedCode === 'string' ? deniedCode : null);
  return result;
}

/** One request, no listener, registration, identity file or background probe. */
async function callDreammateToolInternal(
  name: string,
  args: Record<string, unknown> = {},
  options: McpOptions = {},
): Promise<CallToolResult> {
  const agentUrl = (options.agentUrl ?? DEFAULT_AGENT_URL).replace(/\/+$/, '');

    try {
      if (!structurallyVisibleMcpTools(options).some(tool => tool.name === name)) {
        return jsonResult({ error: `工具不可用: ${name}`, code: 'TOOL_NOT_ALLOWED' }, true);
      }
      if (name === 'dreammate_access') {
        return callAccessTool(args, options);
      }
      if (name === 'dreammate_search_skills') {
        if (typeof args.query !== 'string' || !args.query.trim() || args.query.length > 2000) {
          return jsonResult({ error: 'query 必须是 1–2000 字符的非空任务描述' }, true);
        }
        if (args.source_id !== undefined && (typeof args.source_id !== 'string' || !/^skills-[A-Za-z0-9_-]{1,64}$/.test(args.source_id))) {
          return jsonResult({ error: 'source_id 必须是有效的 skills- 来源 ID' }, true);
        }
        if (args.node !== undefined && (typeof args.node !== 'string' || !args.node.trim())) return jsonResult({ error: 'node 必须是非空字符串' }, true);
        const searchArgs = { ...args, limit: args.limit ?? 15, max_chars: args.max_chars ?? 12000 };
        parsePageOptions(searchArgs);
        const scope = scopeOf(options);
        const requestedNode = args.node as string | undefined;
        // 先规范化目标节点并强制 evaluateNodeAccess（任何网络 I/O 之前），越权立即 SCOPE_DENIED。
        if (scope && requestedNode !== undefined && requestedNode !== 'all') {
          const nodeDecision = evaluateNodeAccess(scope, normalizedNodeName(requestedNode));
          if (!nodeDecision.allow) return scopeDeniedResult(nodeDecision.reason);
        }
        const found = await discoverSkills(agentUrl, (args.node as string | undefined) ?? 'all', options);
        // 四点一致：搜索只能看到通过 Skill 硬边界的命中结果（hintSkillIds 只做排序加权）。
        const localNames = localScanNodeNames(found.evidence.scans, agentUrl);
        const allowedSkills = scope
          ? found.skills.filter(skill => skillNodeAllowed(scope, skill.node, localNames)
            && evaluateSkillAccess({ scope, skill, action: 'search' }).allow)
          : found.skills;
        const embeddingProviders = discoverEmbeddingProviders(found.services, options.embeddingModel ?? process.env.DREAMMATE_EMBEDDING_MODEL);
        const result = await searchSkills(allowedSkills, searchArgs, { ...options, embeddingProviders, responseBase: {
          ...boundedEvidence(found.evidence, searchArgs),
          provider_discovery_partial: found.providerDiscoveryPartial,
          ...(found.allFailed ? { error: '未能读取任何节点的技能目录；请核对网关连通性和技能目录接口版本' } : {}),
        } });
        if (scope?.skillScope?.hintSkillIds?.length && Array.isArray(result.results)) {
          result.results = applySkillHints(result.results as { id?: string }[], scope.skillScope.hintSkillIds,
            skill => String(skill.id ?? ''));
        }
        return jsonResult(result, found.allFailed);
      }

      if (name === 'dreammate_read_skill') {
        const skillId = args.skill_id;
        const revision = args.revision;
        const resource = args.resource;
        if (typeof skillId !== 'string' || !skillId.trim() || skillId.length > 256 || skillId.includes('\0')
          || typeof revision !== 'string' || !/^[a-f0-9]{64}$/.test(revision)) {
          return jsonResult({ error: 'skill_id 和搜索返回的 64 位 revision 必填' }, true);
        }
        if (args.node !== undefined && (typeof args.node !== 'string' || !args.node.trim() || args.node === 'all')) {
          return jsonResult({ error: '读取技能必须指定单个节点，不能使用 node: all' }, true);
        }
        if (resource !== undefined && (typeof resource !== 'string' || !resource || resource.length > 1024
          || resource.startsWith('/') || resource.includes('\\') || resource.includes('\0') || resource.split('/').some(part => part === '..' || part === '.' || part === '')
          || /^[A-Za-z]:/.test(resource))) return jsonResult({ error: 'resource 必须是技能包内的相对文件路径' }, true);
        const node = args.node as string | undefined;
        const readScope = scopeOf(options);
        if (readScope) {
          // 先规范化目标节点并强制 evaluateNodeAccess（任何网络 I/O 之前）。
          const nodeDecision = evaluateNodeAccess(readScope, normalizedNodeName(node));
          if (!nodeDecision.allow) return scopeDeniedResult(nodeDecision.reason);
        }
        const target = await resolveNodeBaseUrl(agentUrl, node, options.nodeDirectory, options);
        if (readScope) {
          // 直接传 skill_id + revision 不能绕过 search_skills：先查目录元数据做 evaluateSkillAccess 硬边界校验。
          const catalog = await discoverSkills(agentUrl, node ?? 'localhost', options);
          const meta = catalog.skills.find(skill => skill.id === skillId);
          if (!meta) return scopeDeniedResult('无法确认该 Skill 的可见域，按 fail-closed 拒绝');
          const decision = evaluateSkillAccess({ scope: readScope, skill: meta, action: 'read' });
          if (!decision.allow) return scopeDeniedResult(decision.reason);
        }
        const url = new URL(`${target}/skills/${encodeURIComponent(skillId)}`);
        url.searchParams.set('revision', revision);
        if (typeof resource === 'string') url.searchParams.set('resource', resource);
        const response = await withRequestTimeout(async signal => {
          const res = await fetch(url, { signal, redirect: 'error', headers: authOutboundHeaders(agentUrl, target, options) });
          return { status: res.status, ok: res.ok, data: await res.json() as Record<string, unknown> };
        }, 5000);
        if (!response.ok) return jsonResult({ ...response.data, http_status: response.status,
          ...(response.status === 409 ? { code: 'SKILL_REVISION_CHANGED', next_action: '重新检索技能并使用新 revision 读取指南和资源' } : {}),
        }, true);
        if (!response.data || response.data.id !== skillId || response.data.revision !== revision
          || typeof response.data.content !== 'string' || !['utf8', 'base64'].includes(String(response.data.encoding))) {
          return jsonResult({ error: '技能接口返回了无效内容或不同版本', code: 'INVALID_SKILL_RESPONSE' }, true);
        }
        return jsonResult({ ...response.data, node: node || 'local', origin_gateway: target,
          execution: { performed: false, note: '内容来自来源节点；相对资源通过同一技能接口读取，脚本执行位置和依赖需按指南确定' },
        });
      }

      if (name === 'dreammate_list_nodes') {
        const onlineOnly = args.online_only !== false;
        const keyword = (args.keyword as string | undefined)?.toLowerCase().trim();
        const listScope = scopeOf(options);

        if (options.nodeDirectory) {
          const directory = options.nodeDirectory;
          let nodes = directory.nodes.filter(n => !keyword || [n.node_id, n.name, n.type]
            .some(v => v.toLowerCase().includes(keyword))).map(n => ({
              ...n, gateway_url: n.agent_url, online: null, network_online: null,
              network_checked_at: null, gateway_reachable: null, gateway_checked_at: null,
              service_health: 'unknown',
            }));
          if (listScope) nodes = nodes.filter(n => nodeRecordAllowed(listScope, n));
          return jsonResult({ source: 'imported', exported_at: directory.exported_at,
            imported_at: directory.imported_at ?? null, default_node: directory.default_node,
            live_status: false, online_filter_applied: false, total_matched: nodes.length, nodes });
        }

        let res: Response;
        try {
          res = await fetch(`${agentUrl}/nodes`, {
            signal: AbortSignal.timeout(3000),
            headers: authOutboundHeaders(agentUrl, agentUrl, options),
          });
        } catch {
          return {
            content: [
              {
                type: 'text',
                text: `无法连接到 DreamMate node-agent (${agentUrl})。请确认该网关可达且 dreammate-node 已启动。`,
              },
            ],
            isError: true,
          };
        }

        if (!res.ok) {
          return {
            content: [{ type: 'text', text: `node-agent 响应异常: HTTP ${res.status}` }],
            isError: true,
          };
        }

        const data = (await res.json()) as { node: string; nodes: NetworkNode[] };
        let nodes = data.nodes ?? [];
        if (listScope) nodes = nodes.filter(n => nodeRecordAllowed(listScope, n));

        if (onlineOnly) {
          nodes = nodes.filter((n) => n.online);
        }
        if (keyword) {
          nodes = nodes.filter((n) => {
            const matchName = n.name.toLowerCase().includes(keyword);
            const matchType = n.type.toLowerCase().includes(keyword);
            const matchId = n.node_id.toLowerCase().includes(keyword);
            return matchName || matchType || matchId;
          });
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  current_node: data.node,
                  total_matched: nodes.length,
                  nodes: await Promise.all(nodes.map(async n => {
                    const url = nodeBaseUrl(agentUrl, n);
                    let reachable = false;
                    let reason: string | undefined;
                    let device: NetworkNode['device'];
                    const diagnostics: string[] = [];
                    try {
                      const response = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) });
                      if (response.ok) {
                        const health = await response.json() as { service?: string; status?: string; node_id?: string; device_info?: string };
                        reachable = health.service === 'node-agent' && health.status === 'ok' && (!health.node_id || health.node_id === n.node_id);
                        if (!reachable) reason = 'unexpected_health_response';
                        if (reachable && health.device_info === DEVICE_INFO_PROTOCOL) {
                          try {
                            const result = await fetch(`${url}/device`, {
                              signal: AbortSignal.timeout(1500), redirect: 'error',
                              headers: authOutboundHeaders(agentUrl, url, options),
                            });
                            if (!result.ok) { await result.body?.cancel(); throw new Error(); }
                            device = parseDeviceInfo(await result.json(), n.node_id);
                          } catch { diagnostics.push('device_info_unavailable'); }
                        }
                      } else { reason = `HTTP ${response.status}`; await response.body?.cancel(); }
                    } catch (error) { reason = timedOut(error) ? 'timeout' : 'unreachable'; }
                    return { ...n, device,
                      ...(diagnostics.length ? { diagnostics } : {}), network_online: n.network_online !== undefined ? n.network_online : n.is_self ? null : n.online,
                      network_checked_at: n.network_checked_at ?? null,
                      online_semantics: 'legacy network presence; self may be local-only',
                      gateway_reachable: reachable, gateway_url: url,
                      gateway_checked_at: new Date().toISOString(), ...(reason ? { gateway_error: reason } : {}),
                      service_health: 'unknown' };
                  })),
                },
                null,
                2,
              ),
            },
          ],
        };
      }

      if (name === 'dreammate_search_tools') {
        // Reject empty queries before discovery, so they cannot become a full listing.
        if (typeof args.query !== 'string' || !args.query.trim()) {
          return jsonResult({ error: '缺少非空必填参数: query；请描述要完成的任务' }, true);
        }
        if (args.query.length > 2000) {
          return jsonResult({ error: 'query 最多允许 2000 个字符，请缩短任务描述' }, true);
        }
        const searchArgs = { ...args, limit: args.limit ?? 15, max_chars: args.max_chars ?? 12000 };
        parsePageOptions(searchArgs);
        const node = (args.node as string | undefined) ?? 'all';
        const searchScope = scopeOf(options);
        const found = await discoverServices(agentUrl, node, options);
        if (found.scopeDenied) return scopeDeniedResult(found.scopeDenied);
        const scopedServices = searchScope ? filterServicesForScope(found.services, searchScope, agentUrl) : found.services;
        const embeddingProviders = discoverEmbeddingProviders(scopedServices, options.embeddingModel ?? process.env.DREAMMATE_EMBEDDING_MODEL);
        const result = await searchTools(scopedServices, searchArgs, { ...options, embeddingProviders, responseBase: {
          ...boundedEvidence(found.evidence, searchArgs),
          ...(found.allFailed ? { error: '无法连接到任何可查询节点，不能据此判断工具不存在' } : {}),
        } });
        return jsonResult(result, found.allFailed);
      }

      if (name === 'dreammate_list_services' || name === 'dreammate_list_capabilities') {
        parsePageOptions(args, { limit: 10 });
        const node = args.node as string | undefined;
        const listScope = scopeOf(options);
        const keyword = typeof args.keyword === 'string' ? args.keyword.toLowerCase().trim() : '';
        const kind = args.kind as string | undefined;
        const found = await discoverServices(agentUrl, node, options);
        if (found.scopeDenied) return scopeDeniedResult(found.scopeDenied);
        const scopedServices = listScope ? filterServicesForScope(found.services, listScope, agentUrl) : found.services;
        const matches = (value: unknown) => typeof value === 'string' && value.toLowerCase().includes(keyword);
        const services = scopedServices.filter(s => (args.include_disabled === true || s.metadata?.enabled !== false)
          && (!kind || s.kind === kind));
        const summary = services.flatMap(s => {
          const skillsMap = extractSkillsMap(s);
          const allMethods = methodNames(s);
          const matchedMethods = keyword ? allMethods.filter(m => matches(m) || matches(s.methods?.[m]?.description)) : allMethods;
          const matchedSkills = keyword ? Object.entries(skillsMap).filter(([name, definition]) => matches(name)
            || matches((definition as { description?: string } | null)?.description)).map(([name]) => name) : Object.keys(skillsMap);
          const serviceMatch = !keyword || [s.id, s.name, s.kind, s.metadata?.description].some(matches);
          if (!serviceMatch && matchedMethods.length === 0 && matchedSkills.length === 0) return [];
          const visibleMethods = (keyword && matchedMethods.length ? matchedMethods : allMethods).slice(0, 6);
          const visibleSkills = (keyword && matchedSkills.length ? matchedSkills : Object.keys(skillsMap)).slice(0, 6);
          const availability = s.metadata?.method_availability as Record<string, { state?: string; checked_at?: string }> | undefined;
          return [{
            node: s.node, service_id: s.id, name: shortText(s.name ?? s.id, 160),
            kind: s.kind ?? 'generic', execution: s.execution ?? (s.command ? 'hybrid' : 'http'),
            command: s.command ? shortText(s.command, 160) : undefined,
            lifecycle: s.lifecycle ? {
              can_shutdown: s.lifecycle.can_shutdown, can_spawn: s.lifecycle.can_spawn,
            } : undefined,
            methods: visibleMethods,
            method_count: allMethods.length,
            methods_omitted: (keyword && matchedMethods.length ? matchedMethods : allMethods).length - visibleMethods.length,
            method_descriptions: Object.fromEntries(visibleMethods.map(m => [m, shortText(s.methods?.[m]?.description)])),
            skills: visibleSkills, skills_omitted: Object.keys(skillsMap).length - visibleSkills.length,
            capabilities: (s.capabilities ?? []).filter(m => visibleMethods.includes(m)).slice(0, 6),
            liveness: s.liveness, service_health: serviceHealth(s),
            ...(availability ? { method_availability: Object.fromEntries(visibleMethods.filter(m => availability[m]).map(m => [m, {
              state: shortText(availability[m]?.state ?? 'unknown', 40), checked_at: availability[m]?.checked_at ?? null,
            }])) } : {}),
            enabled: s.metadata?.enabled !== false, reachability: s.reachability ?? 'network',
          }];
        });
        return jsonResult(pageResponse(summary, { ...args, limit: args.limit ?? 10 }, {
          ...boundedEvidence(found.evidence, args),
          next_step: '按任务使用 dreammate_search_tools；选定方法后指定 method 调用 dreammate_inspect',
          ...(found.allFailed ? { error: '无法连接到任何可查询节点，不能据此判断服务不存在' } : {}),
        }, 'services'), found.allFailed);
      }

      if (name === 'dreammate_inspect') {
        const node = args.node as string | undefined;
        const serviceId = args.service_id as string;
        const method = (args.method as string | undefined) ?? (args.capability as string | undefined);
        const skill = args.skill as string | undefined;

        if (!serviceId) {
          return {
            content: [{ type: 'text', text: '缺少必填参数: service_id' }],
            isError: true,
          };
        }

        if (!method && !skill) parsePageOptions(args, { limit: 10 });

        const inspectScope = scopeOf(options);
        const inspectNode = node === undefined || node === 'localhost' || node === '127.0.0.1'
          ? 'localhost' : (node === '@client' ? undefined : node);
        if (inspectScope) {
          const serviceDecision = evaluateServiceAccess({ scope: inspectScope, serviceId, node: inspectNode, action: 'list' });
          if (!serviceDecision.allow) return scopeDeniedResult(serviceDecision.reason);
        }

        const privateSource = node === '@client' ? options.privateMcpSources : undefined;
        let service: RegisteredService;
        let targetUrl = '';
        if (node === '@client') {
          const found = privateSource?.get(serviceId);
          if (!found) return jsonResult({ node, service_id: serviceId, error: '当前私有 MCP 配置中没有此服务' }, true);
          service = found;
        } else {
          targetUrl = await resolveNodeBaseUrl(agentUrl, node, options.nodeDirectory, options);
          let res: Response;
          try {
            res = await fetch(`${targetUrl}/services/${encodeURIComponent(serviceId)}`, {
              signal: AbortSignal.timeout(5000),
              headers: authOutboundHeaders(agentUrl, targetUrl, options),
            });
          } catch {
            return {
              content: [{ type: 'text', text: `无法连接到目标节点 (${targetUrl})。` }],
              isError: true,
            };
          }

          if (res.status === 404) {
            return {
              content: [{ type: 'text', text: `在节点 (${targetUrl}) 上未找到服务: ${serviceId}` }],
              isError: true,
            };
          }
          if (!res.ok) {
            return {
              content: [{ type: 'text', text: `节点响应异常: HTTP ${res.status}` }],
              isError: true,
            };
          }

          service = (await res.json()) as RegisteredService;
        }
        // Fix-R4：privateSource.get / 远端 GET /services/:id 都不保证带 node / gateway_url。
        // 缺失时按本次请求的实际节点补齐，否则 serviceNodeForScope 会误回退为 'localhost'，
        // 令仅放行 @client 或某远端节点（不含 localhost）的 Scope 被误拒。
        const scopeService: ScopeService = {
          ...service,
          node: (service as ScopeService).node ?? (node === '@client' ? '@client' : node),
          gateway_url: (service as ScopeService).gateway_url ?? (targetUrl || undefined),
        };
        const scopedService = inspectScope ? pruneServiceForScope(scopeService, inspectScope, agentUrl) : undefined;
        if (inspectScope && !scopedService) {
          return scopeDeniedResult(`服务 ${serviceId} 不在 allowedServices 白名单`);
        }
        if (scopedService) service = scopedService;
        const skillsMap = extractSkillsMap(service);
        if (inspectScope) {
          if (method) {
            const methodDecision = evaluateMethodInvoke({
              scope: inspectScope, serviceId, method, node: inspectNode,
              methodReadOnly: isMethodDescriptorReadOnly(service.methods?.[method]),
            });
            if (!methodDecision.allow) return scopeDeniedResult(methodDecision.reason);
          }
        }

        if (skill) {
          const skillDef = skillsMap[skill];
          if (inspectScope) {
            const skillDecision = evaluateSkillAccess({
              scope: inspectScope, action: 'read',
              skill: { ...(skillDef && typeof skillDef === 'object' ? skillDef as Record<string, unknown> : {}), skillId: skill, id: skill } as never,
            });
            if (!skillDecision.allow) return scopeDeniedResult(skillDecision.reason);
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    node: node || 'local',
                    service_id: service.id,
                    name: service.name,
                    skill,
                    defined: Boolean(skillDef),
                    details: skillDef ?? {
                      message: `在服务 ${service.id} 中未找到名为 "${skill}" 的技能。可用技能: ${Object.keys(skillsMap).join(', ') || '无'}`,
                    },
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (method) {
          let methodDef = service.methods?.[method];
          let resolvedMethod = method;
          if (privateSource) {
            const details = await privateSource.describe(serviceId, method);
            methodDef = details.details;
            resolvedMethod = details.method;
          } else if (service.metadata?.mcp_source) {
            const details = await withRequestTimeout(async signal => {
              const response = await fetch(`${targetUrl}/services/${encodeURIComponent(serviceId)}/methods/${encodeURIComponent(method)}`, {
                signal,
                headers: authOutboundHeaders(agentUrl, targetUrl, options),
              });
              return { ok: response.ok, status: response.status, data: await response.json() };
            }, 35000);
            if (details.ok) {
              const data = details.data as { method?: string; details?: MethodDescriptor & { schema_loaded?: boolean } };
              if (typeof data?.method !== 'string' || !data.details?.parameters || data.details.schema_loaded === false
                || typeof data.details.parameters !== 'object' || Array.isArray(data.details.parameters)) {
                return jsonResult({ error: 'MCP method schema is unavailable; received a summary instead of full parameters',
                  service_id: serviceId, method, schema_loaded: false, http_status: 502 }, true);
              }
              methodDef = data.details;
              resolvedMethod = data.method;
            } else if (details.status !== 404 || !methodDef || (methodDef as { schema_loaded?: boolean }).schema_loaded === false) {
              return jsonResult({ error: details.data, service_id: serviceId, method, schema_loaded: false, http_status: details.status }, true);
            }
          }
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    node: node || 'local',
                    service_id: service.id,
                    name: service.name,
                    method: resolvedMethod,
                    ...(resolvedMethod !== method ? { requested_method: method } : {}),
                    defined: Boolean(methodDef),
                    declared: Boolean(methodDef),
                    schema_loaded: Boolean(methodDef?.parameters),
                    availability: (service.metadata?.method_availability as Record<string, unknown> | undefined)?.[method]
                      ?? { state: 'unknown', checked_at: null, observations: [] },
                    details: methodDef ?? {
                      description: `方法 ${method} 尚未在 methods 契约中声明入参 Schema，可直接使用 params 对象传参`,
                    },
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        const listedMethods = inspectScope
          ? methodNames(service).filter(methodName => evaluateMethodInvoke({
            scope: inspectScope, serviceId, method: methodName, node: inspectNode,
            methodReadOnly: isMethodDescriptorReadOnly(service.methods?.[methodName]),
          }).allow)
          : methodNames(service);
        const directory = listedMethods.map(methodName => ({
          method: methodName,
          description: shortText(service.methods?.[methodName]?.description),
          declared: Boolean(service.methods?.[methodName]),
          ...(() => {
            const availability = (service.metadata?.method_availability as Record<string, { state?: string; checked_at?: string }> | undefined)?.[methodName];
            return availability ? { availability: { state: shortText(availability.state ?? 'unknown', 40), checked_at: availability.checked_at ?? null } } : {};
          })(),
        }));
        const paged = pageResponse(directory, { ...args, limit: args.limit ?? 10 }, {
          node: node || 'local', service_id: service.id, name: shortText(service.name),
          kind: service.kind, execution: service.execution ?? (service.command ? 'hybrid' : 'http'),
          skills: Object.keys(skillsMap).slice(0, 6), skills_omitted: Math.max(0, Object.keys(skillsMap).length - 6),
          reachability: service.reachability, liveness: service.liveness, service_health: serviceHealth(service),
          enabled: service.metadata?.enabled !== false,
          schema_loaded: false,
          next_step: '指定 method 调用 dreammate_inspect，仅加载选中方法的完整 Schema',
        }, 'methods');
        const entries = paged.methods as typeof directory;
        return jsonResult({ ...paged, methods: Object.fromEntries(entries.map(({ method: methodName, ...details }) => [methodName, details])) });
      }

      if (name === 'dreammate_invoke') {
        const node = args.node as string | undefined;
        const serviceId = args.service_id as string;
        const method = (args.method as string | undefined) ?? (args.capability as string | undefined);
        const supplied = args.params;
        let params = (supplied === undefined ? {} : supplied) as Record<string, unknown>;

        if (!serviceId || !method) {
          return {
            content: [{ type: 'text', text: '缺少必填参数: service_id 和 method (或 capability)' }],
            isError: true,
          };
        }
        const invokeScope = scopeOf(options);
        if (invokeScope) {
          const invokeNode = node === '@client' ? undefined
            : (node === undefined || node === 'localhost' || node === '127.0.0.1' ? 'localhost' : node);
          let descriptor: RegisteredService | undefined;
          if (node === '@client') descriptor = options.privateMcpSources?.get(serviceId);
          else {
            try {
              const infoUrl = await resolveNodeBaseUrl(agentUrl, node, options.nodeDirectory, options);
              const infoRes = await fetch(`${infoUrl}/services/${encodeURIComponent(serviceId)}`, {
                signal: AbortSignal.timeout(5000), headers: authOutboundHeaders(agentUrl, infoUrl, options),
              });
              if (infoRes.ok) descriptor = await infoRes.json() as RegisteredService;
              else await infoRes.body?.cancel();
            } catch { /* 描述读取失败时按 fail-closed 的 evaluateMethodInvoke 判定继续 */ }
          }
          const serviceDecision = evaluateServiceAccess({ scope: invokeScope, serviceId, node: invokeNode, action: 'invoke' });
          if (!serviceDecision.allow) return scopeDeniedResult(serviceDecision.reason);
          const methodDecision = evaluateMethodInvoke({
            scope: invokeScope, serviceId, method, node: invokeNode,
            methodReadOnly: isMethodDescriptorReadOnly(descriptor?.methods?.[method]),
          });
          if (!methodDecision.allow) return scopeDeniedResult(methodDecision.reason);
        }
        if (supplied && typeof supplied === 'object' && !Array.isArray(supplied)) {
          params = await typedInvokeParams(agentUrl, node, serviceId, method, params, options);
        }

        if (node === '@client') {
          const source = options.privateMcpSources;
          if (!source?.get(serviceId)) return jsonResult({ node, service_id: serviceId,
            error: '当前私有 MCP 配置中没有此服务', retryable: false }, true);
          const result = await source.invoke(serviceId, { method, params });
          const mcp = CallToolResultSchema.safeParse(result.data);
          const context = { node, service_id: serviceId, method, upstream_status: result.status, client_private: true };
          if (mcp.success && result.data && typeof result.data === 'object'
            && Array.isArray((result.data as { content?: unknown }).content)) return { ...mcp.data, ...(result.status >= 400 ? { isError: true } : {}),
            _meta: { ...mcp.data._meta, dreammate: context } };
          return jsonResult({ ...context, error: result.data, retryable: false }, true);
        }

        const targetUrl = await resolveNodeBaseUrl(agentUrl, node, options.nodeDirectory, options);
        let res: Response;
        try {
          res = await fetch(`${targetUrl}/services/${encodeURIComponent(serviceId)}/invoke`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', ...authOutboundHeaders(agentUrl, targetUrl, options) },
            body: JSON.stringify({ method, capability: method, params }),
            signal: AbortSignal.timeout(130000),
          });
        } catch (err: unknown) {
          return {
            content: [
              {
                type: 'text',
                text: `无法通过 DreamMate 路由执行调用 (${targetUrl}): ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          };
        }

        const rawText = await res.text();
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          parsed = rawText;
        }

        // A valid MCP result has content blocks, not just a business field named content.
        const mcp = CallToolResultSchema.safeParse(parsed);
        const context = { node: node || 'local', service_id: serviceId, method, http_status: res.status };
        if (mcp.success && parsed && typeof parsed === 'object' && Array.isArray((parsed as { content?: unknown }).content)) {
          return { ...mcp.data, ...(!res.ok ? { isError: true } : {}),
            _meta: { ...mcp.data._meta, dreammate: context } };
        }
        if (!res.ok) {
          const upstreamCode = parsed && typeof parsed === 'object'
            ? (parsed as { error_code?: unknown }).error_code : undefined;
          if (upstreamCode === 'SCOPE_DENIED') return scopeDeniedResult((parsed as { error?: string }).error);
          return jsonResult({ ...context, error: parsed, retryable: false }, true);
        }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return jsonResult(parsed as Record<string, unknown>);
        }
        return { content: [{ type: 'text', text: typeof parsed === 'string' ? parsed : JSON.stringify(parsed) }] };
      }

      if (name === 'dreammate_download_skill') {
        const node = args.node as string | undefined;
        const serviceId = args.service_id as string;
        const skill = args.skill as string;
        const targetDir = (args.target_dir as string | undefined) || '~/.gemini/config/skills';
        const install = args.install !== false;

        if (!serviceId || !skill) {
          return {
            content: [{ type: 'text', text: '缺少必填参数: service_id 和 skill' }],
            isError: true,
          };
        }

        const downloadScope = scopeOf(options);
        const downloadNode = normalizedNodeName(node);
        if (downloadScope) {
          const nodeDecision = evaluateNodeAccess(downloadScope, downloadNode);
          if (!nodeDecision.allow) return scopeDeniedResult(nodeDecision.reason);
          const serviceDecision = evaluateServiceAccess({ scope: downloadScope, serviceId, node: downloadNode, action: 'download' });
          if (!serviceDecision.allow) return scopeDeniedResult(serviceDecision.reason);
        }
        const targetUrl = await resolveNodeBaseUrl(agentUrl, node, options.nodeDirectory, options);
        if (downloadScope) {
          let serviceInfo: RegisteredService | undefined;
          try {
            const infoRes = await fetch(`${targetUrl}/services/${encodeURIComponent(serviceId)}`, {
              signal: AbortSignal.timeout(5000), headers: authOutboundHeaders(agentUrl, targetUrl, options),
            });
            if (infoRes.ok) serviceInfo = await infoRes.json() as RegisteredService;
            else await infoRes.body?.cancel();
          } catch { /* 元数据不可得时下面按 fail-closed 校验 */ }
          const skillDef = serviceInfo ? extractSkillsMap(serviceInfo)[skill] : undefined;
          const skillDecision = evaluateSkillAccess({
            scope: downloadScope,
            skill: {
              ...(skillDef && typeof skillDef === 'object' ? skillDef as Record<string, unknown> : {}),
              skillId: skill, id: skill,
            },
            action: 'download',
          });
          if (!skillDecision.allow) return scopeDeniedResult(skillDecision.reason);
        }
        let res: Response;
        try {
          res = await fetch(
            `${targetUrl}/services/${encodeURIComponent(serviceId)}/skills/${encodeURIComponent(skill)}/archive`,
            { signal: AbortSignal.timeout(30000), headers: authOutboundHeaders(agentUrl, targetUrl, options) },
          );
        } catch (err: unknown) {
          return {
            content: [
              {
                type: 'text',
                text: `无法从目标节点 (${targetUrl}) 下载技能归档: ${err instanceof Error ? err.message : String(err)}`,
              },
            ],
            isError: true,
          };
        }

        if (res.status === 404) {
          return {
            content: [
              {
                type: 'text',
                text: `在节点 (${targetUrl}) 的服务 "${serviceId}" 中未找到技能 "${skill}" 的归档包。`,
              },
            ],
            isError: true,
          };
        }
        if (!res.ok) {
          return {
            content: [{ type: 'text', text: `下载技能失败: HTTP ${res.status}` }],
            isError: true,
          };
        }

        const arrayBuffer = await res.arrayBuffer();
        const buffer = Buffer.from(arrayBuffer);

        if (install) {
          try {
            const installedPath = await installSkillPackage(buffer, targetDir, skill);
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      status: 'installed',
                      service_id: serviceId,
                      skill,
                      target_dir: targetDir,
                      installed_path: installedPath,
                      node: node || 'local',
                      message: `技能 "${skill}" 已成功从节点分发并安装到本地: ${installedPath}。当前 Agent 即可直接激活使用此技能。`,
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          } catch (err: unknown) {
            return {
              content: [
                {
                  type: 'text',
                  text: `解压并安装技能包失败: ${err instanceof Error ? err.message : String(err)}`,
                },
              ],
              isError: true,
            };
          }
        } else {
          // 预览模式
          try {
            const files = await listSkillArchive(buffer);
            return {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify(
                    {
                      status: 'preview',
                      service_id: serviceId,
                      skill,
                      node: node || 'local',
                      archive_bytes: buffer.byteLength,
                      files,
                    },
                    null,
                    2,
                  ),
                },
              ],
            };
          } catch (err: unknown) {
            return {
              content: [
                {
                  type: 'text',
                  text: `解析技能归档包清单失败: ${err instanceof Error ? err.message : String(err)}`,
                },
              ],
              isError: true,
            };
          }
        }
      }

      if (name === 'dreammate_manage_service') {
        const node = args.node as string | undefined;
        const serviceId = args.service_id as string;
        const action = args.action as 'start' | 'stop' | 'status';

        if (!serviceId || !action) {
          return {
            content: [{ type: 'text', text: '缺少必填参数: service_id 和 action' }],
            isError: true,
          };
        }

        const targetUrl = await resolveNodeBaseUrl(agentUrl, node, options.nodeDirectory, options);
        const manageScope = scopeOf(options);
        if (manageScope) {
          const manageNode = node === undefined || node === 'localhost' || node === '127.0.0.1' ? 'localhost' : node;
          const decision = evaluateServiceAccess({
            scope: manageScope, serviceId, node: manageNode,
            action: action === 'status' ? 'list' : action,
          });
          if (!decision.allow) return scopeDeniedResult(decision.reason);
        }

        if (action === 'status') {
          let res: Response;
          try {
            res = await fetch(`${targetUrl}/services/${encodeURIComponent(serviceId)}`, {
              signal: AbortSignal.timeout(5000), headers: authOutboundHeaders(agentUrl, targetUrl, options),
            });
          } catch {
            return {
              content: [{ type: 'text', text: `无法连接到节点 (${targetUrl})。` }],
              isError: true,
            };
          }
          if (!res.ok) {
            return {
              content: [{ type: 'text', text: `获取服务状态失败: HTTP ${res.status}` }],
              isError: true,
            };
          }
          const service = (await res.json()) as RegisteredService;
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    node: node || 'local',
                    service_id: service.id,
                    name: service.name,
                    liveness: service.liveness,
                    service_health: serviceHealth(service),
                    method_availability: service.metadata?.method_availability,
                    execution: service.execution ?? (service.command ? 'hybrid' : 'http'),
                    command: service.command,
                    lifecycle: service.lifecycle,
                    port: service.port,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        if (action === 'start') {
          let res: Response;
          try {
            res = await fetch(`${targetUrl}/services/${encodeURIComponent(serviceId)}/start`, {
              method: 'POST',
              signal: AbortSignal.timeout(15000),
              headers: authOutboundHeaders(agentUrl, targetUrl, options),
            });
          } catch (err: unknown) {
            return {
              content: [
                { type: 'text', text: `启动服务失败: ${err instanceof Error ? err.message : String(err)}` },
              ],
              isError: true,
            };
          }
          const data = (await res.json()) as Record<string, unknown>;
          if (!res.ok) {
            return {
              content: [
                { type: 'text', text: `启动服务失败 (HTTP ${res.status}): ${JSON.stringify(data, null, 2)}` },
              ],
              isError: true,
            };
          }
          return {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          };
        }

        if (action === 'stop') {
          let res: Response;
          try {
            res = await fetch(`${targetUrl}/services/${encodeURIComponent(serviceId)}/stop`, {
              method: 'POST',
              signal: AbortSignal.timeout(15000),
              headers: authOutboundHeaders(agentUrl, targetUrl, options),
            });
          } catch (err: unknown) {
            return {
              content: [
                { type: 'text', text: `停止服务失败: ${err instanceof Error ? err.message : String(err)}` },
              ],
              isError: true,
            };
          }
          const data = (await res.json()) as Record<string, unknown>;
          if (!res.ok) {
            return {
              content: [
                { type: 'text', text: `停止服务失败 (HTTP ${res.status}): ${JSON.stringify(data, null, 2)}` },
              ],
              isError: true,
            };
          }
          return {
            content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
          };
        }
      }

      return {
        content: [{ type: 'text', text: `未知工具调用: ${name}` }],
        isError: true,
      };
    } catch (err: unknown) {
      return {
        content: [
          {
            type: 'text',
            text: `执行异常: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
}

export async function runMcpServer(options: McpOptions = {}): Promise<void> {
  let ownedSources: PrivateMcpSources | undefined;
  let server: Server | undefined;
  let removeReloadHandler = () => {};
  let stopping = false;
  const startupInput: Buffer[] = [];
  let startupBytes = 0;
  const bufferStartupInput = (chunk: Buffer) => {
    startupBytes += chunk.length;
    // Match the SDK's default read-buffer limit while private sources initialize.
    if (startupBytes > 10 * 1024 * 1024) {
      console.error('DreamMate MCP startup input exceeds the 10 MiB limit');
      shutdown();
      return;
    }
    startupInput.push(chunk);
  };
  const pauseStartupInput = () => {
    process.stdin.pause();
    process.stdin.off('data', bufferStartupInput);
  };
  const cleanup = async () => {
    pauseStartupInput();
    startupInput.length = 0;
    removeReloadHandler();
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    process.stdin.off('end', shutdown);
    await ownedSources?.stop();
  };
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    void (async () => { try { await server?.close(); } finally { await cleanup(); process.exit(0); } })();
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  process.stdin.once('end', shutdown);
  // An end listener alone does not read a paused pipe. Consume into a temporary
  // buffer so EOF can close private subprocesses even during initialization.
  process.stdin.on('data', bufferStartupInput);
  try {
    if (!options.privateMcpSources) {
      await loadPrivateMcpSources(options.mcpConfig, source => {
        ownedSources = source;
        if (stopping) void source.stop();
      });
    }
    if (stopping) { await cleanup(); return; }
    pauseStartupInput();
    if (startupBytes > 0) process.stdin.unshift(Buffer.concat(startupInput, startupBytes));
    startupInput.length = 0;
    if (ownedSources) options = { ...options, privateMcpSources: ownedSources };
    // Phase B-1 §5.4：stdio 自动取证 options.authToken → DREAMMATE_MCP_TOKEN → clients/cli.token。
    // 缺失且本机有 dmi_ 时静默向 :36910 申请 local-cli dmc_ 并 0600 缓存；失败不中断。
    if (!options.authToken) {
      const autoToken = await resolveAutoAuthToken({ authDir: options.authDir, controlUrl: options.accessUrl });
      if (autoToken) options = { ...options, authToken: autoToken };
    }
    server = createMcpServer(options);
    removeReloadHandler = installMcpReload(server, options);
    server.onclose = () => { void cleanup(); };
    await server.connect(new StdioServerTransport());
    if (!stopping) process.stdin.resume();
  }
  catch (error) { await cleanup(); throw error; }
}
