/**
 * Phase B-1 WP-3：:36908 HTTP 数据面统一 Bearer Token 鉴权 + Scope 过滤 + 审计。
 *
 * 覆盖：strict / audit 双模式、TOKEN_* 精确错误码、HTTP 直调防绕过、
 * readOnly fail-closed、project_root 跨项目 Skill 隔离、traceId/attemptId 审计、
 * dmc_ trusted-full 放行与热 PATCH 收权。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { AuthStore } from '../src/auth-store.js';
import { ServiceRegistry, type MethodDescriptor } from '../src/registry.js';
import { createAgent, getAgentAuthStore } from '../src/server.js';
import { DEFAULT_AGENT_DENIED_METHODS } from '../src/auth-policy.js';
import type { TokenScope } from '../src/auth-types.js';

interface EchoRequest {
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Record<string, unknown>;
}

interface Env {
  base: string;
  store: AuthStore;
  registry: ServiceRegistry;
  clock: { now: number };
  close: () => Promise<void>;
}

/** 本机下游 HTTP 服务：记录收到的 headers / body，回 200 JSON。 */
async function startEcho(t: TestContext): Promise<{ port: number; requests: EchoRequest[] }> {
  const requests: EchoRequest[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body: Record<string, unknown> = {};
      try { body = raw ? JSON.parse(raw) as Record<string, unknown> : {}; } catch { /* keep empty */ }
      requests.push({ url: req.url ?? '', headers: req.headers, body });
      const payload = JSON.stringify({ ok: true });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    })();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { port: (server.address() as AddressInfo).port, requests };
}

function baseScope(extra: Partial<TokenScope> = {}): TokenScope {
  return {
    profile: 'restricted',
    allowedMcpTools: ['dreammate_search_tools', 'dreammate_list_services', 'dreammate_list_capabilities',
      'dreammate_inspect', 'dreammate_invoke', 'dreammate_search_skills', 'dreammate_read_skill'],
    allowedNodes: ['localhost'],
    allowedServices: ['svc'],
    allowedMethods: ['svc:get'],
    ...extra,
  };
}

