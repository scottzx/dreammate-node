/**
 * Phase B-1 Round-2 CR 回归单测（M5 / M6 / M7 / M8 / S2）。
 *
 * 覆盖：
 * - M5：stdio / CLI 真实入口默认带 authDir；长驻进程每次请求实时重验 authToken
 *      （吊销 → TOKEN_REVOKED、过期 → TOKEN_EXPIRED、非法 → TOKEN_INVALID，@client 私有 MCP 同样 fail-closed）。
 * - M6：node === 'all' / 省略 node 时按 allowedNodes 预过滤，仅本机可达的 Scope
 *      既不发现远端节点也不扫描远端节点。
 * - M8：受限 Token 下 /services、/services/:id、/manifest 与 dreammate_list_services
 *      都不泄露 metadata.remote_skill。
 * - S2：公网访问开关开启时，过期 / 已吊销的外部 Token 返回精确 401 并在审计里落下完整身份。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { AuthStore } from '../src/auth-store.js';
import { ServiceRegistry, type Registration } from '../src/registry.js';
import { createAgent } from '../src/server.js';
import { callDreammateTool, createMcpServer } from '../src/mcp.js';
import { runCli } from '../src/cli.js';
import { defaultAccessState, writeAccessState } from '../src/access-control.js';
import type { NodeDirectory } from '../src/node-directory.js';
import type { TokenScope } from '../src/auth-types.js';

const ENTRY = fileURLToPath(new URL('../bin/dreammate-node.ts', import.meta.url));

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

interface ToolCallResult {
  isError?: boolean;
  structuredContent?: Record<string, unknown>;
}

async function withInMemoryMcp<T>(
  options: Parameters<typeof createMcpServer>[0],
  body: (client: Client) => Promise<T>,
): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(options);
  await server.connect(serverTransport);
  const client = new Client({ name: 'auth-cr-fix-r2-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  try { return await body(client); } finally { await client.close(); await server.close(); }
}

// ---------------------------------------------------------------------------
// 公共测试环境
// ---------------------------------------------------------------------------

interface FakeNode {
  /** 收到的请求路径。 */
  paths: string[];
}

