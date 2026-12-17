import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as plugin from '../src/index.js';
import { endpoint } from './helpers.mjs';
import { startAuthHarness } from './auth-test-harness.mjs';
import { buildLazySessionScope, taskTokenCacheKey } from '../src/session-auth.js';

function cordisContext(initialServices = {}) {
  const disposers = [];
  const tools = new Map();
  const services = new Map(Object.entries(initialServices));
  const injectors = [];

  function runInjector(entry) {
    if (entry.active) return;
    if (!entry.deps.every(dep => services.has(dep))) return;
    const childDisposers = [];
    const childCtx = {
      effect(body) {
        const dispose = body();
        if (typeof dispose === 'function') childDisposers.push(dispose);
      },
    };
    for (const dep of entry.deps) childCtx[dep] = services.get(dep);
    entry.active = {
      dispose() {
        for (const dispose of childDisposers.reverse()) dispose();
      },
    };
    entry.callback(childCtx);
  }

  function provide(serviceName, value) {
    services.set(serviceName, value);
    for (const entry of injectors) runInjector(entry);
    return () => {
      services.delete(serviceName);
      for (const entry of injectors) {
        if (entry.deps.includes(serviceName) && entry.active) {
          entry.active.dispose();
          entry.active = null;
        }
      }
    };
  }

  return {
    definitions: tools,
    getService(serviceName) { return services.get(serviceName); },
    tools: {
      register(tool) {
        tools.set(tool.name, tool);
        return () => tools.delete(tool.name);
      },
    },
    inject(deps, callback) {
      const entry = { deps, callback, active: null };
      injectors.push(entry);
      runInjector(entry);
      disposers.push(() => {
        if (entry.active) {
          entry.active.dispose();
          entry.active = null;
        }
      });
    },
    async effect(body) {
      const dispose = await body();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    provide,
    async dispose() {
      for (const dispose of disposers.reverse()) await dispose();
    },
  };
}

function createRegistry() {
  const providers = new Map();
  let disposedCount = 0;
  return {
    providers,
    get disposedCount() { return disposedCount; },
    register(provider) {
      providers.set(provider.id, provider);
      let removed = false;
      return () => {
        if (removed) return;
        removed = true;
        disposedCount++;
        if (providers.get(provider.id) === provider) providers.delete(provider.id);
      };
    },
  };
}

test('buildAcpMcpServer returns ACP v1 McpServerStdio without type field', () => {
  const spec = plugin.buildAcpMcpServer({ serviceUrl: 'http://127.0.0.1:36908' });
  assert.equal(typeof spec.then, 'undefined', '无 context 的 buildAcpMcpServer 必须保持同步返回');
  assert.equal(spec.name, 'dreammate-node');
  assert.equal('type' in spec, false, 'McpServerStdio must omit type for claude-agent-acp compatibility');
  assert.equal(spec.command, process.execPath);
  assert.equal(spec.args.length, 3);
  assert.ok(path.isAbsolute(spec.args[0]));
  assert.equal(path.basename(spec.args[0]), 'acp-mcp-stdio.js');
  assert.deepEqual(spec.args.slice(1), ['--agent', 'http://127.0.0.1:36908']);
  assert.deepEqual(spec.env, [
    { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
    { name: 'DREAMMATE_EXPOSE_ACCESS_CONTROL', value: '0' },
  ]);
});

test('buildAcpMcpServer emits a zero-subprocess HTTP descriptor only when explicitly enabled on loopback', () => {
  const httpSpec = plugin.buildAcpMcpServer({
    serviceUrl: 'http://127.0.0.1:36908', acpMcpTransport: 'http',
  });
  assert.deepEqual(httpSpec, {
    type: 'http', name: 'dreammate-node', url: 'http://127.0.0.1:36908/mcp', headers: [],
  });

  // A remote gateway cannot serve the loopback-only route; keep the stdio bridge.
  const remote = plugin.buildAcpMcpServer({
    serviceUrl: 'https://dreammate.example', acpMcpTransport: 'http',
  });
  assert.equal('type' in remote, false);
  assert.deepEqual(remote.args.slice(1), ['--agent', 'https://dreammate.example']);
});

test('registers into oneagentsAcpMcp regardless of load order and cleans up on reload/dispose', async t => {
  const gateway = await endpoint(t, (req, res) => {
    if (req.url === '/health') res.end(JSON.stringify({ service: 'node-agent', status: 'ok' }));
    else res.end(JSON.stringify({ node: 'fixture', services: [] }));
  });

  // Case 1: oneagentsAcpMcp loads BEFORE dreammate-node
  const registryBefore = createRegistry();
  const ctxBefore = cordisContext({ oneagentsAcpMcp: registryBefore });
  t.after(() => ctxBefore.dispose());
  // 隔离本机可能正在监听的 :36910：此用例只验证 registry 注册，控制面不可用时应保持无凭据描述符。
  await plugin.apply(ctxBefore, {
    serviceUrl: gateway.url, serviceMode: 'external',
    accessUrl: 'http://127.0.0.1:1', issuerToken: 'dmi_test_unused', sessionTokenCachePath: false,
  });
  assert.equal(registryBefore.providers.size, 1);
  const provider = registryBefore.providers.get('dreammate-node');
  const first = await provider.resolve({ sessionId: 's1', agent: 'agy2', cwd: '/tmp', lifecycle: 'new' });
  const second = await provider.resolve({ sessionId: 's2', agent: 'codex', cwd: '/tmp', lifecycle: 'restore' });
  assert.deepEqual(first, second);
  assert.notEqual(first, second, 'resolve must return a defensive copy');
  assert.equal(first.args[2], gateway.url);
  await ctxBefore.dispose();
  assert.equal(registryBefore.providers.size, 0);
  assert.equal(registryBefore.disposedCount, 1);

  // Case 2: dreammate-node loads BEFORE oneagentsAcpMcp, then 1ACP unloads and reloads
  const ctxAfter = cordisContext();
  t.after(() => ctxAfter.dispose());
  await plugin.apply(ctxAfter, { serviceUrl: gateway.url, serviceMode: 'external' });
  assert.equal(ctxAfter.definitions.size, plugin.DSH_TOOLS.length);

  const registry1 = createRegistry();
  const remove1 = ctxAfter.provide('oneagentsAcpMcp', registry1);
  assert.equal(registry1.providers.size, 1);
  remove1();
  assert.equal(registry1.providers.size, 0);
  assert.equal(registry1.disposedCount, 1);

  const registry2 = createRegistry();
  ctxAfter.provide('oneagentsAcpMcp', registry2);
  assert.equal(registry2.providers.size, 1);
  await ctxAfter.dispose();
  assert.equal(registry2.providers.size, 0);
  assert.equal(registry2.disposedCount, 1);
});

test('acp-mcp-stdio serves progressive discovery tools, hides dreammate_access, and ignores isolated HOME mcp-client.json', { timeout: 20000 }, async t => {
  const gateway = await endpoint(t, (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') res.end(JSON.stringify({ service: 'node-agent', status: 'ok' }));
    else if (req.url === '/services') {
      res.end(JSON.stringify({
        node: 'fixture',
        services: [{ id: 'demo-svc', name: 'Demo', methods: { ping: { description: 'ping demo' } } }],
      }));
    } else res.end(JSON.stringify({}));
  });

  // Plant a broken private mcp-client.json under an isolated HOME to prove mcpConfig:'none' ignores it.
  const isolatedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-acp-home-'));
  t.after(() => fs.rmSync(isolatedHome, { recursive: true, force: true }));
  fs.mkdirSync(path.join(isolatedHome, '.1agents'), { recursive: true });
  fs.writeFileSync(path.join(isolatedHome, '.1agents', 'mcp-client.json'), '{broken-json', { mode: 0o600 });

  const spec = plugin.buildAcpMcpServer({ serviceUrl: gateway.url });
  const env = { ...process.env, HOME: isolatedHome };
  for (const item of spec.env) env[item.name] = item.value;

  const transport = new StdioClientTransport({
    command: spec.command,
    args: spec.args,
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'acp-mcp-test', version: '1.0.0' });
  await client.connect(transport);
  t.after(() => client.close());

  const listed = await client.listTools();
  const names = listed.tools.map(tool => tool.name);
  assert.ok(names.includes('dreammate_search_tools'));
  assert.ok(names.includes('dreammate_inspect'));
  assert.ok(names.includes('dreammate_invoke'));
  assert.equal(names.includes('dreammate_access'), false, 'dreammate_access must never be exposed in DSH ACP sessions');

  const denied = await client.callTool({ name: 'dreammate_access', arguments: { action: 'status' } });
  assert.equal(denied.isError, true);

  const services = await client.callTool({ name: 'dreammate_list_services', arguments: {} });
  assert.notEqual(services.isError, true);
  assert.match(services.content[0].text, /demo-svc/);
});

test('acp-mcp-stdio exits cleanly with code 0 on stdin EOF and SIGTERM', { timeout: 20000 }, async t => {
  const gateway = await endpoint(t, (_req, res) => res.end(JSON.stringify({ service: 'node-agent', status: 'ok' })));
  const spec = plugin.buildAcpMcpServer({ serviceUrl: gateway.url });
  const env = { ...process.env };
  for (const item of spec.env) env[item.name] = item.value;

  // 1. stdin EOF clean exit
  const eofChild = spawn(spec.command, spec.args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (eofChild.exitCode === null) eofChild.kill('SIGKILL'); });
  eofChild.stdin.end();
  const [eofCode, eofSignal] = await once(eofChild, 'exit');
  assert.equal(eofCode, 0);
  assert.equal(eofSignal, null);

  // 2. SIGTERM clean exit
  const termChild = spawn(spec.command, spec.args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (termChild.exitCode === null) termChild.kill('SIGKILL'); });
  // Wait briefly for signal handlers to install before sending SIGTERM.
  await new Promise(resolve => setTimeout(resolve, 400));
  termChild.kill('SIGTERM');
  const [termCode, termSignal] = await once(termChild, 'exit');
  assert.equal(termCode, 0);
  assert.equal(termSignal, null);
});

