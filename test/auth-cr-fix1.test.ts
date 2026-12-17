/**
 * Phase B-1 Fix-1 CR 回归单测：M1 — M6、M8、M11、M13 以及 S1 / S2 / S3。
 *
 * 每条都验证「修复前的攻击向量现在被拦截」。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AuthStore } from '../src/auth-store.js';
import { ServiceRegistry, type MethodDescriptor } from '../src/registry.js';
import { createAgent } from '../src/server.js';
import { callDreammateTool, createMcpServer } from '../src/mcp.js';
import { evaluateMethodInvoke, evaluateSkillAccess } from '../src/auth-policy.js';
import { scopeNarrowingViolations, type TokenScope } from '../src/auth-types.js';
import {
  defaultAccessState,
  generateToken,
  hashToken,
  writeAccessState,
} from '../src/access-control.js';
import { startAccessControl } from '../src/access-server.js';

// ---------------------------------------------------------------------------
// 公共测试工具
// ---------------------------------------------------------------------------

function tempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

const bearer = (token: string): Record<string, string> => ({ authorization: `Bearer ${token}` });

async function jsonOf(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  return text ? JSON.parse(text) as Record<string, unknown> : {};
}

interface TestAgent {
  base: string;
  store: AuthStore;
  registry: ServiceRegistry;
  agent: ReturnType<typeof createAgent>;
  close: () => Promise<void>;
}

async function startTestAgent(
  t: TestContext,
  options: {
    mode?: 'audit' | 'strict';
    now?: () => number;
    enforcePublicAccess?: boolean;
    accessStatePath?: string;
    registry?: ServiceRegistry;
  } = {},
): Promise<TestAgent> {
  const dir = tempDir('dreammate-fix1-agent-');
  const store = new AuthStore({ authDir: dir, ...(options.now ? { now: options.now } : {}) });
  if (options.mode) store.setMode(options.mode);
  const registry = options.registry ?? new ServiceRegistry({ storagePath: false });
  const agent = createAgent({
    registry,
    authStore: store,
    mcpSources: { storagePath: false },
    ...(options.enforcePublicAccess
      ? { enforcePublicAccess: true, trustedProxyIps: ['127.0.0.1'], accessStatePath: options.accessStatePath }
      : {}),
  });
  await new Promise<void>(resolve => agent.server.listen(0, '127.0.0.1', resolve));
  const port = (agent.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  const close = async () => {
    await new Promise<void>(resolve => { agent.server.close(() => resolve()); agent.server.closeAllConnections(); });
    await agent.mcpSources.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  t.after(close);
  return { base, store, registry, agent, close };
}

/** 记录请求的本地下游 HTTP echo 服务。 */
async function startEcho(t: TestContext): Promise<{ port: number; requests: { url: string; body: Record<string, unknown> }[] }> {
  const requests: { url: string; body: Record<string, unknown> }[] = [];
  const server = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let body: Record<string, unknown> = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>; } catch { /* ignore */ }
      requests.push({ url: req.url ?? '', body });
      const payload = JSON.stringify({ ok: true });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
      res.end(payload);
    })();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));
  return { port: (server.address() as AddressInfo).port, requests };
}

function scope(extra: Partial<TokenScope> = {}): TokenScope {
  return { profile: 'restricted', allowedNodes: ['localhost'], allowedServices: ['svc'], allowedMethods: ['svc:get'], ...extra };
}

// ---------------------------------------------------------------------------
// M1 — Bearer 校验顺序：伪造 dmk_ 绝不落 legacy-unauth / 不误报 TOKEN_MISSING
// ---------------------------------------------------------------------------

test('M1：伪造 dmk_ 一律 verifyDataToken → 401 TOKEN_INVALID（audit 不落 legacy-unauth，strict 不报 TOKEN_MISSING）', async t => {
  const env = await startTestAgent(t, { mode: 'audit' });
  const forged = `dmk_${'x'.repeat(40)}`;

  const auditResponse = await fetch(`${env.base}/services`, { headers: bearer(forged) });
  assert.equal(auditResponse.status, 401);
  assert.equal((await jsonOf(auditResponse)).error_code, 'TOKEN_INVALID', 'audit 模式绝不能把伪造 dmk_ 落 legacy-unauth');

  env.store.setMode('strict');
  const strictResponse = await fetch(`${env.base}/services`, { headers: bearer(forged) });
  assert.equal(strictResponse.status, 401);
  assert.equal((await jsonOf(strictResponse)).error_code, 'TOKEN_INVALID', 'strict 下不能误报 TOKEN_MISSING');

  const events = env.store.queryAuditEvents({ limit: 100 });
  assert.ok(events.some(event => event.decision === 'deny' && event.denyReason === 'TOKEN_INVALID'));
});

