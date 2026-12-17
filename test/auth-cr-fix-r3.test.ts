/**
 * Phase B-1 Fix-R3-Final 回归单测（MUST #1 / MUST #2 / SHOULD #4）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { AuthStore } from '../src/auth-store.js';
import { defaultAccessState, writeAccessState } from '../src/access-control.js';
import { callDreammateTool, visibleMcpTools, type McpOptions } from '../src/mcp.js';
import type { PrivateMcpSources } from '../src/mcp-client-sources.js';
import type { NodeDirectory } from '../src/node-directory.js';
import { ServiceRegistry } from '../src/registry.js';
import { createAgent } from '../src/server.js';
import type { TokenScope } from '../src/auth-types.js';

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });
const forgedToken = (seed: string): string => `dmc_${seed.repeat(43).slice(0, 43)}`;

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

async function withHome<T>(home: string, body: () => Promise<T>): Promise<T> {
  const previous = process.env.HOME;
  process.env.HOME = home;
  try { return await body(); }
  finally {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  }
}

function scope(extra: Partial<TokenScope> = {}): TokenScope {
  return {
    profile: 'restricted',
    allowedNodes: ['localhost'],
    allowedServices: ['svc'],
    allowedMethods: ['svc:get'],
    allowedMcpTools: ['dreammate_list_services', 'dreammate_search_tools', 'dreammate_inspect'],
    ...extra,
  };
}

function stdioContext(value: TokenScope): NonNullable<McpOptions['authContext']> {
  return {
    record: null, scope: value, traceId: 'trace-r3', traceOverrideIgnored: false,
    authMode: 'strict', transport: 'stdio', kind: 'token',
  };
}

// ---------------------------------------------------------------------------
// MUST #1 — 未验证 dmc_ 的本地执行面 fail-closed
// ---------------------------------------------------------------------------

test('MUST #1：未验证 dmc_ 不能调用 @client 私有 MCP 或 dreammate_access，tools/list 也为空', async t => {
  const home = tempDir('dreammate-r3-unverified-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  await withHome(home, async () => {
    const options: McpOptions = {
      agentUrl: 'http://127.0.0.1:36908',
      authToken: forgedToken('a'),
      exposeAccessControl: true,
    };
    assert.deepEqual(visibleMcpTools(options), [], '未验证 Token 不得暴露任何本地工具');

    const calls: Array<[string, Record<string, unknown>]> = [
      ['dreammate_invoke', { node: '@client', service_id: 'svc', method: 'get' }],
      ['dreammate_search_tools', { node: '@client', query: 'private tools' }],
      ['dreammate_list_services', { node: '@client' }],
      ['dreammate_inspect', { node: '@client', service_id: 'svc' }],
      ['dreammate_access', { action: 'status' }],
    ];
    for (const [tool, args] of calls) {
      const result = await callDreammateTool(tool, args, options);
      assert.equal(result.isError, true, `${tool} 必须拒绝未验证 Token`);
      assert.equal(result.structuredContent?.error_code, 'TOKEN_INVALID', `${tool} 错误码必须是 TOKEN_INVALID`);
    }
  });
});

test('MUST #1：省略 authDir 时默认目录有签发记录仍按本机权威验签', async t => {
  const home = tempDir('dreammate-r3-authority-');
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const authDir = path.join(home, '.1agents', 'auth');
  const store = new AuthStore({ authDir });
  const issued = store.issueToken({
    tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli' },
    scope: { profile: 'trusted-full' },
  });

  await withHome(home, async () => {
    const forged = await callDreammateTool('dreammate_list_services', {}, {
      agentUrl: 'http://127.0.0.1:36908', authToken: forgedToken('b'),
    });
    assert.equal(forged.isError, true);
    assert.equal(forged.structuredContent?.error_code, 'TOKEN_INVALID',
      '本机已有签发记录时，省略 authDir 也必须把未知 Token 判为非法');

    const validOptions: McpOptions = { agentUrl: 'http://127.0.0.1:36908', authToken: issued.token };
    assert.ok(visibleMcpTools(validOptions).some(tool => tool.name === 'dreammate_list_services'),
      '同一默认目录签发且未吊销的 Token 仍应正常识别');
  });
});

// ---------------------------------------------------------------------------
// MUST #2 — 公网 /health 的 Phase B 凭据 fail-closed
// ---------------------------------------------------------------------------

async function startPublicAgent(t: TestContext, accessStatePath: string, now: () => number) {
  const dir = tempDir('dreammate-r3-health-');
  const store = new AuthStore({ authDir: dir, now });
  store.setMode('strict');
  const registry = new ServiceRegistry({ storagePath: false });
  registry.register({ id: 'svc', name: 'Svc', port: 9, sharing: 'local', methods: {} });
  const agent = createAgent({
    registry, authStore: store, mcpSources: { storagePath: false },
    enforcePublicAccess: true, trustedProxyIps: ['127.0.0.1'], accessStatePath,
  });
  await new Promise<void>(resolve => agent.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(agent.server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>(resolve => { agent.server.close(() => resolve()); agent.server.closeAllConnections(); });
    await agent.mcpSources.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { base, store };
}

test('MUST #2：公网开启时过期/吊销/无效 Phase B Token 访问 GET /health 返回精确 401 且写审计，绝不 200', async t => {
  const dir = tempDir('dreammate-r3-health-state-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'access.json');
  const state = defaultAccessState();
  state.public_access.enabled = true;
  writeAccessState(state, statePath);

  let now = Date.now();
  const env = await startPublicAgent(t, statePath, () => now);
  const publicHeaders = { 'x-forwarded-for': '203.0.113.7' };

  const expiring = env.store.issueToken({
    tokenType: 'client', claims: { clientId: 'ext-partner', clientKind: 'external', sessionId: 'sess-r3' },
    scope: { profile: 'trusted-full' }, ttlSec: 60,
  });
  now += 61_000;
  const expired = await fetch(`${env.base}/health`, { headers: { ...publicHeaders, ...bearer(expiring.token) } });
  assert.equal(expired.status, 401, '过期外部 Token 不得让 /health 返回 200');
  const expiredBody = await jsonOf(expired);
  assert.equal(expiredBody.error_code, 'TOKEN_EXPIRED');
  assert.equal(expiredBody.services, undefined, '拒签响应不得泄露 sharing: local 服务数');
  assert.ok(env.store.queryAuditEvents({ limit: 100 }).some(event => event.denyReason === 'TOKEN_EXPIRED'
    && event.jti === expiring.jti), '过期 Token 必须写审计');

  const revoked = env.store.issueToken({
    tokenType: 'client', claims: { clientId: 'ext-partner', clientKind: 'external', attemptId: 'att-r3' },
    scope: { profile: 'trusted-full' },
  });
  env.store.revokeToken(revoked.jti, 'r3 health');
  const revokedResponse = await fetch(`${env.base}/health`, { headers: { ...publicHeaders, ...bearer(revoked.token) } });
  assert.equal(revokedResponse.status, 401);
  assert.equal((await jsonOf(revokedResponse)).error_code, 'TOKEN_REVOKED');
  assert.ok(env.store.queryAuditEvents({ limit: 100 }).some(event => event.denyReason === 'TOKEN_REVOKED'
    && event.jti === revoked.jti && event.attemptId === 'att-r3'), '吊销 Token 必须写完整身份审计');

  const invalid = await fetch(`${env.base}/health`, { headers: { ...publicHeaders, ...bearer(forgedToken('c')) } });
  assert.equal(invalid.status, 401);
  assert.equal((await jsonOf(invalid)).error_code, 'TOKEN_INVALID');

  // 公网开关关闭时仍保持 403，不放宽既有边界。
  state.public_access.enabled = false;
  writeAccessState(state, statePath);
  const closed = await fetch(`${env.base}/health`, { headers: { ...publicHeaders, ...bearer(revoked.token) } });
  assert.equal(closed.status, 403);
});

// ---------------------------------------------------------------------------
// SHOULD #4 — Scope 硬边界在 HTTP 之前；@client 目录模式先裁剪 skills
// ---------------------------------------------------------------------------

test('SHOULD #4：显式越权远端 node 返回 SCOPE_DENIED，远端节点零网络请求', async t => {
  const paths: string[] = [];
  const remote = http.createServer((req, res) => {
    paths.push(req.url ?? '');
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ node: 'remote-node', services: [] }));
  });
  await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { remote.close(() => resolve()); remote.closeAllConnections(); }));

  const remoteBase = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`;
  const directory: NodeDirectory = {
    format: 'dreammate.nodes', version: 1, exported_at: new Date().toISOString(), default_node: 'remote-node',
    nodes: [{ node_id: 'node-remote', name: 'remote-node', type: 'linux', agent_url: remoteBase }],
  };

  const result = await callDreammateTool('dreammate_list_services', { node: 'remote-node' }, {
    agentUrl: 'http://127.0.0.1:1', nodeDirectory: directory,
    authContext: stdioContext(scope({ allowedNodes: ['localhost'] })),
  });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.error_code, 'SCOPE_DENIED');
  assert.deepEqual(paths, [], '越权远端节点不得收到任何 HTTP 请求');
});

test('SHOULD #4：dreammate_inspect 目录模式对 @client 先经 pruneServiceForScope 再暴露 skills', async t => {
  const service = {
    id: 'private-svc', name: 'Private', execution: 'http' as const, port: 9,
    node: '@client', gateway_url: 'client-private:',
    registeredAt: new Date().toISOString(), liveness: 'unknown' as const, failures: 0,
    methods: { get: { description: 'read', parameters: { type: 'object' } } },
    skills: [
      { name: 'public-skill', description: '公开', sop: '公开技能', visibilityScope: 'global' },
      { name: 'secret-skill', description: '内部', sop: '内部技能', visibilityScope: 'internal' },
    ],
    metadata: { client_private: true },
  };
  const privateMcpSources: PrivateMcpSources = {
    list: () => [service],
    get: id => id === service.id ? service : undefined,
    describe: async () => ({ method: 'get', details: service.methods.get }),
    invoke: async () => ({ status: 200, data: {} }),
    stop: async () => {},
  };
  const result = await callDreammateTool('dreammate_inspect', { node: '@client', service_id: 'private-svc' }, {
    agentUrl: 'http://127.0.0.1:1',
    privateMcpSources,
    authContext: stdioContext(scope({
      allowedNodes: ['@client'], allowedServices: ['private-svc'],
      allowedMethods: ['private-svc:get'], allowedMcpTools: ['dreammate_inspect'],
      skillScope: { allowedScopes: ['global'] },
    })),
  });
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent ?? result.content));
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '{}';
  const data = JSON.parse(text) as { skills?: string[] };
  assert.ok(data.skills?.includes('public-skill'), '允许的技能应保留');
  assert.ok(!data.skills?.includes('secret-skill'), '不在 skillScope 的技能必须被裁剪');
  void t;
});

// ---------------------------------------------------------------------------
// Fix-R4 — 终审最后 2 行热修回归
// ---------------------------------------------------------------------------

test('Fix-R4 MUST：仅开 enforcePublicAccess（无 authStore/authDir）时伪造 Bearer dmc_ 访问 /health 与 /services 均返回 401', async t => {
  const dir = tempDir('dreammate-r4-noauth-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const statePath = path.join(dir, 'access.json');
  const state = defaultAccessState();
  state.public_access.enabled = true;
  writeAccessState(state, statePath);

  const registry = new ServiceRegistry({ storagePath: false });
  registry.register({ id: 'svc', name: 'Svc', port: 9, sharing: 'local', methods: {} });
  // 刻意不传 authStore / authDir / enforceTokenAuth：authEnabled=false，authStore 必为 undefined。
  const agent = createAgent({
    registry, mcpSources: { storagePath: false },
    enforcePublicAccess: true, trustedProxyIps: ['127.0.0.1'], accessStatePath: statePath,
  });
  await new Promise<void>(resolve => agent.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(agent.server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>(resolve => { agent.server.close(() => resolve()); agent.server.closeAllConnections(); });
    await agent.mcpSources.stop();
  });

  assert.equal(agent.authStore, undefined, '本用例必须处于未启用 authStore 的场景');
  const publicHeaders = { 'x-forwarded-for': '203.0.113.7', ...bearer(forgedToken('r4')) };
  for (const endpoint of ['/health', '/services']) {
    const response = await fetch(`${base}${endpoint}`, { headers: publicHeaders });
    assert.equal(response.status, 401,
      `公网非可信 IP 携带伪造 dmc_ Bearer 访问 ${endpoint} 必须返回 401，不得绕过 decidePublicAccess 返回 200`);
    assert.equal((await jsonOf(response)).error, '公网访问需要有效 token');
  }
});

test('Fix-R4 SHOULD：dreammate_inspect 在 allowedNodes 仅含 @client 时，真实无 node 字段的私有服务正常返回且仍裁剪 skills', async t => {
  // 真实 privateSource.get(serviceId) 不携带 .node / .gateway_url。
  const service = {
    id: 'private-svc-r4', name: 'Private R4', execution: 'http' as const, port: 9,
    registeredAt: new Date().toISOString(), liveness: 'unknown' as const, failures: 0,
    methods: { get: { description: 'read', parameters: { type: 'object' } } },
    skills: [
      { name: 'public-skill', description: '公开', sop: '公开技能', visibilityScope: 'global' },
      { name: 'secret-skill', description: '内部', sop: '内部技能', visibilityScope: 'internal' },
    ],
    metadata: { client_private: true },
  };
  const privateMcpSources: PrivateMcpSources = {
    list: () => [service],
    get: id => id === service.id ? service : undefined,
    describe: async () => ({ method: 'get', details: service.methods.get }),
    invoke: async () => ({ status: 200, data: {} }),
    stop: async () => {},
  };
  const result = await callDreammateTool('dreammate_inspect', { node: '@client', service_id: 'private-svc-r4' }, {
    agentUrl: 'http://127.0.0.1:1',
    privateMcpSources,
    authContext: stdioContext(scope({
      allowedNodes: ['@client'], allowedServices: ['private-svc-r4'],
      allowedMethods: ['private-svc-r4:get'], allowedMcpTools: ['dreammate_inspect'],
      skillScope: { allowedScopes: ['global'] },
    })),
  });
  assert.equal(result.isError, undefined, JSON.stringify(result.structuredContent ?? result.content));
  const text = result.content[0]?.type === 'text' ? result.content[0].text : '{}';
  const data = JSON.parse(text) as { skills?: string[] };
  assert.ok(data.skills?.includes('public-skill'), '允许的技能应保留');
  assert.ok(!data.skills?.includes('secret-skill'), '不在 skillScope 的技能必须被裁剪');
  void t;
});