test('oneagentsAcpMcp.resolve(context) 为 L3 jobId 签发 dmt_：read-only 硬锁 readOnly:true，HTTP 注入 Authorization header', async t => {
  const h = await startAuthHarness(t);
  const registry = createRegistry();
  const ctx = cordisContext({ oneagentsAcpMcp: registry });
  t.after(() => ctx.dispose());
  await plugin.apply(ctx, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken,
    serviceMode: 'external', acpMcpTransport: 'http', sessionTokenCachePath: h.tokenCachePath,
  });

  const provider = registry.providers.get('dreammate-node');
  const descriptor = await provider.resolve({
    sessionId: 'acp-worker-session', agent: 'codex', cwd: '/tmp/acp-worker', lifecycle: 'new',
    execution: {
      originSessionId: 'origin-session', jobId: 'job-acp-1', attemptId: 'attempt-acp-1',
      traceId: 'trace-acp-1', roleLayer: 'L3', roleId: 'worker-1', sandboxMode: 'read-only',
      projectRoot: '/tmp/acp-worker',
      // execution.scope 试图把 readOnly 放宽为 false —— 必须被 read-only 沙箱硬锁覆盖
      scope: { profile: 'restricted', allowedServices: ['*'], allowedMethods: ['*'], readOnly: false },
    },
  });

  assert.equal(descriptor.type, 'http');
  assert.equal(descriptor.url, `${h.dataUrl}/mcp`);
  assert.equal(descriptor.headers.length, 1);
  assert.equal(descriptor.headers[0].name, 'Authorization');
  assert.match(descriptor.headers[0].value, /^Bearer dmt_/);
  const token = descriptor.headers[0].value.replace(/^Bearer /, '');

  const tasks = h.store.listTokens({ tokenType: 'task', jobId: 'job-acp-1' });
  assert.equal(tasks.length, 1, 'L3 jobId 必须签发 dmt_');
  assert.equal(tasks[0].claims.sessionId, 'acp-worker-session');
  assert.equal(tasks[0].claims.originSessionId, 'origin-session');
  assert.equal(tasks[0].claims.attemptId, 'attempt-acp-1');
  assert.equal(tasks[0].claims.lockedTraceId, 'trace-acp-1');
  assert.equal(tasks[0].claims.roleId, 'worker-1');
  assert.equal(tasks[0].claims.roleLayer, 'L3');
  assert.equal(tasks[0].claims.projectRoot, '/tmp/acp-worker');
  assert.equal(tasks[0].scope.readOnly, true, 'sandboxMode read-only 必须硬锁 readOnly:true，不可被 execution.scope 放宽');
  assert.equal(h.store.verifyDataToken(token).ok, true);
});

