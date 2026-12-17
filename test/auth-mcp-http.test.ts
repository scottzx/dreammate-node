/**
 * Phase B-1 WP-3：POST /mcp 统一鉴权（createMcpHttpHandler authContext/authStore）、
 * 本机回环内部调用衔接与远端不透传、Skill 三级可见域 + project_root 跨项目隔离。
 */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { AuthStore } from '../src/auth-store.js';
import { ServiceRegistry } from '../src/registry.js';
import { createAgent } from '../src/server.js';
import { createMcpHttpHandler } from '../src/mcp-http.js';
import { callDreammateTool } from '../src/mcp.js';
import type { AuthContext } from '../src/auth-policy.js';
import type { TokenRecord, TokenScope } from '../src/auth-types.js';

async function setupAgent(t: TestContext, mode: 'audit' | 'strict' = 'strict') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-mcp-'));
  const store = new AuthStore({ authDir: dir });
  store.setMode(mode);
  const registry = new ServiceRegistry({ storagePath: false });
  const agent = createAgent({ registry, authStore: store, mcpSources: { storagePath: false } });
  await new Promise<void>(resolve => agent.server.listen(0, '127.0.0.1', resolve));
  const port = (agent.server.address() as AddressInfo).port;
  const base = `http://127.0.0.1:${port}`;
  t.after(async () => {
    await new Promise<void>(resolve => { agent.server.close(() => resolve()); agent.server.closeAllConnections(); });
    await agent.mcpSources.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, registry, agent, base, port };
}

const rpc = (id: number, method: string, params?: unknown) => ({
  jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }),
});

async function mcpPost(url: string, message: unknown, token?: string) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(message),
  });
  const text = await response.text();
  return { status: response.status, data: text ? JSON.parse(text) as Record<string, unknown> : undefined };
}

function contextOf(record: TokenRecord, token: string, traceId = 'trace-mcp-1'): AuthContext {
  return {
    record, scope: record.scope, traceId, traceOverrideIgnored: false,
    authMode: 'strict', transport: 'mcp-http', token, kind: 'token',
  };
}

// ---------------------------------------------------------------------------
// createMcpHttpHandler: per-request authContext + authStore
// ---------------------------------------------------------------------------

test('createMcpHttpHandler 注入按请求 authContext/authStore：tools/list 裁剪，tools/call 返回 structuredContent.error_code 并落审计', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-mcp-handler-'));
  const store = new AuthStore({ authDir: dir });
  const record = store.issueToken({
    tokenType: 'session', claims: { sessionId: 's-h-1', roleId: 'role-h' },
    scope: {
      profile: 'restricted', allowedNodes: ['localhost'],
      allowedMcpTools: ['dreammate_search_tools'],
      allowedServices: ['svc'], allowedMethods: ['svc:get'],
    },
  });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let base = '';
  let current: AuthContext | undefined = contextOf(record.record, record.token);
  const handler = createMcpHttpHandler({
    mcpOptions: () => ({ agentUrl: base, exposeAccessControl: false }),
    allowedHosts: () => {
      const port = new URL(base).port;
      return [`127.0.0.1:${port}`, `localhost:${port}`];
    },
    loopbackOnly: true,
    authContext: () => current,
    authStore: store,
  });
  const server = http.createServer((req, res) => { void handler(req, res); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); }));

  const listed = await mcpPost(`${base}/mcp`, rpc(1, 'tools/list'));
  assert.equal(listed.status, 200);
  const names = ((listed.data?.result as { tools?: { name: string }[] } | undefined)?.tools ?? []).map(tool => tool.name);
  assert.deepEqual(names, ['dreammate_search_tools']);

  const denied = await mcpPost(`${base}/mcp`, rpc(2, 'tools/call', { name: 'dreammate_invoke', arguments: { service_id: 'svc', method: 'get' } }));
  assert.equal(denied.status, 200);
  const result = denied.data?.result as { isError?: boolean; structuredContent?: Record<string, unknown> };
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent?.error_code, 'SCOPE_DENIED');

  const allowedCall = await mcpPost(`${base}/mcp`, rpc(3, 'tools/call', { name: 'dreammate_search_tools', arguments: { query: 'x' } }));
  assert.equal(allowedCall.status, 200);

  const events = store.queryAuditEvents({ limit: 100 });
  assert.ok(events.some(event => event.event === 'mcp_tool_call' && event.tool === 'dreammate_invoke'
    && event.decision === 'deny' && event.denyReason === 'SCOPE_DENIED' && event.transport === 'mcp-http'));
  assert.ok(events.some(event => event.event === 'mcp_tool_call' && event.tool === 'dreammate_search_tools' && event.decision === 'allow'));

  // authContext 解析器为 undefined 的请求不再有 Scope 上下文（旧入口语义）。
  current = undefined;
  const unfiltered = await mcpPost(`${base}/mcp`, rpc(4, 'tools/list'));
  assert.equal(unfiltered.status, 200);
  assert.ok(((unfiltered.data?.result as { tools?: { name: string }[] }).tools ?? []).length > 1);
});

