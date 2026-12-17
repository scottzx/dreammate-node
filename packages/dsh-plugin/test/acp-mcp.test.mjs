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
  await plugin.apply(ctxBefore, { serviceUrl: gateway.url, serviceMode: 'external' });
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