test('oneagentsAcpMcp.resolve(context)：stdio 注入 DREAMMATE_MCP_TOKEN；无 execution 的 L2 会话签发/复用 dms_', async t => {
  const h = await startAuthHarness(t);
  const registry = createRegistry();
  const ctx = cordisContext({ oneagentsAcpMcp: registry });
  t.after(() => ctx.dispose());
  await plugin.apply(ctx, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
    sessionTokenCachePath: h.tokenCachePath,
  });
  const provider = registry.providers.get('dreammate-node');

  // L3 jobId → stdio env 注入 DREAMMATE_MCP_TOKEN；未传 execution.scope → 默认安全 Scope 带 deniedMethods
  const taskDescriptor = await provider.resolve({
    sessionId: 'acp-stdio-session', agent: 'codex', cwd: '/tmp/acp-stdio', lifecycle: 'new',
    execution: { jobId: 'job-stdio-1', attemptId: 'att-stdio-1', traceId: 'trace-stdio-1' },
  });
  assert.equal('type' in taskDescriptor, false, 'stdio descriptor must omit type');
  const taskEnv = taskDescriptor.env.find(item => item.name === 'DREAMMATE_MCP_TOKEN');
  assert.ok(taskEnv);
  assert.match(taskEnv.value, /^dmt_/);
  const taskRecord = h.store.listTokens({ tokenType: 'task', jobId: 'job-stdio-1' })[0];
  assert.equal(taskRecord.scope.profile, 'restricted');
  assert.deepEqual([...taskRecord.scope.deniedMethods].sort(),
    ['a2a-gateway:execution_submit', 'a2a-gateway:remote_agent_spawn']);
  assert.equal(taskRecord.claims.roleLayer, 'L3');
  assert.equal(taskRecord.claims.lockedTraceId, 'trace-stdio-1');

  // 无 execution 的 L1/L2 外部 ACP 会话 → ensureSessionToken 签发 dms_（roleLayer L2），再次 resolve 复用同一 jti
  const acpContext = { sessionId: 'acp-session-l2', agent: 'claude', cwd: '/tmp/acp-l2', lifecycle: 'new' };
  const first = await provider.resolve(acpContext);
  const firstEnv = first.env.find(item => item.name === 'DREAMMATE_MCP_TOKEN');
  assert.ok(firstEnv);
  assert.match(firstEnv.value, /^dms_/);
  const sessions = h.store.listTokens({ tokenType: 'session', sessionId: 'acp-session-l2' });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].claims.roleLayer, 'L2');
  assert.deepEqual(sessions[0].scope.skillScope.allowedProjectRoots, ['/tmp/acp-l2']);
  assert.ok(sessions[0].scope.deniedMethods.includes('a2a-gateway:execution_submit'));

  const second = await provider.resolve(acpContext);
  assert.equal(second.env.find(item => item.name === 'DREAMMATE_MCP_TOKEN').value, firstEnv.value);
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'acp-session-l2' }).length, 1);
});

