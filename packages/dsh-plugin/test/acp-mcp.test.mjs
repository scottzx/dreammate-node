import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import * as plugin from '../src/index.js';
import { endpoint } from './helpers.mjs';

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
  const first = provider.resolve({ sessionId: 's1', agent: 'agy2', cwd: '/tmp', lifecycle: 'new' });
  const second = provider.resolve({ sessionId: 's2', agent: 'codex', cwd: '/tmp', lifecycle: 'restore' });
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