test('M1：公网访问开关开启时合法 external dmc_ 由 Phase B 鉴权放行；关闭时公网来源仍 403', async t => {
  const dir = tempDir('dreammate-fix1-public-');
  const statePath = path.join(dir, 'access.json');
  const state = defaultAccessState();
  state.public_access.enabled = true;
  writeAccessState(state, statePath);
  try {
    const env = await startTestAgent(t, { mode: 'strict', enforcePublicAccess: true, accessStatePath: statePath });
    env.registry.register({ id: 'svc', name: 'Svc', port: 9, methods: { get: { description: 'r', parameters: { type: 'object' } } } });

    const external = env.store.issueToken({
      tokenType: 'client', claims: { clientId: 'ext-partner', clientKind: 'external' },
      scope: { profile: 'trusted-full' },
    });
    const publicHeaders = { 'x-forwarded-for': '203.0.113.7' };

    const allowed = await fetch(`${env.base}/services`, { headers: { ...publicHeaders, ...bearer(external.token) } });
    assert.equal(allowed.status, 200, '合法 external dmc_ 不能被旧 dmk_ 检查抢先 401');

    // 非 external 的 Phase B 客户端（local-cli）不从公网绕过旧访问门。
    const internal = env.store.issueToken({
      tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli' },
      scope: { profile: 'trusted-full' },
    });
    const internalDenied = await fetch(`${env.base}/services`, { headers: { ...publicHeaders, ...bearer(internal.token) } });
    assert.equal(internalDenied.status, 401);

    // 公网访问关闭：即使合法 external dmc_ 也仍 403。
    state.public_access.enabled = false;
    writeAccessState(state, statePath);
    const closed = await fetch(`${env.base}/services`, { headers: { ...publicHeaders, ...bearer(external.token) } });
    assert.equal(closed.status, 403);

    // 旧 dmk_ 公网兼容分支本身仍然有效（回开 + 配 hash）。
    const legacy = generateToken();
    state.public_access.enabled = true;
    state.public_access.token_hash = hashToken(legacy);
    writeAccessState(state, statePath);
    const legacyAllowed = await fetch(`${env.base}/services`, { headers: { ...publicHeaders, ...bearer(legacy) } });
    assert.equal(legacyAllowed.status, 200);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// M2 — 能力路由鉴权目标与执行目标分离 + /embed 方法级硬鉴权
// ---------------------------------------------------------------------------

test('M2：POST /capabilities/:name/invoke 禁止 body method/capability 覆盖 URL capability（400）；合法调用照常', async t => {
  const env = await startTestAgent(t, { mode: 'strict' });
  const echo = await startEcho(t);
  env.registry.register({
    id: 'svc', name: 'Svc', port: echo.port, execution: 'http', capabilities: ['get', 'mutate'],
    methods: {
      get: { description: 'read', parameters: { type: 'object' } },
      mutate: { description: 'write', parameters: { type: 'object' } },
    },
  });
  const issued = env.store.issueToken({
    tokenType: 'session', claims: { sessionId: 'sess-cap' },
    scope: scope({ allowedMethods: ['svc:get'] }),
  });

  const byMethod = await fetch(`${env.base}/capabilities/get/invoke`, {
    method: 'POST', headers: { ...bearer(issued.token), 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'mutate', params: {} }),
  });
  assert.equal(byMethod.status, 400);
  assert.equal(echo.requests.length, 0, '被 body method 覆盖的攻击请求绝不能到达下游');

  const byCapability = await fetch(`${env.base}/capabilities/get/invoke`, {
    method: 'POST', headers: { ...bearer(issued.token), 'content-type': 'application/json' },
    body: JSON.stringify({ capability: 'mutate', params: {} }),
  });
  assert.equal(byCapability.status, 400);
  assert.equal(echo.requests.length, 0);

  const allowed = await fetch(`${env.base}/capabilities/get/invoke`, {
    method: 'POST', headers: { ...bearer(issued.token), 'content-type': 'application/json' },
    body: JSON.stringify({ method: 'get', params: {} }),
  });
  assert.equal(allowed.status, 200);
  assert.equal(echo.requests.length, 1);
  assert.equal(echo.requests[0]!.body.method, 'get');
  assert.equal(echo.requests[0]!.body.capability, 'get');
});

test('M2：POST /services/:id/embed 按 evaluateMethodInvoke(…,"embed") 做方法级 + readOnly 硬鉴权（403 而非 404）', async t => {
  const env = await startTestAgent(t, { mode: 'strict' });
  const echo = await startEcho(t);
  env.registry.register({
    id: 'svc', name: 'Svc', port: echo.port, execution: 'http',
    methods: { get: { description: 'read', parameters: { type: 'object' } } },
  });
  const readonly = env.store.issueToken({
    tokenType: 'task',
    claims: { sessionId: 's-embed', jobId: 'j-embed', lockedTraceId: 'trace-embed' },
    scope: scope({ readOnly: true, allowedMethods: ['svc:get'] }),
  });
  const denied = await fetch(`${env.base}/services/svc/embed`, {
    method: 'POST', headers: { ...bearer(readonly.token), 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(denied.status, 403);
  assert.equal((await jsonOf(denied)).error_code, 'SCOPE_DENIED');

  const notWhitelisted = env.store.issueToken({
    tokenType: 'session', claims: { sessionId: 'sess-embed' },
    scope: scope({ allowedMethods: ['svc:get'] }),
  });
  const denied2 = await fetch(`${env.base}/services/svc/embed`, {
    method: 'POST', headers: { ...bearer(notWhitelisted.token), 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal(denied2.status, 403);
  assert.equal((await jsonOf(denied2)).error_code, 'SCOPE_DENIED');
});

// ---------------------------------------------------------------------------
// M3 — readOnly: true 的 allowedMethods 只能精确匹配，严禁通配放行
// ---------------------------------------------------------------------------

test('M3：readOnly:true 下 allowedMethods 通配（svc:* / *）绝不放行未标注 readOnly 的写方法；精确命中/契约 readOnly 才放', () => {
  const wildcardScope: TokenScope = {
    profile: 'restricted', readOnly: true, allowedServices: ['svc'], allowedNodes: ['localhost'],
    allowedMethods: ['svc:*'],
  };
  assert.equal(evaluateMethodInvoke({ scope: wildcardScope, serviceId: 'svc', method: 'mutate' }).allow, false);
  assert.equal(evaluateMethodInvoke({ scope: { ...wildcardScope, allowedMethods: ['*'] }, serviceId: 'svc', method: 'mutate' }).allow, false);

  const exact: TokenScope = { ...wildcardScope, allowedMethods: ['svc:get'] };
  assert.equal(evaluateMethodInvoke({ scope: exact, serviceId: 'svc', method: 'get' }).allow, true);
  assert.equal(evaluateMethodInvoke({ scope: exact, serviceId: 'svc', method: 'mutate' }).allow, false);
  assert.equal(evaluateMethodInvoke({ scope: exact, serviceId: 'svc', method: 'mutate', methodReadOnly: true }).allow, true);

  // 非 readOnly 分支的通配匹配保持原样。
  assert.equal(evaluateMethodInvoke({
    scope: { profile: 'restricted', allowedServices: ['svc'], allowedNodes: ['localhost'], allowedMethods: ['svc:*'] },
    serviceId: 'svc', method: 'mutate',
  }).allow, true);
});

// ---------------------------------------------------------------------------
// M4 — dmt_ Scope PATCH 不可提权（按实际有效权限集合严格比较）
// ---------------------------------------------------------------------------

test('M4：effective(next) ⊆ effective(previous) —— 默认集合、省略与 UNBOUNDED、trusted-full 显式集合', () => {
  // restricted 省略 allowedNodes → 有效 ['localhost']：不能扩到 remote。
  const restricted: TokenScope = { profile: 'restricted', allowedServices: ['svc-a'], allowedMethods: ['svc-a:get'] };
  assert.match(scopeNarrowingViolations(restricted, { ...restricted, allowedNodes: ['localhost', 'remote'] }).join(), /allowedNodes/);
  assert.deepEqual(scopeNarrowingViolations(restricted, { ...restricted, allowedNodes: ['localhost'] }), []);
  assert.deepEqual(scopeNarrowingViolations(restricted, { ...restricted, allowedNodes: ['127.0.0.1'] }), [], 'localhost 别名等价');

  // restricted 省略 allowedScopes → 有效 ['global','shared']：不能加 project。
  assert.match(scopeNarrowingViolations(restricted, {
    ...restricted, skillScope: { allowedScopes: ['global', 'shared', 'project'] },
  }).join(), /allowedScopes/);
  assert.deepEqual(scopeNarrowingViolations(restricted, {
    ...restricted, skillScope: { allowedScopes: ['global'] },
  }), []);

  // allowedSkillIds 省略 = UNBOUNDED：先省略再收紧是合法；从有限集合省略回 UNBOUNDED 是提权。
  assert.deepEqual(scopeNarrowingViolations(restricted, {
    ...restricted, skillScope: { allowedSkillIds: ['skills-a'] },
  }), [], 'UNBOUNDED → 有限集合是收窄');
  const finiteSkillIds: TokenScope = { ...restricted, skillScope: { allowedSkillIds: ['skills-a'] } };
  assert.match(scopeNarrowingViolations(finiteSkillIds, { ...restricted, skillScope: {} }).join(), /allowedSkillIds/,
    '有限集合省略成 UNBOUNDED 是提权');
  assert.match(scopeNarrowingViolations(finiteSkillIds, {
    ...restricted, skillScope: { allowedSkillIds: [] },
  }).join(), /allowedSkillIds/, '空数组对 skill 白名单是 UNBOUNDED，不能放行');
  for (const field of ['allowedSkillTags', 'allowedSkillSources'] as const) {
    const finite: TokenScope = { ...restricted, skillScope: { [field]: ['x'] } };
    assert.match(scopeNarrowingViolations(finite, { ...restricted, skillScope: {} }).join(), new RegExp(field));
  }

  // trusted-full 显式设置 allowedServices 时有效集合就是该显式集合，不能省成全集。
  const trustedExplicit: TokenScope = { profile: 'trusted-full', allowedServices: ['svc-a'] };
  assert.match(scopeNarrowingViolations(trustedExplicit, { ...trustedExplicit, allowedServices: ['svc-a', 'svc-b'] }).join(), /allowedServices/);
  assert.match(scopeNarrowingViolations(trustedExplicit, { profile: 'trusted-full' }).join(), /allowedServices/);
  assert.deepEqual(scopeNarrowingViolations(trustedExplicit, { profile: 'trusted-full', allowedServices: ['svc-a'] }), []);

  // allowedProjectRoots：子目录属于收窄、扩大目录与省略成不限均违规则。
  const withRoots: TokenScope = { ...restricted, skillScope: { allowedProjectRoots: ['/tmp/proj-a'] } };
  assert.deepEqual(scopeNarrowingViolations(withRoots, {
    ...restricted, skillScope: { allowedProjectRoots: ['/tmp/proj-a/sub'] },
  }), []);
  assert.match(scopeNarrowingViolations(withRoots, {
    ...restricted, skillScope: { allowedProjectRoots: ['/tmp/proj-a', '/tmp/proj-b'] },
  }).join(), /allowedProjectRoots/);
  assert.deepEqual(scopeNarrowingViolations(withRoots, { ...restricted, skillScope: {} }), [], '去掉 roots 更窄');
});

test('M4：dmt_ updateScope 用新判定拦截「allowedSkillIds 空数组 → UNBOUNDED」等提权向量', async t => {
  const env = await startTestAgent(t, { mode: 'strict' });
  const issued = env.store.issueToken({
    tokenType: 'task',
    claims: { sessionId: 's-up', jobId: 'j-up', lockedTraceId: 'trace-up' },
    scope: {
      profile: 'restricted', readOnly: true, allowedNodes: ['localhost'], allowedServices: ['svc-a'],
      allowedMethods: ['svc-a:get'], allowedMcpTools: ['dreammate_invoke'],
      skillScope: { allowedSkillIds: ['skills-a'] },
    },
  });
  // 修复前：allowedSkillIds: [] 走 isAllowlistCovered(next.length===0)=true，evaluate 里却变成 UNBOUNDED。
  assert.throws(() => env.store.updateScope(issued.jti, {
    ...issued.scope, skillScope: { allowedSkillIds: [] },
  }), /allowedSkillIds/);
  // trusted-full 显式 allowedServices 的旧 bug：旧代码 oldWasOpen 直接放行。
  const trusted = env.store.issueToken({
    tokenType: 'task', claims: { sessionId: 's-up', jobId: 'j-up2', lockedTraceId: 'trace-up2' },
    scope: { profile: 'trusted-full', allowedServices: ['svc-a'] },
  });
  assert.throws(() => env.store.updateScope(trusted.jti, { profile: 'trusted-full', allowedServices: ['svc-a', 'svc-b'] }), /allowedServices/);
  // 合法收窄仍可。
  const narrowed = env.store.updateScope(issued.jti, { ...issued.scope, allowedMethods: [] });
  assert.deepEqual(narrowed.scope.allowedMethods, []);
});

// ---------------------------------------------------------------------------
// M5 — stdio/CLI private @client MCP 的 Token Scope 硬鉴权
// ---------------------------------------------------------------------------

async function withInMemoryMcp<T>(
  options: Parameters<typeof createMcpServer>[0],
  body: (client: Client) => Promise<T>,
): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(options);
  await server.connect(serverTransport);
  const client = new Client({ name: 'fix1-mcp-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  try { return await body(client); } finally { await client.close(); await server.close(); }
}

test('M5：stdio authToken + authStore/authDir → 构造正式 AuthContext，tools/list 与 @client invoke 受 TokenScope 硬鉴权', async () => {
  const dir = tempDir('dreammate-fix1-m5-');
  try {
    const store = new AuthStore({ authDir: dir });
    const issued = store.issueToken({
      tokenType: 'session', claims: { sessionId: 'sess-stdio' },
      scope: {
        profile: 'restricted', allowedNodes: ['localhost'], allowedServices: ['allowed-svc'],
        allowedMethods: ['allowed-svc:x'], allowedMcpTools: ['dreammate_invoke'],
      },
    });

    // authStore 路线。
    await withInMemoryMcp({ authToken: issued.token, authStore: store }, async client => {
      const listed = await client.listTools();
      assert.deepEqual(listed.tools.map(tool => tool.name), ['dreammate_invoke'], 'tools/list 必须按 allowedMcpTools 裁剪');

      const denied = await client.callTool({ name: 'dreammate_invoke', arguments: { service_id: 'evil-svc', method: 'x', node: '@client' } });
      assert.equal(denied.isError, true);
      assert.equal((denied.structuredContent as { error_code?: string }).error_code, 'SCOPE_DENIED');

      const toolDenied = await client.callTool({ name: 'dreammate_search_tools', arguments: { query: 'x' } });
      assert.equal((toolDenied.structuredContent as { error_code?: string }).error_code, 'SCOPE_DENIED');
    });
    // authDir 路线（同目录也能验证构造 context）。
    await withInMemoryMcp({ authToken: issued.token, authDir: dir }, async client => {
      const listed = await client.listTools();
      assert.deepEqual(listed.tools.map(tool => tool.name), ['dreammate_invoke']);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M5：authToken 过期/吊销/无法验签 → 明确 TOKEN_* 错误（fail-closed），绝不静默跳过鉴权', async () => {
  const dir = tempDir('dreammate-fix1-m5-bad-');
  try {
    let now = Date.now();
    const store = new AuthStore({ authDir: dir, now: () => now });
    const expired = store.issueToken({
      tokenType: 'session', claims: { sessionId: 'sess-exp' }, scope: { profile: 'restricted', allowedMcpTools: ['dreammate_invoke'] }, ttlSec: 60,
    });
    now += 61_000;
    await withInMemoryMcp({ authToken: expired.token, authStore: store }, async client => {
      const listed = await client.listTools();
      assert.deepEqual(listed.tools, [], '无法验证的 authToken 不暴露任何工具');
      const result = await client.callTool({ name: 'dreammate_invoke', arguments: { service_id: 's', method: 'm', node: '@client' } });
      assert.equal(result.isError, true);
      assert.equal((result.structuredContent as { error_code?: string }).error_code, 'TOKEN_EXPIRED');
    });

    const revoked = store.issueToken({
      tokenType: 'session', claims: { sessionId: 'sess-rev' }, scope: { profile: 'restricted', allowedMcpTools: ['dreammate_invoke'] },
    });
    store.revokeToken(revoked.jti, 'test');
    await withInMemoryMcp({ authToken: revoked.token, authStore: store }, async client => {
      const result = await client.callTool({ name: 'dreammate_invoke', arguments: { service_id: 's', method: 'm', node: '@client' } });
      assert.equal((result.structuredContent as { error_code?: string }).error_code, 'TOKEN_REVOKED');
    });

    await withInMemoryMcp({ authToken: 'dmc_' + 'a'.repeat(43), authStore: store }, async client => {
      const result = await client.callTool({ name: 'dreammate_invoke', arguments: { service_id: 's', method: 'm', node: '@client' } });
      assert.equal((result.structuredContent as { error_code?: string }).error_code, 'TOKEN_INVALID');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// M6 — Skill 与 Manifest 节点边界
// ---------------------------------------------------------------------------

function stdioContext(scopeValue: TokenScope): NonNullable<Parameters<typeof callDreammateTool>[2]>['authContext'] {
  return {
    record: null, scope: scopeValue, traceId: 'trace-node-boundary', traceOverrideIgnored: false,
    authMode: 'strict', transport: 'stdio', kind: 'token',
  };
}

test('M6：dreammate_search_skills / read_skill / download_skill 越权节点在任何网络 I/O 之前即 SCOPE_DENIED', async () => {
  const scopeValue: TokenScope = {
    profile: 'restricted', allowedNodes: ['localhost'], allowedServices: ['svc'],
    allowedMcpTools: ['dreammate_search_skills', 'dreammate_read_skill', 'dreammate_download_skill'],
    skillScope: { allowedScopes: ['global'] },
  };
  const options = { agentUrl: 'http://127.0.0.1:1', authContext: stdioContext(scopeValue) };

  const search = await callDreammateTool('dreammate_search_skills', { query: 'x', node: 'remote-node' }, options);
  assert.equal((search.structuredContent as { error_code?: string }).error_code, 'SCOPE_DENIED');

  const read = await callDreammateTool('dreammate_read_skill', {
    skill_id: 'skills-x', revision: 'a'.repeat(64), node: 'remote-node',
  }, options);
  assert.equal((read.structuredContent as { error_code?: string }).error_code, 'SCOPE_DENIED');

  const download = await callDreammateTool('dreammate_download_skill', {
    service_id: 'svc', skill: 'sk', node: 'remote-node',
  }, options);
  assert.equal((download.structuredContent as { error_code?: string }).error_code, 'SCOPE_DENIED');
});

test('M6：HTTP GET /manifest、/skills、/skills/:id、/services/:id/skills/:name/archive 先校验 evaluateNodeAccess(localhost)', async t => {
  const env = await startTestAgent(t, { mode: 'strict' });
  env.registry.register({
    id: 'svc', name: 'Svc', execution: 'http', port: 9,
    methods: { get: { description: 'r', parameters: { type: 'object' } } },
    skills: [{ name: 'sk', description: 'skill', sop: 'x', visibilityScope: 'global' } as never],
  });
  const outside: TokenScope = {
    profile: 'restricted', allowedNodes: ['remote-node'], allowedServices: ['svc'],
    allowedMcpTools: ['dreammate_search_skills'], skillScope: { allowedScopes: ['global'] },
  };
  const issued = env.store.issueToken({ tokenType: 'session', claims: { sessionId: 'sess-m6' }, scope: outside });

  for (const route of [
    '/manifest', '/skills?limit=10', `/skills/${encodeURIComponent('skills-x')}?revision=${'a'.repeat(64)}`,
    '/services/svc/skills/sk/archive',
  ]) {
    const response = await fetch(`${env.base}${route}`, { headers: bearer(issued.token) });
    assert.equal(response.status, 403, route);
    assert.equal((await jsonOf(response)).error_code, 'SCOPE_DENIED', route);
  }
});

// ---------------------------------------------------------------------------
// M8 — 未知 Skill 可见域 fail-closed + 服务附带 Skill 裁剪
// ---------------------------------------------------------------------------

test('M8：restricted 下既无合法 visibilityScope 也无合法 scope 的 Skill 默认 SCOPE_DENIED（不再默认 global）', () => {
  const restricted: TokenScope = { profile: 'restricted', skillScope: { allowedScopes: ['global', 'shared'] } };
  const unknown = evaluateSkillAccess({ scope: restricted, skill: { skillId: 'mystery-skill' } });
  assert.equal(unknown.allow, false);
  assert.equal(unknown.errorCode, 'SCOPE_DENIED');
  assert.equal(evaluateSkillAccess({ scope: restricted, skill: { skillId: 'x', visibilityScope: 'global' } }).allow, true);
  assert.equal(evaluateSkillAccess({ scope: restricted, skill: { skillId: 'x', scope: 'system' } }).allow, true);
  assert.equal(evaluateSkillAccess({ scope: restricted, skill: { skillId: 'x', visibilityScope: 'nope' as never } }).allow, false);
  // trusted-full 的旧默认兼容（不是 restricted）仍允许。
  assert.equal(evaluateSkillAccess({ scope: { profile: 'trusted-full' }, skill: { skillId: 'x' } }).allow, true);
});

test('M8：受限 Token 过滤服务列表时裁剪 service.skills / metadata.skills；服务 Skill 归档未知可见域被拒', async t => {
  const env = await startTestAgent(t, { mode: 'strict' });
  env.registry.register({
    id: 'svc', name: 'Svc', execution: 'http', port: 9,
    methods: { get: { description: 'r', parameters: { type: 'object' } } },
    skills: {
      'visible-skill': { name: 'visible-skill', description: 'visible', sop: 'x', visibilityScope: 'global' },
      'mystery-skill': { name: 'mystery-skill', description: 'unknown', sop: 'x' },
    } as never,
    metadata: {
      skills: {
        'visible-meta': { name: 'visible-meta', description: 'visible', sop: 'x', visibilityScope: 'global' },
        'mystery-meta': { name: 'mystery-meta', description: 'unknown', sop: 'x' },
      },
    } as never,
  });
  const issued = env.store.issueToken({
    tokenType: 'session', claims: { sessionId: 'sess-m8' },
    scope: {
      profile: 'restricted', allowedNodes: ['localhost'], allowedServices: ['svc'], allowedMethods: ['svc:get'],
      skillScope: { allowedScopes: ['global'] },
    },
  });
  const listed = await fetch(`${env.base}/services`, { headers: bearer(issued.token) });
  assert.equal(listed.status, 200);
  const body = await jsonOf(listed) as { services: { id: string; skills?: Record<string, unknown>; metadata?: { skills?: Record<string, unknown> } }[] };
  const service = body.services.find(item => item.id === 'svc')!;
  assert.deepEqual(Object.keys(service.skills ?? {}), ['visible-skill']);
  assert.deepEqual(Object.keys(service.metadata?.skills ?? {}), ['visible-meta']);

  // 服务附带 Skill 未显式声明可见域 → restricted 下拒绝（不再放行）。
  const archive = await fetch(`${env.base}/services/svc/skills/mystery-skill/archive`, { headers: bearer(issued.token) });
  assert.equal(archive.status, 403);
  assert.equal((await jsonOf(archive)).error_code, 'SCOPE_DENIED');
});

// ---------------------------------------------------------------------------
// M11 — ensureSessionToken 绝不修改不可变 Claims；冲突 → 409
// ---------------------------------------------------------------------------

test('M11：ensureSessionToken 命中活跃 dms_ 只刷新 scope/updated_at；冲突的不可变 claims 抛 409 且原记录不变', () => {
  const dir = tempDir('dreammate-fix1-m11-');
  try {
    const store = new AuthStore({ authDir: dir });
    const first = store.ensureSessionToken({
      sessionId: 'sess-m11', originSessionId: 'origin-1', roleLayer: 'L1', roleId: 'alice', superagentId: 'sa-1',
      projectRoot: '/tmp/proj', scope: { profile: 'restricted', allowedServices: ['a'] },
    });
    assert.equal(first.created, true);
    const before = JSON.parse(JSON.stringify(store.getToken(first.jti)!.claims));

    assert.throws(() => store.ensureSessionToken({
      sessionId: 'sess-m11', originSessionId: 'origin-attacker', scope: { profile: 'restricted' },
    }), (error: unknown) => error instanceof Error && (error as { status?: number }).status === 409);
    assert.throws(() => store.ensureSessionToken({
      sessionId: 'sess-m11', roleId: 'mallory', scope: { profile: 'restricted' },
    }), (error: unknown) => (error as { status?: number }).status === 409);
    assert.throws(() => store.ensureSessionToken({
      sessionId: 'sess-m11', roleLayer: 'L2', scope: { profile: 'restricted' },
    }), (error: unknown) => (error as { status?: number }).status === 409);
    assert.throws(() => store.ensureSessionToken({
      sessionId: 'sess-m11', superagentId: 'sa-evil', scope: { profile: 'restricted' },
    }), (error: unknown) => (error as { status?: number }).status === 409);
    assert.throws(() => store.ensureSessionToken({
      sessionId: 'sess-m11', projectRoot: '/tmp/evil', scope: { profile: 'restricted' },
    }), (error: unknown) => (error as { status?: number }).status === 409);

    // 冲突后被拒的调用绝不能改 claims。
    assert.deepEqual(store.getToken(first.jti)!.claims, before);

    // 同值不冲突：只刷新 scope 与 updated_at。
    const second = store.ensureSessionToken({
      sessionId: 'sess-m11', originSessionId: 'origin-1', roleLayer: 'L1', roleId: 'alice', superagentId: 'sa-1',
      projectRoot: '/tmp/proj', scope: { profile: 'restricted', allowedServices: ['b'] },
    });
    assert.equal(second.created, false);
    assert.deepEqual(second.record.claims, before);
    assert.deepEqual(second.record.scope.allowedServices, ['b']);
    assert.equal(typeof second.record.updated_at, 'string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('M11：控制面 /auth/tokens/ensure-session 的不可变 claims 冲突返回 409', async () => {
  const dir = tempDir('dreammate-fix1-m11-ctl-');
  const control = await startAccessControl({
    port: 0, statePath: path.join(dir, 'access.json'), tokenPath: path.join(dir, 'public-access.token'),
    authDir: path.join(dir, 'auth'),
  });
  try {
    const dmi = fs.readFileSync(path.join(dir, 'auth', 'issuer.token'), 'utf8').trim();
    const headers = { authorization: `Bearer ${dmi}`, 'content-type': 'application/json' };
    const first = await fetch(`http://127.0.0.1:${control.port}/auth/tokens/ensure-session`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 'sess-ctl', roleId: 'alice', scope: { profile: 'restricted' } }),
    });
    assert.equal(first.status, 200);
    const conflict = await fetch(`http://127.0.0.1:${control.port}/auth/tokens/ensure-session`, {
      method: 'POST', headers, body: JSON.stringify({ sessionId: 'sess-ctl', roleId: 'mallory', scope: { profile: 'restricted' } }),
    });
    assert.equal(conflict.status, 409);
    assert.equal((await conflict.json() as { error_code: string }).error_code, 'IMMUTABLE_CLAIMS_CONFLICT');
  } finally {
    await control.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// M13 — 本地 stdio dreammate_access 自动附带 dmi_
// ---------------------------------------------------------------------------

test('M13：exposeAccessControl:true 的 stdio dreammate_access 自动带 dmi_；不使用数据面 authToken', async () => {
  const dir = tempDir('dreammate-fix1-m13-');
  const control = await startAccessControl({
    port: 0, statePath: path.join(dir, 'access.json'), tokenPath: path.join(dir, 'public-access.token'),
    authDir: path.join(dir, 'auth'),
  });
  try {
    const accessUrl = `http://127.0.0.1:${control.port}`;
    const ok = await callDreammateTool('dreammate_access', { action: 'status' }, {
      exposeAccessControl: true, accessUrl, authDir: path.join(dir, 'auth'),
    });
    assert.notEqual(ok.isError, true, JSON.stringify(ok.structuredContent));

    // 没开 exposeAccessControl → 不会自动带 dmi_ → 401。
    const off = await callDreammateTool('dreammate_access', { action: 'status' }, { accessUrl, authDir: path.join(dir, 'auth') });
    assert.equal(off.isError, true);

    // 数据面 authToken 绝不能冒充控制面凭据。
    const dataToken = control.authStore.issueToken({
      tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli' },
    }).token;
    const withDataToken = await callDreammateTool('dreammate_access', { action: 'status' }, {
      exposeAccessControl: true, accessUrl, authDir: path.join(dir, 'auth'), authToken: dataToken,
    });
    assert.notEqual(withDataToken.isError, true, '仍应使用 dmi_，不受 authToken 干扰');
  } finally {
    await control.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// S1 — tokens.json 损坏 fail-closed
// ---------------------------------------------------------------------------

test('S1：tokens.json 非法 JSON → corrupt 标记、数据面 401 TOKEN_INVALID、拒绝写覆盖', async t => {
  const env = await startTestAgent(t, { mode: 'audit' });
  const issued = env.store.issueToken({ tokenType: 'client', claims: { clientId: 'c' } });
  const corruptedRaw = '{not valid json';
  fs.writeFileSync(env.store.tokensPath, corruptedRaw, 'utf8');

  assert.equal(env.store.getTokensCorruption().corrupt, true);
  const verify = env.store.verifyDataToken(issued.token);
  assert.equal(verify.ok, false);
  assert.equal(verify.ok === false && verify.errorCode, 'TOKEN_INVALID');

  // 任何写操作拒绝覆盖损坏文件。
  assert.throws(() => env.store.issueToken({ tokenType: 'client', claims: { clientId: 'new' } }), /tokens\.json/);
  assert.equal(fs.readFileSync(env.store.tokensPath, 'utf8'), corruptedRaw);

  // 数据面所有请求 fail-closed（audit 模式也不得 legacy-unauth 放行）。
  const response = await fetch(`${env.base}/services`);
  assert.equal(response.status, 401);
  assert.equal((await jsonOf(response)).error_code, 'TOKEN_INVALID');
  const withToken = await fetch(`${env.base}/services`, { headers: bearer(issued.token) });
  assert.equal(withToken.status, 401);
  assert.equal((await jsonOf(withToken)).error_code, 'TOKEN_INVALID');
  assert.equal(env.store.getMode(), 'audit', '不得把 strict 降级回 audit（mode 未被改写）');
});

// ---------------------------------------------------------------------------
// S2 — 过期/吊销验证失败附 matchedRecord，审计能记全身份
// ---------------------------------------------------------------------------

test('S2：verifyDataToken 过期/吊销失败附只读 matchedRecord，服务端审计记全 jti/sessionId/jobId/attemptId/roleId', async t => {
  let now = Date.now();
  const env = await startTestAgent(t, { mode: 'strict', now: () => now });
  const issued = env.store.issueToken({
    tokenType: 'task',
    claims: { sessionId: 'sess-s2', jobId: 'job-s2', attemptId: 'attempt-s2', roleId: 'role-s2', roleLayer: 'L3', lockedTraceId: 'trace-s2' },
    scope: scope(),
    ttlSec: 60,
  });
  now += 61_000;
  const expired = env.store.verifyDataToken(issued.token);
  assert.equal(expired.ok, false);
  assert.equal(expired.ok === false && expired.errorCode, 'TOKEN_EXPIRED');
  assert.equal(expired.ok === false && expired.matchedRecord?.jti, issued.jti);

  const response = await fetch(`${env.base}/services`, { headers: bearer(issued.token) });
  assert.equal(response.status, 401);
  const events = env.store.queryAuditEvents({ limit: 100 });
  const denied = events.find(event => event.event === 'auth_denied' && event.denyReason === 'TOKEN_EXPIRED');
  assert.ok(denied, '应有 auth_denied 审计');
  assert.equal(denied!.jti, issued.jti);
  assert.equal(denied!.sessionId, 'sess-s2');
  assert.equal(denied!.jobId, 'job-s2');
  assert.equal(denied!.attemptId, 'attempt-s2');
  assert.equal(denied!.roleId, 'role-s2');
});

// ---------------------------------------------------------------------------
// S3 — HTTP method inspect 传真实 methodReadOnly
// ---------------------------------------------------------------------------

test('S3：GET /services/:id/methods/:method 用 descriptor 的 readOnly:true 传 evaluateMethodInvoke（readOnly Token 可放行）', async t => {
  const env = await startTestAgent(t, { mode: 'strict' });
  // mcpSources 的 route 约定：临时让 owns=true 并给出带 readOnly 的 descriptor。
  (env.agent.mcpSources as unknown as { owns: (id: string) => boolean }).owns = () => true;
  (env.agent.mcpSources as unknown as { describe: (id: string, method: string) => Promise<unknown> }).describe =
    async (_id, method) => ({ method, details: { description: 'readonly method', parameters: { type: 'object' }, readOnly: true } as MethodDescriptor });

  const issued = env.store.issueToken({
    tokenType: 'task', claims: { sessionId: 's-s3', jobId: 'j-s3', lockedTraceId: 't-s3' },
    scope: { profile: 'restricted', readOnly: true, allowedNodes: ['localhost'], allowedServices: ['mcp-src'], allowedMethods: [] },
  });
  const response = await fetch(`${env.base}/services/mcp-src/methods/get`, { headers: bearer(issued.token) });
  assert.equal(response.status, 200, 'descriptor readOnly:true 应被传入判定器而放行');
  const body = await jsonOf(response);
  assert.equal(body.method, 'get');
});