test('M9: 远端 serviceUrl 不签发也不附带本地 dms_/dmt_ Token（buildAcpMcpServer / registerAcpMcp resolve）', async t => {
  const h = await startAuthHarness(t);
  let called = 0;
  const fakeAuth = {
    async resolveForAcpContext() {
      called += 1;
      return { token: 'dms_should_never_be_attached', jti: 'tok_fake', tokenType: 'session' };
    },
  };
  const direct = await plugin.buildAcpMcpServer(
    { serviceUrl: 'https://dreammate.example', acpMcpTransport: 'http' }, undefined,
    { sessionId: 'remote-direct', cwd: '/tmp' }, fakeAuth,
  );
  assert.equal('type' in direct, false, '远端 serviceUrl 保持 stdio 基础描述符');
  assert.equal(JSON.stringify(direct).includes('dms_should_never_be_attached'), false);
  assert.equal(called, 0, '远端 serviceUrl 不得调用 resolveForAcpContext 签发本地 Token');

  const registry = createRegistry();
  const ctx = cordisContext({ oneagentsAcpMcp: registry });
  t.after(() => ctx.dispose());
  plugin.registerAcpMcp(ctx, {
    serviceUrl: 'https://dreammate.example', accessUrl: h.controlUrl, issuerToken: h.issuerToken,
    sessionTokenCachePath: h.tokenCachePath,
  });
  const provider = registry.providers.get('dreammate-node');
  const desc = await provider.resolve({ sessionId: 'remote-acp-session', agent: 'codex', cwd: '/tmp', lifecycle: 'new' });
  const serialized = JSON.stringify(desc);
  assert.equal(serialized.includes('DREAMMATE_MCP_TOKEN'), false);
  assert.equal(serialized.includes('Authorization'), false);
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'remote-acp-session' }).length, 0,
    '远端 serviceUrl 不得签发 dms_');

  const taskDesc = await provider.resolve({
    sessionId: 'remote-acp-session', agent: 'codex', cwd: '/tmp', lifecycle: 'new',
    execution: { jobId: 'remote-job', attemptId: 'a', traceId: 't', roleLayer: 'L3' },
  });
  assert.equal(JSON.stringify(taskDesc).includes('DREAMMATE_MCP_TOKEN'), false);
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'remote-job' }).length, 0,
    '远端 serviceUrl 不得签发 dmt_');
});

test('M9: acp-mcp-stdio 仅当 parsed.hostname 为回环地址才透传 DREAMMATE_MCP_TOKEN', { timeout: 20000 }, async t => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, authorization: req.headers.authorization ?? null });
    res.setHeader('content-type', 'application/json');
    if (req.url === '/health') res.end(JSON.stringify({ service: 'node-agent', status: 'ok' }));
    else if (req.url === '/services') {
      res.end(JSON.stringify({ node: 'fixture', services: [{ id: 'demo-svc', name: 'Demo', methods: { ping: { description: 'ping' } } }] }));
    } else res.end(JSON.stringify({}));
  });
  await new Promise(resolve => server.listen(0, '0.0.0.0', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const port = server.address().port;

  async function probe(host) {
    const spec = plugin.buildAcpMcpServer({ serviceUrl: `http://${host}:${port}` });
    const env = { ...process.env, DREAMMATE_MCP_TOKEN: 'dms_local_only_token' };
    for (const item of spec.env) env[item.name] = item.value;
    const transport = new StdioClientTransport({ command: spec.command, args: spec.args, env, stderr: 'pipe' });
    const client = new Client({ name: 'acp-mcp-m9', version: '1.0.0' });
    await client.connect(transport);
    try {
      await client.listTools();
      await client.callTool({ name: 'dreammate_list_services', arguments: {} });
    } finally {
      await client.close();
    }
  }

  requests.length = 0;
  await probe('127.0.0.1');
  assert.ok(requests.length > 0);
  assert.ok(requests.some(item => item.authorization === 'Bearer dms_local_only_token'),
    '回环 hostname 才允许把 DREAMMATE_MCP_TOKEN 透传给本地请求');

  requests.length = 0;
  await probe('localhost.');
  assert.ok(requests.length > 0, '非回环 hostname 仍可正常请求，但不得带本地 Token');
  assert.equal(requests.some(item => item.authorization !== null), false,
    '非回环 hostname 绝不透传 DREAMMATE_MCP_TOKEN');
});