async function startFakeGateway(t: TestContext, nodes: unknown[]): Promise<{ url: string; fake: FakeNode }> {
  const fake: FakeNode = { paths: [] };
  const server = http.createServer((req, res) => {
    fake.paths.push(req.url ?? '');
    if (req.url === '/nodes') {
      const payload = JSON.stringify({ node: 'local-node', nodes });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }
    if (req.url === '/services') {
      const payload = JSON.stringify({ node: 'local-node', services: [] });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, fake };
}

interface TestAgent {
  base: string;
  store: AuthStore;
  registry: ServiceRegistry;
  close: () => Promise<void>;
}

async function startTestAgent(
  t: TestContext,
  options: { mode?: 'audit' | 'strict'; now?: () => number; accessStatePath?: string } = {},
): Promise<TestAgent> {
  const dir = tempDir('dreammate-r2-agent-');
  const store = new AuthStore({ authDir: dir, ...(options.now ? { now: options.now } : {}) });
  if (options.mode) store.setMode(options.mode);
  const registry = new ServiceRegistry({ storagePath: false });
  const agent = createAgent({
    registry,
    authStore: store,
    mcpSources: { storagePath: false },
    ...(options.accessStatePath
      ? { enforcePublicAccess: true, trustedProxyIps: ['127.0.0.1'], accessStatePath: options.accessStatePath }
      : {}),
  });
  await new Promise<void>(resolve => agent.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(agent.server.address() as AddressInfo).port}`;
  const close = async () => {
    await new Promise<void>(resolve => { agent.server.close(() => resolve()); agent.server.closeAllConnections(); });
    await agent.mcpSources.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  t.after(close);
  return { base, store, registry, close };
}

function scope(extra: Partial<TokenScope> = {}): TokenScope {
  return {
    profile: 'restricted',
    allowedNodes: ['localhost'],
    allowedServices: ['svc'],
    allowedMethods: ['svc:get'],
    allowedMcpTools: ['dreammate_list_services', 'dreammate_search_tools', 'dreammate_search_skills',
      'dreammate_list_capabilities'],
    ...extra,
  };
}

function stdioContext(scopeValue: TokenScope): NonNullable<Parameters<typeof callDreammateTool>[2]>['authContext'] {
  return {
    record: null, scope: scopeValue, traceId: 'trace-r2', traceOverrideIgnored: false,
    authMode: 'strict', transport: 'stdio', kind: 'token',
  };
}

// ---------------------------------------------------------------------------
// M5 — stdio / CLI 入口带 authDir + 每次请求实时重验 authToken
// ---------------------------------------------------------------------------

test('M5：长驻 stdio 进程在 Token 吊销后立即 fail-closed（tools/list 清空、tools/call 返回 TOKEN_REVOKED）', async t => {
  const dir = tempDir('dreammate-r2-m5-revoke-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new AuthStore({ authDir: dir });
  const issued = store.issueToken({
    tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli' },
    scope: { profile: 'restricted', allowedMcpTools: ['dreammate_list_services'] },
  });

  await withInMemoryMcp({ agentUrl: 'http://127.0.0.1:1', authToken: issued.token, authStore: store }, async client => {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools.map(tool => tool.name), ['dreammate_list_services'], '有效 Token 仍按 Scope 暴露工具');

    // 吊销后同一个长驻进程必须立刻看到变化（不做任何重启）。
    store.revokeToken(issued.jti, 'round-2 CR');
    const afterRevoke = await client.listTools();
    assert.deepEqual(afterRevoke.tools, [], 'Token 吊销后 tools/list 必须清空');

    const called = await client.callTool({ name: 'dreammate_list_services', arguments: {} }) as ToolCallResult;
    assert.equal(called.isError, true);
    assert.equal(called.structuredContent?.error_code, 'TOKEN_REVOKED');
  });
});

test('M5：过期 Token → TOKEN_EXPIRED；非法 Token → TOKEN_INVALID；@client 私有 MCP 同样 fail-closed', async t => {
  const dir = tempDir('dreammate-r2-m5-expired-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let now = Date.now();
  const store = new AuthStore({ authDir: dir, now: () => now });
  const expiring = store.issueToken({
    tokenType: 'session', claims: { sessionId: 'sess-exp' },
    scope: { profile: 'restricted', allowedMcpTools: ['dreammate_invoke'] }, ttlSec: 60,
  });
  now += 61_000;
  await withInMemoryMcp({ agentUrl: 'http://127.0.0.1:1', authToken: expiring.token, authStore: store }, async client => {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools, [], '过期 Token 不得暴露任何工具');
    const called = await client.callTool({
      name: 'dreammate_invoke', arguments: { service_id: 'svc', method: 'get', node: '@client' },
    }) as ToolCallResult;
    assert.equal(called.isError, true);
    assert.equal(called.structuredContent?.error_code, 'TOKEN_EXPIRED', '@client 私有 MCP 不得绕过 Token 判定');
  });

  await withInMemoryMcp({ agentUrl: 'http://127.0.0.1:1', authToken: `dmc_${'a'.repeat(43)}`, authStore: store }, async client => {
    const listed = await client.listTools();
    assert.deepEqual(listed.tools, []);
    const called = await client.callTool({
      name: 'dreammate_invoke', arguments: { service_id: 'svc', method: 'get', node: '@client' },
    }) as ToolCallResult;
    assert.equal(called.isError, true);
    assert.equal(called.structuredContent?.error_code, 'TOKEN_INVALID');
  });
});

test('M5：stdio 真实入口（bin/dreammate-node.ts mcp）默认带 authDir，吊销后 tools/list 立刻清空', async t => {
  const dir = tempDir('dreammate-r2-m5-stdio-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new AuthStore({ authDir: dir });
  const issued = store.issueToken({
    tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli' },
    scope: { profile: 'trusted-full' },
  });
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)) as Record<string, string>;
  childEnv.DREAMMATE_AUTH_DIR = dir;
  childEnv.DREAMMATE_MCP_TOKEN = issued.token;
  childEnv.TSX_DISABLE_CACHE = '1';
  delete childEnv.DREAMMATE_ISSUER_TOKEN;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', ENTRY, 'mcp', '--agent', 'http://127.0.0.1:1', '--mcp-config', 'none'],
    env: childEnv,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'auth-cr-fix-r2-stdio', version: '1.0.0' }, { capabilities: {} });
  try {
    await client.connect(transport);
    const listed = await client.listTools();
    assert.ok(listed.tools.some(tool => tool.name === 'dreammate_list_services'), 'stdio 入口应按 authDir 认出本机 Token');
    store.revokeToken(issued.jti, 'round-2 CR stdio');
    const afterRevoke = await client.listTools();
    assert.deepEqual(afterRevoke.tools, [], 'stdio 入口必须在每次请求重验 Token');
  } finally { await client.close(); }
});

test('M5：一次性 CLI 入口默认带 authDir，已吊销的 Token 直接 TOKEN_REVOKED（不发起网关调用）', async t => {
  const dir = tempDir('dreammate-r2-m5-cli-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = new AuthStore({ authDir: dir });
  const issued = store.issueToken({
    tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli' },
    scope: { profile: 'trusted-full' },
  });
  store.revokeToken(issued.jti, 'round-2 CR cli');

  const previousToken = process.env.DREAMMATE_MCP_TOKEN;
  const previousDir = process.env.DREAMMATE_AUTH_DIR;
  const logs: string[] = [];
  const originalLog = console.log;
  console.log = (...parts: unknown[]) => { logs.push(parts.map(String).join(' ')); };
  process.env.DREAMMATE_MCP_TOKEN = issued.token;
  process.env.DREAMMATE_AUTH_DIR = dir;
  try {
    const code = await runCli(['services', '--agent', 'http://127.0.0.1:1', '--mcp-config', 'none']);
    assert.equal(code, 1);
    const payload = JSON.parse(logs.join('\n')) as { isError?: boolean; structuredContent?: { error_code?: string } };
    assert.equal(payload.isError, true);
    assert.equal(payload.structuredContent?.error_code, 'TOKEN_REVOKED');
  } finally {
    console.log = originalLog;
    if (previousToken === undefined) delete process.env.DREAMMATE_MCP_TOKEN; else process.env.DREAMMATE_MCP_TOKEN = previousToken;
    if (previousDir === undefined) delete process.env.DREAMMATE_AUTH_DIR; else process.env.DREAMMATE_AUTH_DIR = previousDir;
  }
});

// ---------------------------------------------------------------------------
// M6 — node: 'all' / 省略 node 时按 allowedNodes 在任何网络 I/O 之前预过滤
// ---------------------------------------------------------------------------

test('M6：仅本机可达的 Scope 在 node=all 时不发现远端节点，也不扫描任何远端节点', async t => {
  const remote = await startFakeGateway(t, []);
  const gateway = await startFakeGateway(t, [
    { node_id: 'n-remote', name: 'remote-node', type: 'linux', online: true, ipv4: '127.0.0.1' },
    { node_id: 'n-local', name: 'local-node', type: 'linux', online: true, is_self: true },
  ]);
  const options = { agentUrl: gateway.url, authContext: stdioContext(scope({ allowedNodes: ['localhost'] })) };

  const listed = await callDreammateTool('dreammate_list_services', { node: 'all' }, options);
  assert.equal((listed.structuredContent as { error_code?: string } | undefined)?.error_code, undefined);
  assert.ok(!gateway.fake.paths.includes('/nodes'), '仅本机可达的 Scope 不得发起远端节点发现请求');
  assert.ok(gateway.fake.paths.includes('/services'), '本机网关仍应被扫描');
  assert.deepEqual(remote.fake.paths, [], '远端节点一个请求都不该收到');
});

test('M6：地址簿里的远端节点先过 allowedNodes —— 不允许就不扫描，允许才扫描', async t => {
  const remote = await startFakeGateway(t, []);
  const gateway = await startFakeGateway(t, []);
  const directory: NodeDirectory = {
    format: 'dreammate.nodes', version: 1, exported_at: new Date().toISOString(), default_node: 'n-remote',
    nodes: [{ node_id: 'n-remote', name: 'remote-node', type: 'linux', agent_url: remote.url }],
  };

  const denied = await callDreammateTool('dreammate_list_services', { node: 'all' },
    { agentUrl: gateway.url, nodeDirectory: directory, authContext: stdioContext(scope({ allowedNodes: ['localhost'] })) });
  assert.equal((denied.structuredContent as { error_code?: string } | undefined)?.error_code, undefined);
  const deniedPaths = [...remote.fake.paths];
  assert.deepEqual(deniedPaths, [], '不在 allowedNodes 的远端节点不得被扫描');

  const allowed = await callDreammateTool('dreammate_list_services', { node: 'all' },
    { agentUrl: gateway.url, nodeDirectory: directory, authContext: stdioContext(scope({ allowedNodes: ['localhost', 'remote-node'] })) });
  assert.equal((allowed.structuredContent as { error_code?: string } | undefined)?.error_code, undefined);
  assert.ok(remote.fake.paths.includes('/services'), '在 allowedNodes 内的远端节点必须被扫描');
});

// ---------------------------------------------------------------------------
// M8 — metadata.remote_skill 与 service.skills 同权裁剪
// ---------------------------------------------------------------------------

const REMOTE_SKILL = { name: 'secret-remote-skill', description: '机密远端技能正文' };
const PUBLIC_SKILL = { name: 'public-skill', description: '公开技能', sop: '公开技能说明', visibilityScope: 'global' };

function registerSkillService(registry: ServiceRegistry): void {
  registry.register({
    id: 'svc', name: 'Svc', execution: 'http', port: 9,
    methods: { get: { description: 'read', parameters: { type: 'object' } } },
    // 可见域字段（visibilityScope）不在协议类型里，但 Scope 判定会读它。
    skills: [PUBLIC_SKILL] as unknown as Registration['skills'],
    metadata: {
      skills: { 'public-skill': { ...PUBLIC_SKILL } },
      remote_skill: { ...REMOTE_SKILL },
    },
  });
}

test('M8：受限 Token 下 /services、/services/:id、/manifest 都不泄露 metadata.remote_skill', async t => {
  const env = await startTestAgent(t, { mode: 'strict' });
  registerSkillService(env.registry);
  const issued = env.store.issueToken({
    tokenType: 'client', claims: { clientId: 'ext-partner', clientKind: 'external' },
    scope: scope({ skillScope: { allowedScopes: ['global'] } }),
  });

  for (const path of ['/services', '/services/svc', '/manifest']) {
    const response = await fetch(`${env.base}${path}`, { headers: bearer(issued.token) });
    assert.equal(response.status, 200, path);
    const body = await response.text();
    assert.ok(!body.includes('secret-remote-skill'), `${path} 不得泄露 metadata.remote_skill`);
    assert.ok(!body.includes('机密远端技能正文'), `${path} 不得泄露远端技能正文`);
  }
});

test('M8：dreammate_list_services 同样裁掉 metadata.remote_skill（trusted-full 才保留）', async t => {
  const env = await startTestAgent(t, { mode: 'strict' });
  registerSkillService(env.registry);
  const restricted = env.store.issueToken({
    tokenType: 'client', claims: { clientId: 'ext-partner', clientKind: 'external' },
    scope: scope({ skillScope: { allowedScopes: ['global'] } }),
  });
  const restrictedList = await callDreammateTool('dreammate_list_services', {},
    { agentUrl: env.base, authToken: restricted.token, authStore: env.store });
  assert.equal(restrictedList.isError, undefined, JSON.stringify(restrictedList.structuredContent));
  assert.ok(!JSON.stringify(restrictedList.structuredContent).includes('secret-remote-skill'),
    '受限 Token 的服务列表不得出现 remote_skill 名称');

  const trusted = env.store.issueToken({
    tokenType: 'client', claims: { clientId: 'ext-partner', clientKind: 'external' },
    scope: { profile: 'trusted-full' },
  });
  const trustedList = await callDreammateTool('dreammate_list_services', {},
    { agentUrl: env.base, authToken: trusted.token, authStore: env.store });
  assert.ok(JSON.stringify(trustedList.structuredContent).includes('secret-remote-skill'),
    'trusted-full 不该误伤可见的远端技能');
});

// ---------------------------------------------------------------------------
// S2 — 公网过期 / 吊销的外部 Token：精确 401 + 完整身份审计
// ---------------------------------------------------------------------------

test('S2：公网访问开启时，过期 / 已吊销的 external Token 返回精确 401 并在审计里落下完整身份', async t => {
  const dir = tempDir('dreammate-r2-s2-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'access.json');
  const state = defaultAccessState();
  state.public_access.enabled = true;
  writeAccessState(state, statePath);

  let now = Date.now();
  const env = await startTestAgent(t, { mode: 'strict', now: () => now, accessStatePath: statePath });
  env.registry.register({ id: 'svc', name: 'Svc', port: 9, methods: { get: { description: 'r', parameters: { type: 'object' } } } });
  const publicHeaders = { 'x-forwarded-for': '203.0.113.7' };

  const expiring = env.store.issueToken({
    tokenType: 'client', claims: { clientId: 'ext-partner', clientKind: 'external', sessionId: 'sess-s2', jobId: 'job-s2', attemptId: 'att-s2' },
    scope: { profile: 'trusted-full' }, ttlSec: 60,
  });
  now += 61_000;
  const expiredResponse = await fetch(`${env.base}/services`, { headers: { ...publicHeaders, ...bearer(expiring.token) } });
  assert.equal(expiredResponse.status, 401);
  assert.equal((await jsonOf(expiredResponse)).error_code, 'TOKEN_EXPIRED', '过期 external Token 必须返回精确 401');
  const expiredEvents = env.store.queryAuditEvents({ limit: 100 });
  const expiredAudit = expiredEvents.find(event => event.denyReason === 'TOKEN_EXPIRED');
  assert.ok(expiredAudit, '过期 Token 必须在审计里留下 deny 记录');
  assert.equal(expiredAudit?.jti, expiring.jti);
  assert.equal(expiredAudit?.clientId, 'ext-partner');
  assert.equal(expiredAudit?.sessionId, 'sess-s2');
  assert.equal(expiredAudit?.jobId, 'job-s2');
  assert.equal(expiredAudit?.attemptId, 'att-s2');

  const revoked = env.store.issueToken({
    tokenType: 'client', claims: { clientId: 'ext-partner', clientKind: 'external', sessionId: 'sess-s2', jobId: 'job-s2', attemptId: 'att-s2' },
    scope: { profile: 'trusted-full' },
  });
  env.store.revokeToken(revoked.jti, 'round-2 CR');
  const revokedResponse = await fetch(`${env.base}/services`, { headers: { ...publicHeaders, ...bearer(revoked.token) } });
  assert.equal(revokedResponse.status, 401);
  assert.equal((await jsonOf(revokedResponse)).error_code, 'TOKEN_REVOKED', '吊销的 external Token 必须返回精确 401');
  const revokedAudit = env.store.queryAuditEvents({ limit: 100 }).find(event => event.denyReason === 'TOKEN_REVOKED');
  assert.ok(revokedAudit, '吊销 Token 必须在审计里留下 deny 记录');
  assert.equal(revokedAudit?.jti, revoked.jti);
  assert.equal(revokedAudit?.attemptId, 'att-s2');
  assert.ok(!JSON.stringify(env.store.queryAuditEvents({ limit: 100 })).includes(revoked.token),
    '审计绝不记录明文 Token');

  // 公网开关关闭时仍是 403，不泄露任何凭据细节。
  state.public_access.enabled = false;
  writeAccessState(state, statePath);
  const closed = await fetch(`${env.base}/services`, { headers: { ...publicHeaders, ...bearer(revoked.token) } });
  assert.equal(closed.status, 403);
});