// ---------------------------------------------------------------------------
// 本机回环内部调用衔接 + 远端不透传
// ---------------------------------------------------------------------------

test('POST /mcp strict 下内部回环调用（/services 等）自动携带同一 Bearer Token 与 trace 头', async t => {
  const env = await setupAgent(t, 'strict');
  env.registry.register({
    id: 'svc', name: 'Svc', methods: { get: { description: 'read', parameters: { type: 'object' } } },
  });
  const issued = env.store.issueToken({
    tokenType: 'session', claims: { sessionId: 'sess-loop' },
    scope: {
      profile: 'restricted', allowedNodes: ['localhost'], allowedServices: ['svc'], allowedMethods: ['svc:get'],
      allowedMcpTools: ['dreammate_list_services', 'dreammate_search_tools'],
    },
  });
  // 若没有内部回环 Token 透传，strict 下 GET /services 会 401，这里就不会有结果。
  const listed = await mcpPost(`${env.base}/mcp`,
    rpc(1, 'tools/call', { name: 'dreammate_list_services', arguments: {} }), issued.token);
  assert.equal(listed.status, 200);
  const result = listed.data?.result as { isError?: boolean; structuredContent?: { services?: { service_id: string }[] } };
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.deepEqual((result.structuredContent?.services ?? []).map(service => service.service_id), ['svc']);

  const searched = await mcpPost(`${env.base}/mcp`,
    rpc(2, 'tools/call', { name: 'dreammate_search_tools', arguments: { query: 'read' } }), issued.token);
  assert.equal(searched.status, 200);
  assert.equal((searched.data?.result as { isError?: boolean }).isError, undefined);
});