test('DSH standard L3：executionForSession 命中只读 execution → execute 自动签发 dmt_，只读成功、写工具/黑名单 SCOPE_DENIED、audit 精确归因', async t => {
  const h = await startAuthHarness(t);
  const executions = new Map([
    ['std-l3-worker', {
      originSessionId: 'std-origin-session', jobId: 'job-std-l3-1', attemptId: 'attempt-std-l3-1',
      traceId: 'trace-std-l3', roleLayer: 'L3', roleId: 'worker-backend',
      sandboxMode: 'read-only', projectRoot: '/tmp/std-l3-project',
    }],
  ]);
  const registry = createRegistry();
  const seenSessions = [];
  registry.executionForSession = (sessionId) => {
    seenSessions.push(sessionId);
    return executions.get(sessionId);
  };
  // 1ACP 服务在 dreammate-node 之后才提供：可选接缝不能是启动前提。
  const ctx = cordisContext();
  t.after(() => ctx.dispose());
  await plugin.apply(ctx, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
    sessionTokenCachePath: h.tokenCachePath,
  });
  ctx.provide('oneagentsAcpMcp', registry);

  const list = ctx.definitions.get('dreammate_list_services');
  const invoke = ctx.definitions.get('dreammate_invoke');
  const manage = ctx.definitions.get('dreammate_manage_service');
  assert.ok(list && invoke && manage);
  const exec = {
    agent: { id: 'std-l3-worker', session: { header: { cwd: '/tmp/std-l3-cwd', parentSession: 'std-header-parent' } } },
    // exec.traceId 与 execution.traceId 不同：dmt_ 必须锁定 execution.traceId 并以此归因。
    traceId: 'trace-from-exec-must-not-win',
    signal: new AbortController().signal,
  };

  const first = await list.execute({}, exec);
  assert.notEqual(first.isError, true, '只读工具应成功');
  assert.deepEqual(seenSessions, ['std-l3-worker'], '标准 preset 的 ctx.tools.execute 必须查询 executionForSession');

  const tasks = h.store.listTokens({ tokenType: 'task', jobId: 'job-std-l3-1' });
  assert.equal(tasks.length, 1, 'L3 execution 必须签发一枚 dmt_');
  const record = tasks[0];
  assert.equal(record.tokenType, 'task');
  assert.equal(record.claims.sessionId, 'std-l3-worker');
  assert.equal(record.claims.originSessionId, 'std-origin-session');
  assert.equal(record.claims.jobId, 'job-std-l3-1');
  assert.equal(record.claims.attemptId, 'attempt-std-l3-1');
  assert.equal(record.claims.lockedTraceId, 'trace-std-l3');
  assert.equal(record.claims.roleLayer, 'L3');
  assert.equal(record.claims.roleId, 'worker-backend');
  assert.equal(record.claims.projectRoot, '/tmp/std-l3-project');
  assert.equal(record.scope.readOnly, true, 'readOnly 硬锁必须写入 Token Scope');
  assert.equal(record.scope.profile, 'restricted');
  assert.equal(Object.hasOwn(record.scope, 'allowedMethods'), false, 'readOnly 下必须剥离通配 allowedMethods');
  assert.deepEqual([...record.scope.deniedMethods].sort(),
    ['a2a-gateway:execution_submit', 'a2a-gateway:remote_agent_spawn']);
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'std-l3-worker' }).length, 0,
    '命中 L3 时不得落 L2 dms_');

  // 同一 (sessionId, jobId, attemptId) 多次工具调用复用同一枚 dmt_
  await list.execute({}, exec);
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-std-l3-1' }).length, 1,
    '同一 attempt 的第二次工具调用不得重签');
  assert.equal(ctx.getService('dreammateSessionAuth').taskTokenCache.size, 1);

  // 黑名单方法（default deniedMethods）→ SCOPE_DENIED
  await assert.rejects(
    invoke.execute({ service_id: 'a2a-gateway', method: 'execution_submit', node: 'localhost', params: {} }, exec),
    error => error.code === 'SCOPE_DENIED',
    'a2a-gateway:execution_submit 必须在 SCOPE_DENIED 中拒绝',
  );
  // 非黑名单写工具（readOnly 自动拒绝列表）→ SCOPE_DENIED
  await assert.rejects(
    manage.execute({ service_id: 'demo-svc', action: 'stop', node: 'localhost' }, exec),
    error => error.code === 'SCOPE_DENIED',
    'readOnly 下 dreammate_manage_service 必须被拒绝',
  );

  // audit.jsonl（经 queryAuditEvents 读取同一文件）精确记录 jobId / attemptId / traceId
  const auditEvents = h.store.queryAuditEvents({ jobId: 'job-std-l3-1', limit: 200 });
  assert.ok(auditEvents.length >= 4, '成功与拒绝都应落审计');
  for (const event of auditEvents) {
    assert.equal(event.tokenType, 'task');
    assert.equal(event.attemptId, 'attempt-std-l3-1');
    assert.equal(event.traceId, 'trace-std-l3', 'dmt_ 审计必须使用 lockedTraceId');
    assert.equal(event.roleLayer, 'L3');
  }
  assert.ok(auditEvents.some(event => event.event === 'mcp_tool_call' && event.decision === 'allow'
    && event.tool === 'dreammate_list_services' && event.transport === 'mcp-http'));
  assert.ok(auditEvents.some(event => event.event === 'mcp_tool_call' && event.decision === 'deny'
    && event.tool === 'dreammate_invoke' && event.denyReason === 'SCOPE_DENIED'));
  assert.ok(auditEvents.some(event => event.event === 'mcp_tool_call' && event.decision === 'deny'
    && event.tool === 'dreammate_manage_service' && event.denyReason === 'SCOPE_DENIED'));
  const rawAudit = fs.readFileSync(h.store.auditPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(rawAudit.some(event => event.jobId === 'job-std-l3-1'
    && event.attemptId === 'attempt-std-l3-1' && event.traceId === 'trace-std-l3'),
    'audit.jsonl 原始行必须带精确归因字段');

  // revokeJob（任务终态）→ 立即清缓存并本地封禁，后续 execute 直接 TOKEN_REVOKED 不重签
  const service = ctx.getService('dreammateSessionAuth');
  const revoked = await service.revokeJob('job-std-l3-1', 'completed');
  assert.ok(revoked.revokedCount >= 1);
  assert.equal(service.isJobRevoked('job-std-l3-1'), true);
  assert.equal(service.taskTokenCache.size, 0);
  const auditCount = h.store.queryAuditEvents({ limit: 1000 }).length;
  await assert.rejects(list.execute({}, exec), error => error.code === 'TOKEN_REVOKED');
  assert.equal(h.store.queryAuditEvents({ limit: 1000 }).length, auditCount,
    'revokeJob 本地封禁后不得再打数据面');
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-std-l3-1', includeRevoked: true }).length, 1,
    'revokeJob 后绝不静默重签');
});

