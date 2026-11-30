import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cliEntry = fileURLToPath(new URL('../bin/dreammate-node.ts', import.meta.url));

async function withGateway(t: test.TestContext): Promise<string> {
  const server = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/services') {
      res.end(JSON.stringify({ node: 'local', services: [{ id: 'sample', name: 'Sample', methods: { echo: { description: 'echo' } } }] }));
      return;
    }
    res.end(JSON.stringify({ service: 'node-agent', status: 'ok' }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function listToolsOverStdio(args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries({ ...process.env, TSX_DISABLE_CACHE: '1', ...extraEnv })) {
    if (v !== undefined) env[k] = v;
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', 'tsx', cliEntry, ...args],
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'cli-access-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const denied = await client.callTool({ name: 'dreammate_access', arguments: { action: 'status' } });
    return { names: listed.tools.map(tool => tool.name), accessCall: denied };
  } finally {
    await client.close();
  }
}

test('dreammate-node mcp --no-access-control hides and blocks dreammate_access', { timeout: 20_000 }, async t => {
  const agentUrl = await withGateway(t);
  const { names, accessCall } = await listToolsOverStdio(
    ['mcp', '--agent', agentUrl, '--mcp-config', 'none', '--no-access-control'],
    { DREAMMATE_EXPOSE_ACCESS_CONTROL: undefined },
  );
  assert.ok(names.includes('dreammate_search_tools'));
  assert.ok(names.includes('dreammate_invoke'));
  assert.equal(names.includes('dreammate_access'), false);
  assert.equal(accessCall.isError, true);
  assert.match(JSON.stringify(accessCall), /TOOL_NOT_ALLOWED/);
});

test('dreammate-node mcp honors DREAMMATE_EXPOSE_ACCESS_CONTROL=0', { timeout: 20_000 }, async t => {
  const agentUrl = await withGateway(t);
  const { names, accessCall } = await listToolsOverStdio(
    ['mcp', '--agent', agentUrl, '--mcp-config', 'none'],
    { DREAMMATE_EXPOSE_ACCESS_CONTROL: '0' },
  );
  assert.ok(names.includes('dreammate_search_tools'));
  assert.equal(names.includes('dreammate_access'), false);
  assert.equal(accessCall.isError, true);
});

test('dreammate-node mcp keeps dreammate_access enabled by default for local stdio', { timeout: 20_000 }, async t => {
  const agentUrl = await withGateway(t);
  const { names } = await listToolsOverStdio(
    ['mcp', '--agent', agentUrl, '--mcp-config', 'none'],
    { DREAMMATE_EXPOSE_ACCESS_CONTROL: undefined },
  );
  assert.equal(names.includes('dreammate_access'), true);
});