test('调用远端节点绝不透传本机 dms_ 原文，只带 X-DreamMate-Trace-Id 与只读审计头', async t => {
  const env = await setupAgent(t, 'strict');
  const seen: http.IncomingHttpHeaders[] = [];
  const remote = http.createServer((req, res) => {
    void (async () => {
      for await (const _chunk of req) { /* drain */ }
      seen.push(req.headers);
      if (req.url === '/services') {
        const payload = JSON.stringify({
          node: 'remote-node',
          services: [{
            id: 'remote-svc', name: 'Remote', kind: 'generic',
            methods: { probe: { description: 'probe remote', parameters: { type: 'object' } } },
            liveness: 'up', failures: 0, registeredAt: new Date().toISOString(),
          }],
        });
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(payload);
        return;
      }
      res.writeHead(404); res.end('{}');
    })();
  });
  await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
  const remoteUrl = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`;
  t.after(() => new Promise<void>(resolve => { remote.close(() => resolve()); remote.closeAllConnections(); }));

  const issued = env.store.issueToken({
    tokenType: 'session', claims: { sessionId: 'sess-remote', roleId: 'role-remote', lockedTraceId: 'trace-mcp-1' },
    scope: {
      profile: 'restricted', allowedNodes: ['remote-node'], allowedServices: ['remote-svc'],
      allowedMethods: ['remote-svc:probe'],
      allowedMcpTools: ['dreammate_search_tools'],
    },
  });
  const response = await mcpPost(`${env.base}/mcp`,
    rpc(1, 'tools/call', { name: 'dreammate_search_tools', arguments: { query: 'probe', node: remoteUrl } }),
    issued.token);
  assert.equal(response.status, 200);
  assert.equal((response.data?.result as { isError?: boolean }).isError, undefined, JSON.stringify(response.data));
  assert.ok(seen.length > 0);
  for (const headers of seen) {
    assert.equal(headers.authorization, undefined, '远端绝不能收到本机 dms_ 原文');
    assert.equal(headers['x-dreammate-trace-id'], 'trace-mcp-1');
    assert.equal(headers['x-dreammate-caller-session'], 'sess-remote');
    assert.equal(headers['x-dreammate-caller-role'], 'role-remote');
    assert.equal(JSON.stringify(headers).includes(issued.token), false);
  }
});

// ---------------------------------------------------------------------------
// Skill 三级可见域 + project_root 跨项目隔离
// ---------------------------------------------------------------------------

type SkillMeta = {
  id: string; source_id: string; name: string; description: string; revision: string;
  visibilityScope: 'project'; project_root: string; tags: string[];
};

async function skillEnv(t: TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-skill-'));
  const projA = path.join(root, 'proj-a');
  const projB = path.join(root, 'proj-b');
  fs.mkdirSync(path.join(projA, '.agents', 'skills', 'alpha-skill'), { recursive: true });
  fs.mkdirSync(path.join(projB, '.agents', 'skills', 'beta-skill'), { recursive: true });
  const alpha: SkillMeta = {
    id: 'skills-proj-a:alpha', source_id: 'skills-proj-a', name: 'alpha-skill',
    description: 'alpha-skill project workflow', revision: createHash('sha256').update('alpha-skill').digest('hex'),
    visibilityScope: 'project', project_root: fs.realpathSync(projA), tags: ['backend'],
  };
  const beta: SkillMeta = {
    id: 'skills-proj-b:beta', source_id: 'skills-proj-b', name: 'beta-skill',
    description: 'beta-skill project workflow', revision: createHash('sha256').update('beta-skill').digest('hex'),
    visibilityScope: 'project', project_root: fs.realpathSync(projB), tags: ['backend'],
  };
  const all = [alpha, beta];
  // 一个最小化的 dreammate.skills.v1 provider（只实现 catalog / read）。
  const provider = http.createServer((req, res) => {
    void (async () => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      let payload: { method?: string; params?: Record<string, unknown> } = {};
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* ignore */ }
      let status = 200;
      let body: unknown = { error: 'unknown method' };
      if (payload.method === 'catalog') {
        const limit = Number(payload.params?.limit ?? 200);
        const offset = Number(payload.params?.offset ?? 0);
        const skills = all.slice(offset, offset + limit);
        body = { skills, diagnostics: [], total: all.length, has_more: offset + skills.length < all.length, next_offset: null };
      } else if (payload.method === 'read') {
        const skill = all.find(candidate => candidate.id === String(payload.params?.skill_id ?? ''));
        if (!skill) { status = 404; body = { error: 'skill not found' }; }
        else {
          body = { ...skill, resource: 'SKILL.md', content: `# ${skill.name}`, encoding: 'utf8',
            resources: [{ path: 'SKILL.md', bytes: 12 }] };
        }
      } else status = 404;
      const text = JSON.stringify(body);
      res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
      res.end(text);
    })();
  });
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve));
  const providerPort = (provider.address() as AddressInfo).port;
  t.after(() => new Promise<void>(resolve => { provider.close(() => resolve()); provider.closeAllConnections(); }));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const env = await setupAgent(t, 'strict');
  env.registry.register({
    id: 'dreammate-skill-manager', name: 'Skill Provider', port: providerPort, execution: 'http',
    metadata: { skill_provider: { protocol: 'dreammate.skills.v1' } },
  });
  const scope: TokenScope = {
    profile: 'restricted', allowedNodes: ['localhost'],
    allowedMcpTools: ['dreammate_search_skills', 'dreammate_read_skill'],
    skillScope: { allowedScopes: ['project'], allowedProjectRoots: [alpha.project_root!], hintSkillIds: [beta.id] },
  };
  const issued = env.store.issueToken({ tokenType: 'session', claims: { sessionId: 'sess-skill' }, scope });
  return { ...env, alpha, beta, token: issued.token, jti: issued.jti, scope };
}