test('DSH standard：executionForSession 不存在/无方法/返回 undefined|null|非对象时严格回退 L2 dms_', async t => {
  const h = await startAuthHarness(t);
  assert.deepEqual(plugin.inject, ['tools'], '不得把 oneagentsAcpMcp 加入顶层强制依赖');
  const ctx = cordisContext();
  t.after(() => ctx.dispose());
  await plugin.apply(ctx, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
    sessionTokenCachePath: h.tokenCachePath,
  });
  const list = ctx.definitions.get('dreammate_list_services');
  const makeExec = id => ({
    agent: { id, session: { header: { cwd: `/tmp/${id}` } } },
    signal: new AbortController().signal,
  });
  const assertL2 = async sessionId => {
    const result = await list.execute({}, makeExec(sessionId));
    assert.notEqual(result.isError, true);
    const sessions = h.store.listTokens({ tokenType: 'session', sessionId });
    assert.equal(sessions.length, 1, `${sessionId} 应回退签发一枚 L2 dms_`);
    assert.equal(sessions[0].claims.roleLayer, 'L2');
    assert.equal(h.store.listTokens({ tokenType: 'task', sessionId }).length, 0);
  };

  // 完全没有 oneagentsAcpMcp 服务
  await assertL2('std-fallback-none');

  // 有服务但没有 executionForSession 方法
  const removeNoMethod = ctx.provide('oneagentsAcpMcp', createRegistry());
  await assertL2('std-fallback-no-method');
  removeNoMethod();

  // 有方法但返回 undefined / null / 非对象
  let calls = 0;
  let nextValue;
  const removeValues = ctx.provide('oneagentsAcpMcp', {
    executionForSession() {
      calls += 1;
      return nextValue;
    },
  });
  for (const value of [undefined, null, 'not-an-object', 42]) {
    nextValue = value;
    await assertL2(`std-fallback-value-${String(value)}`);
  }
  assert.equal(calls, 4, '每次 execute 都会查询可选接缝，但返回值不合法时回退 L2');
  removeValues();

  // 卸载后引用释放：不再调用旧 registry，仍回退 L2
  await assertL2('std-fallback-after-remove');
  assert.equal(calls, 4);

  // 重新提供新的 registry 后立即命中 L3（加载顺序无关 + effect 清理后重新跟踪）
  const removeL3 = ctx.provide('oneagentsAcpMcp', {
    executionForSession(sessionId) {
      return sessionId === 'std-fallback-l3-again'
        ? { jobId: 'job-std-fallback-l3', attemptId: 'att-fallback', traceId: 'trace-fallback', sandboxMode: 'read-only' }
        : undefined;
    },
  });
  const l3exec = makeExec('std-fallback-l3-again');
  assert.notEqual((await list.execute({}, l3exec)).isError, true);
  const tasks = h.store.listTokens({ tokenType: 'task', jobId: 'job-std-fallback-l3' });
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].claims.sessionId, 'std-fallback-l3-again');
  assert.equal(tasks[0].scope.readOnly, true);
  removeL3();
});