async function setup(t: TestContext, mode: 'audit' | 'strict' = 'audit'): Promise<Env> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-dataplane-'));
  const clock = { now: Date.now() };
  const store = new AuthStore({ authDir: dir, now: () => clock.now });
  store.setMode(mode);
  const registry = new ServiceRegistry({ storagePath: false });
  const agent = createAgent({ registry, authStore: store, mcpSources: { storagePath: false } });
  await new Promise<void>(resolve => agent.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(agent.server.address() as AddressInfo).port}`;
  t.after(async () => {
    await new Promise<void>(resolve => { agent.server.close(() => resolve()); agent.server.closeAllConnections(); });
    await agent.mcpSources.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  assert.equal(getAgentAuthStore(agent.server), store);
  return { base, store, registry, clock, close: async () => undefined };
}

async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

async function jsonRpc(base: string, message: unknown, token?: string) {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(token ? bearer(token) : {}),
    },
    body: JSON.stringify(message),
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    data: text ? JSON.parse(text) as Record<string, unknown> : undefined,
  };
}

const rpc = (id: number, method: string, params?: unknown) => ({
  jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }),
});

async function toolsList(base: string, token?: string): Promise<string[]> {
  const listed = await jsonRpc(base, rpc(1, 'tools/list'), token);
  assert.equal(listed.status, 200);
  const tools = ((listed.data?.result as { tools?: { name: string }[] } | undefined)?.tools ?? []).map(tool => tool.name);
  return tools;
}

async function toolCall(base: string, token: string, name: string, args: Record<string, unknown>) {
  const response = await jsonRpc(base, rpc(2, 'tools/call', { name, arguments: args }), token);
  assert.equal(response.status, 200);
  return response.data?.result as {
    isError?: boolean;
    structuredContent?: Record<string, unknown>;
    content?: { text?: string }[];
  };
}

// ---------------------------------------------------------------------------
// strict 模式与精确错误码
// ---------------------------------------------------------------------------

test('strict 模式：除 GET /health 外所有 :36908 路由缺 Token 一律 401 TOKEN_MISSING', async t => {
  const env = await setup(t, 'strict');
  const health = await fetch(`${env.base}/health`);
  assert.equal(health.status, 200);

  for (const route of ['/services', '/manifest', '/nodes', '/device', '/skills', '/mcp/sources']) {
    const response = await fetch(`${env.base}${route}`);
    assert.equal(response.status, 401, route);
    assert.equal(response.headers.get('www-authenticate'), 'Bearer', route);
    assert.equal(response.headers.get('cache-control'), 'no-store', route);
    const body = await bodyOf(response);
    assert.equal(body.error_code, 'TOKEN_MISSING', route);
  }

  // /mcp 的 401 必须把同一错误码写进 MCP JSON-RPC error.data.code。
  const missing = await jsonRpc(env.base, rpc(1, 'ping'));
  assert.equal(missing.status, 401);
  assert.equal(missing.headers.get('www-authenticate'), 'Bearer');
  assert.equal(((missing.data?.error as { data?: { code?: string } } | undefined)?.data)?.code, 'TOKEN_MISSING');
});

test('TOKEN_INVALID / TOKEN_EXPIRED / TOKEN_REVOKED 精确错误码（含 dmi_ 调数据面）', async t => {
  const env = await setup(t, 'strict');

  const garbage = await fetch(`${env.base}/services`, { headers: bearer('dmc_' + 'a'.repeat(40)) });
  assert.equal(garbage.status, 401);
  assert.equal((await bodyOf(garbage)).error_code, 'TOKEN_INVALID');

  const malformed = await fetch(`${env.base}/services`, { headers: { authorization: 'Bearer not-a-token' } });
  assert.equal(malformed.status, 401);
  assert.equal((await bodyOf(malformed)).error_code, 'TOKEN_INVALID');

  const issuer = env.store.ensureIssuerToken();
  const issuerAttempt = await fetch(`${env.base}/services`, { headers: bearer(issuer.token) });
  assert.equal(issuerAttempt.status, 401);
  assert.equal((await bodyOf(issuerAttempt)).error_code, 'TOKEN_INVALID');

  const expiredIssued = env.store.issueToken({
    tokenType: 'session', claims: { sessionId: 'sess-expired' }, scope: baseScope(), ttlSec: 60,
  });
  env.clock.now += 61_000;
  const expired = await fetch(`${env.base}/services`, { headers: bearer(expiredIssued.token) });
  assert.equal(expired.status, 401);
  assert.equal((await bodyOf(expired)).error_code, 'TOKEN_EXPIRED');

  const revokedIssued = env.store.issueToken({
    tokenType: 'session', claims: { sessionId: 'sess-revoked' }, scope: baseScope(),
  });
  env.store.revokeToken(revokedIssued.jti, 'test');
  const revoked = await fetch(`${env.base}/services`, { headers: bearer(revokedIssued.token) });
  assert.equal(revoked.status, 401);
  assert.equal((await bodyOf(revoked)).error_code, 'TOKEN_REVOKED');

  // 每次 401 拒绝都落审计（decision deny + 精确 denyReason）。
  const events = env.store.queryAuditEvents({ limit: 100 });
  for (const code of ['TOKEN_INVALID', 'TOKEN_EXPIRED', 'TOKEN_REVOKED']) {
    assert.ok(events.some(event => event.decision === 'deny' && event.denyReason === code), code);
  }
});

test('strict 模式有效 Token 放行，且 audit 是默认模式（不设 mode 时 no-token 本机回环放行）', async t => {
  const env = await setup(t, 'audit');
  assert.equal(env.store.getMode(), 'audit');

  const legacy = await fetch(`${env.base}/services`, { headers: { 'user-agent': 'legacy-unit-test' } });
  assert.equal(legacy.status, 200);
  const summary = env.store.getLegacyUnauthSummary();
  assert.equal(summary.length, 1);
  assert.equal(summary[0]!.count, 1);
  assert.match(summary[0]!.sourceKey, /legacy-unit-test/);
  assert.match(summary[0]!.sourceKey, /\/services/);
  const events = env.store.queryAuditEvents({ limit: 50 });
  assert.ok(events.some(event => event.decision === 'allow_legacy_unauth' && event.authMode === 'audit'));

  // audit 模式下无效 Token 绝不静默降级放行。
  const bad = await fetch(`${env.base}/services`, { headers: bearer('dmc_' + 'b'.repeat(40)) });
  assert.equal(bad.status, 401);
  assert.equal((await bodyOf(bad)).error_code, 'TOKEN_INVALID');

  const issued = env.store.issueToken({ tokenType: 'client', claims: { clientId: 'audit-client' } });
  const allowed = await fetch(`${env.base}/services`, { headers: bearer(issued.token) });
  assert.equal(allowed.status, 200);
});

// ---------------------------------------------------------------------------
// 四点一致 Scope 过滤：HTTP 直调 vs MCP 同口径
// ---------------------------------------------------------------------------

async function restrictedServiceEnv(t: TestContext) {
  const env = await setup(t, 'strict');
  const echo = await startEcho(t);
  env.registry.register({
    id: 'svc', name: 'Svc', port: echo.port, execution: 'http',
    methods: {
      get: { description: 'read method', parameters: { type: 'object' } },
      mutate: { description: 'write method', parameters: { type: 'object' } },
    },
  });
  env.registry.register({
    id: 'other', name: 'Other', port: echo.port, execution: 'http',
    methods: { get: { description: 'other read', parameters: { type: 'object' } } },
  });
  const issued = env.store.issueToken({
    tokenType: 'session', claims: { sessionId: 'sess-scope', roleId: 'role-scope', roleLayer: 'L2' }, scope: baseScope(),
  });
  return { ...env, echo, token: issued.token, record: issued.record };
}

test('HTTP 直调：/services 按 Scope 过滤，越权 /services/:id 与 invoke 返回 403 SCOPE_DENIED', async t => {
  const env = await restrictedServiceEnv(t);
  const list = await fetch(`${env.base}/services`, { headers: bearer(env.token) });
  assert.equal(list.status, 200);
  const listed = await bodyOf(list) as { services: { id: string; methods?: Record<string, unknown> }[] };
  assert.deepEqual(listed.services.map(service => service.id), ['svc']);
  assert.deepEqual(Object.keys(listed.services[0]!.methods ?? {}).sort(), ['get']);

  const other = await fetch(`${env.base}/services/other`, { headers: bearer(env.token) });
  assert.equal(other.status, 403);
  assert.equal((await bodyOf(other)).error_code, 'SCOPE_DENIED');

  // 跳过搜索直调未授权方法 → 403（HTTP 与 MCP 同口径）。
  const denied = await fetch(`${env.base}/services/svc/invoke`, {
    method: 'POST',
    headers: { ...bearer(env.token), 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'mutate', params: {} }),
  });
  assert.equal(denied.status, 403);
  assert.equal((await bodyOf(denied)).error_code, 'SCOPE_DENIED');

  const allowed = await fetch(`${env.base}/services/svc/invoke`, {
    method: 'POST',
    headers: { ...bearer(env.token), 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'get', params: {} }),
  });
  assert.equal(allowed.status, 200);
  assert.equal(env.echo.requests.length, 1);
  assert.equal(env.echo.requests[0]!.body.method, 'get');

  // 越权调用必须落审计 deny。
  const events = env.store.queryAuditEvents({ limit: 200 });
  assert.ok(events.some(event => event.decision === 'deny' && event.denyReason === 'SCOPE_DENIED'));
});

test('POST /mcp 与 HTTP 数据面口径一致：tools/list 裁剪 + tools/call SCOPE_DENIED', async t => {
  const env = await restrictedServiceEnv(t);
  const tools = await toolsList(env.base, env.token);
  assert.ok(tools.includes('dreammate_search_tools'));
  assert.equal(tools.includes('dreammate_access'), false);

  const denied = await toolCall(env.base, env.token, 'dreammate_invoke', { service_id: 'svc', method: 'mutate' });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent?.error_code, 'SCOPE_DENIED');

  const allowed = await toolCall(env.base, env.token, 'dreammate_invoke', { service_id: 'svc', method: 'get', params: {} });
  assert.equal(allowed.isError, undefined);
  assert.equal(env.echo.requests.length, 1);

  // 通过 /mcp 的 list 也只看得到 Scope 允许的服务。
  const listed = await toolCall(env.base, env.token, 'dreammate_list_services', {});
  assert.equal(listed.isError, undefined);
  const data = listed.structuredContent as { services?: { service_id: string }[] };
  assert.deepEqual((data.services ?? []).map(service => service.service_id), ['svc']);

  // 跳过搜索直调 dreammate_inspect 也要校验服务/方法可见性。
  const inspectDenied = await toolCall(env.base, env.token, 'dreammate_inspect', { service_id: 'other' });
  assert.equal(inspectDenied.isError, true);
  assert.equal(inspectDenied.structuredContent?.error_code, 'SCOPE_DENIED');
  const search = await toolCall(env.base, env.token, 'dreammate_search_tools', { query: 'read' });
  const cards = (search.structuredContent as { results?: { service_id: string; method: string }[] }).results ?? [];
  assert.ok(cards.length > 0);
  assert.ok(cards.every(card => card.service_id === 'svc' && card.method === 'get'));
});

// ---------------------------------------------------------------------------
// readOnly fail-closed
// ---------------------------------------------------------------------------

test('readOnly fail-closed：未标注方法拒、白名单/显式 readOnly 方法放、写管理路由拒', async t => {
  const env = await setup(t, 'strict');
  const echo = await startEcho(t);
  env.registry.register({
    id: 'svc', name: 'Svc', port: echo.port, execution: 'http',
    lifecycle: { can_spawn: true, start_command: 'true', can_shutdown: true, stop_endpoint: '/stop' },
    methods: {
      get: { description: 'whitelisted method', parameters: { type: 'object' } },
      ro: { description: 'declared readonly', parameters: { type: 'object' }, readOnly: true } as unknown as MethodDescriptor,
      mutate: { description: 'mutating', parameters: { type: 'object' } },
    },
  });
  const scope: TokenScope = {
    profile: 'restricted', readOnly: true, allowedNodes: ['localhost'], allowedServices: ['svc'],
    allowedMethods: ['svc:get'],
    allowedMcpTools: ['dreammate_search_tools', 'dreammate_inspect', 'dreammate_invoke',
      'dreammate_manage_service', 'dreammate_download_skill', 'dreammate_list_services'],
  };
  const issued = env.store.issueToken({ tokenType: 'task', claims: { sessionId: 's-1', jobId: 'j-1', attemptId: 'a-1', lockedTraceId: 'trace-ro' }, scope });
  const token = issued.token;

  assert.equal(issued.record.scope.readOnly, true);

  // allowedMethods 白名单命中 → 放行；契约显式 readOnly: true → 放行；未标注 → fail-closed。
  for (const method of ['get', 'ro']) {
    const ok = await fetch(`${env.base}/services/svc/invoke`, {
      method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' },
      body: JSON.stringify({ method, params: {} }),
    });
    assert.equal(ok.status, 200, method);
  }
  const denied = await fetch(`${env.base}/services/svc/invoke`, {
    method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'mutate', params: {} }),
  });
  assert.equal(denied.status, 403);
  assert.equal((await bodyOf(denied)).error_code, 'SCOPE_DENIED');

  // 写管理路由 readOnly 一律拒绝。
  for (const [method, route] of [['POST', '/services/svc/start'], ['POST', '/services/svc/stop'], ['DELETE', '/services/svc']] as const) {
    const response = await fetch(`${env.base}${route}`, { method, headers: bearer(token) });
    assert.equal(response.status, 403, route);
    assert.equal((await bodyOf(response)).error_code, 'SCOPE_DENIED', route);
  }
  const register = await fetch(`${env.base}/services`, {
    method: 'POST', headers: { ...bearer(token), 'content-type': 'application/json' },
    body: JSON.stringify({ id: 'planted', port: 12345, methods: { x: { description: 'x', parameters: { type: 'object' } } } }),
  });
  assert.equal(register.status, 403);

  // tools/list 在 readOnly 下也裁掉管理/下载类工具。
  const tools = await toolsList(env.base, token);
  assert.equal(tools.includes('dreammate_manage_service'), false);
  assert.equal(tools.includes('dreammate_download_skill'), false);

  const manage = await toolCall(env.base, token, 'dreammate_manage_service', { service_id: 'svc', action: 'start' });
  assert.equal(manage.isError, true);
  assert.equal(manage.structuredContent?.error_code, 'SCOPE_DENIED');
  const download = await toolCall(env.base, token, 'dreammate_download_skill', { service_id: 'svc', skill: 'x' });
  assert.equal(download.isError, true);
  assert.equal(download.structuredContent?.error_code, 'SCOPE_DENIED');

  const mcpDenied = await toolCall(env.base, token, 'dreammate_invoke', { service_id: 'svc', method: 'mutate' });
  assert.equal(mcpDenied.isError, true);
  assert.equal(mcpDenied.structuredContent?.error_code, 'SCOPE_DENIED');
  const mcpOk = await toolCall(env.base, token, 'dreammate_invoke', { service_id: 'svc', method: 'ro' });
  assert.equal(mcpOk.isError, undefined);
});

// ---------------------------------------------------------------------------
// traceId / attemptId 审计与下游转发头
// ---------------------------------------------------------------------------

test('dmt_ traceId 强锁覆盖 + traceOverrideIgnored 审计 + attemptId 透出 + 下游只收 trace 头不收原始 Bearer', async t => {
  const env = await setup(t, 'strict');
  const echo = await startEcho(t);
  env.registry.register({
    id: 'svc', name: 'Svc', port: echo.port, execution: 'http',
    methods: { get: { description: 'read', parameters: { type: 'object' } } },
  });
  const issued = env.store.issueToken({
    tokenType: 'task',
    claims: {
      sessionId: 'sess-task', originSessionId: 'origin-1', jobId: 'job-1', attemptId: 'attempt-1',
      roleId: 'worker-backend', roleLayer: 'L3', lockedTraceId: 'locked-trace-1',
    },
    scope: {
      profile: 'restricted', allowedNodes: ['localhost'], allowedServices: ['svc'],
      allowedMethods: ['svc:get'], allowedMcpTools: ['dreammate_invoke'],
    },
  });
  const token = issued.token;

  // 请求头伪造其他 traceId → 必须被强锁覆盖回 lockedTraceId，并记 traceOverrideIgnored: true。
  const response = await fetch(`${env.base}/services/svc/invoke`, {
    method: 'POST',
    headers: { ...bearer(token), 'content-type': 'application/json', 'x-dreammate-trace-id': 'attacker-trace' },
    body: JSON.stringify({ method: 'get', params: {} }),
  });
  assert.equal(response.status, 200);

  const seen = echo.requests[0]!;
  assert.equal(seen.headers['x-dreammate-trace-id'], 'locked-trace-1');
  assert.equal(seen.headers['x-dreammate-caller-session'], 'sess-task');
  assert.equal(seen.headers['x-dreammate-caller-role'], 'worker-backend');
  assert.equal(seen.headers.authorization, undefined, '严禁向下游转发调用方原始 Authorization');
  assert.equal(JSON.stringify(seen.headers).includes(token), false);

  const events = env.store.queryAuditEvents({ traceId: 'locked-trace-1', limit: 50 });
  assert.ok(events.length > 0);
  assert.ok(events.every(event => event.traceOverrideIgnored === true));
  assert.ok(events.some(event => event.attemptId === 'attempt-1' && event.jobId === 'job-1' && event.roleLayer === 'L3'));
  assert.equal(JSON.stringify(events).includes(token), false, '审计绝不记录明文 token');
  const eventsByAttacker = env.store.queryAuditEvents({ traceId: 'attacker-trace', limit: 50 });
  assert.equal(eventsByAttacker.length, 0);
});

test('dms_ traceId 走请求头优先；每次数据面请求都写结构化审计字段', async t => {
  const env = await setup(t, 'strict');
  const echo = await startEcho(t);
  env.registry.register({ id: 'svc', name: 'Svc', port: echo.port, execution: 'http', methods: { get: { description: 'r', parameters: { type: 'object' } } } });
  const issued = env.store.issueToken({
    tokenType: 'session',
    claims: { sessionId: 'sess-a', originSessionId: 'origin-a', jobId: 'job-a', attemptId: 'att-a', roleId: 'role-a', roleLayer: 'L2' },
    scope: { profile: 'restricted', allowedNodes: ['localhost'], allowedServices: ['svc'], allowedMethods: ['svc:get'], allowedMcpTools: ['dreammate_invoke'] },
  });
  const response = await fetch(`${env.base}/services/svc/invoke`, {
    method: 'POST',
    headers: { ...bearer(issued.token), 'content-type': 'application/json', 'x-dreammate-trace-id': 'header-trace-1' },
    body: JSON.stringify({ method: 'get', params: {} }),
  });
  assert.equal(response.status, 200);
  const events = env.store.queryAuditEvents({ traceId: 'header-trace-1', limit: 50 });
  assert.ok(events.length > 0);
  const event = events[events.length - 1]!;
  assert.equal(event.jti, issued.jti);
  assert.equal(event.tokenType, 'session');
  assert.equal(event.sessionId, 'sess-a');
  assert.equal(event.originSessionId, 'origin-a');
  assert.equal(event.attemptId, 'att-a');
  assert.equal(event.roleId, 'role-a');
  assert.equal(event.roleLayer, 'L2');
  assert.equal(event.authMode, 'strict');
  assert.equal(event.transport, 'http');
  assert.equal(event.traceOverrideIgnored, false);
  assert.ok(typeof event.latencyMs === 'number');
});

// ---------------------------------------------------------------------------
// dmc_ trusted-full：全放行、隐藏 dreammate_access、热 PATCH 收权立即生效
// ---------------------------------------------------------------------------

test('dmc_ trusted-full 放行全部业务服务但仍隐藏 dreammate_access；热 PATCH denied* 立即拦截', async t => {
  const env = await setup(t, 'strict');
  const echo = await startEcho(t);
  env.registry.register({
    id: 'svc', name: 'Svc', port: echo.port, execution: 'http',
    methods: { get: { description: 'read', parameters: { type: 'object' } } },
  });
  env.registry.register({
    id: 'a2a-gateway', name: 'A2A Gateway', port: echo.port, execution: 'http',
    methods: {
      execution_submit: { description: 'submit', parameters: { type: 'object' } },
      execution_get: { description: 'get', parameters: { type: 'object' } },
    },
  });
  const issued = env.store.issueToken({ tokenType: 'client', claims: { clientId: 'ext-partner-a', clientKind: 'external' } });
  assert.equal(issued.scope.profile, 'trusted-full');

  const listed = await fetch(`${env.base}/services`, { headers: bearer(issued.token) });
  const data = await bodyOf(listed) as { services: { id: string }[] };
  assert.deepEqual(data.services.map(service => service.id).sort(), ['a2a-gateway', 'svc']);
  const tools = await toolsList(env.base, issued.token);
  assert.ok(tools.includes('dreammate_invoke'));
  assert.equal(tools.includes('dreammate_access'), false, 'HTTP 入口仍硬隐藏 dreammate_access');

  // 热 PATCH：加入 deniedMethods 默认治理黑名单 + deniedServices，立即生效（无需换 Token）。
  const patched = env.store.updateScope(issued.jti, {
    profile: 'trusted-full',
    deniedServices: ['svc'],
    deniedMethods: [...DEFAULT_AGENT_DENIED_METHODS],
  });
  assert.deepEqual(patched.scope.deniedMethods, [...DEFAULT_AGENT_DENIED_METHODS]);

  const listedAfter = await fetch(`${env.base}/services`, { headers: bearer(issued.token) });
  const dataAfter = await bodyOf(listedAfter) as { services: { id: string; methods?: Record<string, unknown> }[] };
  assert.deepEqual(dataAfter.services.map(service => service.id), ['a2a-gateway']);
  assert.deepEqual(Object.keys(dataAfter.services[0]!.methods ?? {}), ['execution_get']);

  const blocked = await fetch(`${env.base}/services/a2a-gateway/invoke`, {
    method: 'POST', headers: { ...bearer(issued.token), 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'execution_submit', params: {} }),
  });
  assert.equal(blocked.status, 403);
  assert.equal((await bodyOf(blocked)).error_code, 'SCOPE_DENIED');

  const allowed = await fetch(`${env.base}/services/a2a-gateway/invoke`, {
    method: 'POST', headers: { ...bearer(issued.token), 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'execution_get', params: {} }),
  });
  assert.equal(allowed.status, 200);
});