test('project_root 跨项目 Skill 隔离：项目 A Token 搜不到也读不到项目 B 的 project Skill（HTTP + MCP）', async t => {
  const env = await skillEnv(t);

  // GET /skills 只返回 project_root 在白名单内的项目 A Skill。
  const catalog = await fetch(`${env.base}/skills?limit=200`, { headers: { authorization: `Bearer ${env.token}` } });
  assert.equal(catalog.status, 200);
  const body = await catalog.json() as { skills: { id: string; name: string }[]; total: number };
  assert.deepEqual(body.skills.map(skill => skill.name), ['alpha-skill']);
  assert.equal(body.total, 1);

  // 直接 GET /skills/:id 读项目 B → SCOPE_DENIED。
  const readB = await fetch(`${env.base}/skills/${encodeURIComponent(env.beta.id)}?revision=${env.beta.revision}`, {
    headers: { authorization: `Bearer ${env.token}` },
  });
  assert.equal(readB.status, 403);
  assert.equal((await readB.json() as { error_code: string }).error_code, 'SCOPE_DENIED');
  const readA = await fetch(`${env.base}/skills/${encodeURIComponent(env.alpha.id)}?revision=${env.alpha.revision}`, {
    headers: { authorization: `Bearer ${env.token}` },
  });
  assert.equal(readA.status, 200);

  // dreammate_search_skills：hintSkillIds 指向 B 也绝不突破硬边界。
  const ctx: AuthContext = { record: env.store.getToken(env.store.listTokens()[0]!.jti)!, scope: env.scope, traceId: 't-skill',
    traceOverrideIgnored: false, authMode: 'strict', transport: 'mcp-http', token: env.token, kind: 'token' };
  const found = await callDreammateTool('dreammate_search_skills', { query: 'project workflow' }, { agentUrl: env.base, authContext: ctx });
  const foundData = found.structuredContent as { results?: { name: string }[] };
  assert.equal(found.isError, undefined, JSON.stringify(foundData));
  assert.deepEqual((foundData.results ?? []).map(skill => skill.name), ['alpha-skill']);

  // 直接 dreammate_read_skill 传 B 的 skill_id + revision：必须先查目录元数据 → SCOPE_DENIED。
  const readByMcp = await callDreammateTool('dreammate_read_skill', {
    skill_id: env.beta.id, revision: env.beta.revision,
  }, { agentUrl: env.base, authContext: ctx });
  assert.equal(readByMcp.isError, true);
  assert.equal((readByMcp.structuredContent as { error_code?: string }).error_code, 'SCOPE_DENIED');

  const readAByMcp = await callDreammateTool('dreammate_read_skill', {
    skill_id: env.alpha.id, revision: env.alpha.revision,
  }, { agentUrl: env.base, authContext: ctx });
  assert.equal(readAByMcp.isError, undefined, JSON.stringify(readAByMcp.structuredContent));
});

test('热 updateScope 切换 allowedProjectRoots 立即生效（A → B）', async t => {
  const env = await skillEnv(t);
  const before = await fetch(`${env.base}/skills?limit=200`, { headers: { authorization: `Bearer ${env.token}` } });
  const beforeBody = await before.json() as { skills: { name: string }[] };
  assert.deepEqual(beforeBody.skills.map(skill => skill.name), ['alpha-skill']);

  env.store.updateScope(env.jti, {
    profile: 'restricted', allowedNodes: ['localhost'],
    allowedMcpTools: ['dreammate_search_skills', 'dreammate_read_skill'],
    skillScope: { allowedScopes: ['project'], allowedProjectRoots: [env.beta.project_root!] },
  });

  const after = await fetch(`${env.base}/skills?limit=200`, { headers: { authorization: `Bearer ${env.token}` } });
  const afterBody = await after.json() as { skills: { name: string }[] };
  assert.deepEqual(afterBody.skills.map(skill => skill.name), ['beta-skill']);

  const readA = await fetch(`${env.base}/skills/${encodeURIComponent(env.alpha.id)}?revision=${env.alpha.revision}`, {
    headers: { authorization: `Bearer ${env.token}` },
  });
  assert.equal(readA.status, 403);
  const readB = await fetch(`${env.base}/skills/${encodeURIComponent(env.beta.id)}?revision=${env.beta.revision}`, {
    headers: { authorization: `Bearer ${env.token}` },
  });
  assert.equal(readB.status, 200);
});