test('DSH standard L3：数据面 401 TOKEN_REVOKED 清 dmt_ 缓存、按 job 本地封禁且保留 L2 dms_ 映射', async t => {
  const h = await startAuthHarness(t);
  let execution = {
    jobId: 'job-std-revoked', attemptId: 'attempt-std-revoked', traceId: 'trace-std-revoked',
    sandboxMode: 'read-only', projectRoot: '/tmp/std-revoked-project',
  };
  const registry = createRegistry();
  registry.executionForSession = () => execution;
  const ctx = cordisContext({ oneagentsAcpMcp: registry });
  t.after(() => ctx.dispose());
  await plugin.apply(ctx, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
    sessionTokenCachePath: h.tokenCachePath,
  });
  const service = ctx.getService('dreammateSessionAuth');
  const list = ctx.definitions.get('dreammate_list_services');
  const exec = {
    agent: { id: 'std-revoked-worker', session: { header: { cwd: '/tmp/std-revoked-cwd' } } },
    signal: new AbortController().signal,
  };

  // 先在没有 L3 execution 时懒签一枚 L2 dms_，用于验证 task 吊销不会误伤它。
  const savedExecution = execution;
  execution = undefined;
  assert.notEqual((await list.execute({}, exec)).isError, true);
  const sessionToken = h.store.listTokens({ tokenType: 'session', sessionId: 'std-revoked-worker' });
  assert.equal(sessionToken.length, 1);
  assert.equal(service.hasSession('std-revoked-worker'), true);
  const l2Token = service.getCachedSessionToken('std-revoked-worker').token;

  // 命中 L3 execution → 签发并缓存 dmt_
  execution = savedExecution;
  assert.notEqual((await list.execute({}, exec)).isError, true);
  const task = h.store.listTokens({ tokenType: 'task', jobId: 'job-std-revoked' });
  assert.equal(task.length, 1);
  assert.equal(service.taskTokenCache.has(taskTokenCacheKey('std-revoked-worker', 'job-std-revoked', 'attempt-std-revoked')), true);

  // 数据面吊销该 dmt_（不调用本地 revokeJob）：下一次 execute 得到 401 TOKEN_REVOKED
  h.store.revokeToken(task[0].jti, 'job terminal at control plane');
  const auditBefore = h.store.queryAuditEvents({ limit: 1000 }).length;
  await assert.rejects(list.execute({}, exec), error => error.code === 'TOKEN_REVOKED');
  assert.equal(service.isJobRevoked('job-std-revoked'), true, '数据面 TOKEN_REVOKED 必须本地封禁该 jobId');
  assert.equal(service.taskTokenCache.size, 0, '数据面 TOKEN_REVOKED 必须立即清 dmt_ 缓存');
  assert.equal(service.isSessionRevoked('std-revoked-worker'), false, '不得误封禁 sessionId');
  assert.equal(service.hasSession('std-revoked-worker'), true, '同 sessionId 的 L2 dms_ 映射必须保留');
  assert.equal(service.getCachedSessionToken('std-revoked-worker').token, l2Token);
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-std-revoked' }).length, 0);
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'std-revoked-worker' }).length, 1);
  assert.equal(h.store.queryAuditEvents({ limit: 1000 }).length, auditBefore + 1,
    '首次 401 应产生一条数据面 auth_denied 审计');

  // 再调：本地封禁直接 TOKEN_REVOKED，绝不再打数据面、绝不重签
  await assert.rejects(list.execute({}, exec), error => error.code === 'TOKEN_REVOKED');
  assert.equal(h.store.queryAuditEvents({ limit: 1000 }).length, auditBefore + 1,
    '本地封禁后不得产生新的数据面审计');
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-std-revoked', includeRevoked: true }).length, 1,
    '不得静默重新签发 dmt_');

  // L2 映射仍可用（同一枚 dms_，没有被 task 吊销污染）
  const l2 = await service.resolveTokenForDshTool(exec);
  assert.equal(l2.token, l2Token);
});

test('DSH standard：executionForSession 返回无 jobId 的只读 execution → execute 仍走 readOnly 硬锁 dms_', async t => {
  const h = await startAuthHarness(t);
  const registry = createRegistry();
  registry.executionForSession = () => ({
    sandboxMode: 'read-only',
    scope: {
      profile: 'trusted-full', allowedServices: ['*'], allowedMethods: ['*'], readOnly: false,
      allowedMcpTools: ['dreammate_list_services', 'dreammate_manage_service'],
    },
  });
  const ctx = cordisContext({ oneagentsAcpMcp: registry });
  t.after(() => ctx.dispose());
  await plugin.apply(ctx, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
    sessionTokenCachePath: h.tokenCachePath,
  });
  const list = ctx.definitions.get('dreammate_list_services');
  const manage = ctx.definitions.get('dreammate_manage_service');
  const exec = {
    agent: { id: 'std-nojob-readonly', session: { header: { cwd: '/tmp/std-nojob-readonly' } } },
    signal: new AbortController().signal,
  };
  assert.notEqual((await list.execute({}, exec)).isError, true);
  const sessions = h.store.listTokens({ tokenType: 'session', sessionId: 'std-nojob-readonly' });
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0].claims.roleLayer, 'L2');
  assert.equal(sessions[0].scope.readOnly, true, '无 jobId 的 execution 也必须硬锁 readOnly');
  assert.equal(sessions[0].scope.profile, 'restricted');
  assert.equal(Object.hasOwn(sessions[0].scope, 'allowedMethods'), false);
  assert.equal(h.store.listTokens({ tokenType: 'task', sessionId: 'std-nojob-readonly' }).length, 0);
  await assert.rejects(manage.execute({ service_id: 'demo-svc', action: 'stop' }, exec),
    error => error.code === 'SCOPE_DENIED');
});

test('DSH standard L3：CallToolResult.isError 内嵌 TOKEN_REVOKED 按 grant.jobId 清缓存并本地封禁，不误伤 L2', async t => {
  const h = await startAuthHarness(t);
  let calls = 0;
  const server = createServer(async (req, res) => {
    calls += 1;
    for await (const _chunk of req) { /* drain request body */ }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error_code: 'TOKEN_REVOKED', error: 'revoked inline' }) }],
        structuredContent: { error_code: 'TOKEN_REVOKED' },
      },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const serviceUrl = `http://127.0.0.1:${server.address().port}`;

  const registry = createRegistry();
  registry.executionForSession = () => ({
    jobId: 'job-std-iserror', attemptId: 'attempt-std-iserror', traceId: 'trace-std-iserror', sandboxMode: 'read-only',
  });
  const ctx = cordisContext({ oneagentsAcpMcp: registry });
  t.after(() => ctx.dispose());
  await plugin.apply(ctx, {
    serviceUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
    sessionTokenCachePath: h.tokenCachePath,
  });
  const service = ctx.getService('dreammateSessionAuth');
  const list = ctx.definitions.get('dreammate_list_services');
  const exec = {
    agent: { id: 'std-iserror-worker', session: { header: { cwd: '/tmp/std-iserror' } } },
    signal: new AbortController().signal,
  };
  // 预置同 sessionId 的 L2 dms_ 缓存：task 级 isError 不得把它清掉或封禁。
  await service.ensureSessionToken({
    sessionId: 'std-iserror-worker', roleLayer: 'L2', scope: buildLazySessionScope({ cwd: '/tmp/std-iserror' }),
  });
  const l2Token = service.getCachedSessionToken('std-iserror-worker').token;

  await assert.rejects(list.execute({}, exec), error => error.code === 'TOKEN_REVOKED');
  assert.equal(calls, 1);
  assert.equal(service.isJobRevoked('job-std-iserror'), true);
  assert.equal(service.taskTokenCache.size, 0, 'isError 内嵌 TOKEN_REVOKED 必须立即清 dmt_ 缓存');
  assert.equal(service.isSessionRevoked('std-iserror-worker'), false, '不得误封禁 sessionId');
  assert.equal(service.hasSession('std-iserror-worker'), true);
  assert.equal(service.getCachedSessionToken('std-iserror-worker').token, l2Token);
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-std-iserror', includeRevoked: true }).length, 1);

  await assert.rejects(list.execute({}, exec), error => error.code === 'TOKEN_REVOKED');
  assert.equal(calls, 1, '本地封禁后不得再打数据面，也不得留重试竞态窗口');
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-std-iserror', includeRevoked: true }).length, 1,
    '不得静默重新签发 dmt_');
});
