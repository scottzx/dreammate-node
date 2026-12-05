import assert from 'node:assert/strict';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createMcpHttpHandler } from '../src/mcp-http.js';
import { ServiceRegistry } from '../src/registry.js';
import { createAgent } from '../src/server.js';

async function gateway(t: TestContext) {
  const agent = createAgent({
    registry: new ServiceRegistry({ storagePath: false }),
    mcpSources: { storagePath: false },
    mcpHttp: { agentUrl: 'http://127.0.0.1:36908' },
  });
  await new Promise<void>(resolve => agent.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>(resolve => { agent.server.close(() => resolve()); agent.server.closeAllConnections(); });
    await agent.mcpSources.stop();
  });
  const port = (agent.server.address() as AddressInfo).port;
  return { base: `http://127.0.0.1:${port}`, port };
}

async function rpc(url: string, message: unknown, headers: Record<string, string> = {}) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify(message),
  });
  const text = await response.text();
  return {
    status: response.status,
    session: response.headers.get('mcp-session-id'),
    data: text ? JSON.parse(text) as Record<string, unknown> : undefined,
  };
}

const jsonRpc = (id: number, method: string, params?: unknown) => ({
  jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }),
});

test('daemon exposes a stateless Streamable HTTP MCP route with no extra process', async t => {
  const { base, port } = await gateway(t);
  assert.equal(base, `http://127.0.0.1:${port}`);

  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
  const client = new Client({ name: 'daemon-http-test', version: '1.0.0' });
  await client.connect(transport);
  try {
    const listed = await client.listTools();
    const names = listed.tools.map(tool => tool.name);
    assert.ok(names.includes('dreammate_search_tools'));
    assert.ok(names.includes('dreammate_invoke'));
    assert.equal(names.includes('dreammate_access'), false);
    assert.equal(transport.sessionId, undefined);
  } finally {
    await client.close();
  }
});

test('raw MCP handshake, ping, tool call and unknown method all work without a session id', async t => {
  const { base } = await gateway(t);
  const url = `${base}/mcp`;

  const init = await rpc(url, jsonRpc(1, 'initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'raw-test', version: '1.0.0' },
  }));
  assert.equal(init.status, 200);
  assert.equal(init.session, null);
  assert.equal((init.data?.result as { protocolVersion?: string } | undefined)?.protocolVersion, '2025-06-18');

  const notified = await rpc(url, { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notified.status, 202);

  const ping = await rpc(url, jsonRpc(2, 'ping'));
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.data?.result, {});

  const listed = await rpc(url, jsonRpc(3, 'tools/list'));
  assert.equal(listed.status, 200);
  const tools = (listed.data?.result as { tools?: { name: string }[] } | undefined)?.tools ?? [];
  assert.ok(tools.some(tool => tool.name === 'dreammate_invoke'));
  assert.equal(tools.some(tool => tool.name === 'dreammate_access'), false);

  const denied = await rpc(url, jsonRpc(4, 'tools/call', { name: 'dreammate_access', arguments: { action: 'status' } }));
  assert.equal(denied.status, 200);
  assert.equal((denied.data?.result as { isError?: boolean } | undefined)?.isError, true);

  const unknown = await rpc(url, jsonRpc(5, 'server/discover'));
  assert.equal(unknown.status, 200);
  assert.equal((unknown.data?.error as { code?: number } | undefined)?.code, -32601);
});

test('daemon MCP route rejects browser origins, forwarded requests and rebinding hosts', async t => {
  const { base, port } = await gateway(t);
  const url = `${base}/mcp`;
  const message = jsonRpc(1, 'ping');

  const origin = await rpc(url, message, { origin: 'https://example.com' });
  assert.equal(origin.status, 403);

  const forwarded = await rpc(url, message, { 'x-forwarded-for': '198.51.100.7' });
  assert.equal(forwarded.status, 403);

  const host = await new Promise<number>((resolve, reject) => {
    const payload = JSON.stringify(message);
    const req = http.request(`${base}/mcp`, {
      method: 'POST',
      headers: {
        host: `evil.example:${port}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'content-length': Buffer.byteLength(payload),
      },
    }, res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.on('error', reject);
    req.end(payload);
  });
  assert.equal(host, 403);

  const get = await fetch(url, { headers: { accept: 'text/event-stream' } });
  assert.equal(get.status, 405);
  const other = await fetch(`${base}/other`, { method: 'POST' });
  assert.equal(other.status, 404);
  // The MCP source management route is a different path and stays loopback-only.
  assert.equal((await fetch(`${base}/mcp/sources`)).status, 200);
});

test('handler rejects a non-loopback socket even when called directly', async () => {
  const handler = createMcpHttpHandler({
    mcpOptions: { agentUrl: 'http://127.0.0.1:36908', exposeAccessControl: false },
    allowedHosts: ['127.0.0.1:36908'],
    loopbackOnly: true,
  });
  const req = {
    headers: {}, rawHeaders: [], method: 'POST', url: '/mcp',
    socket: { remoteAddress: '198.51.100.7' },
  } as unknown as IncomingMessage;
  let status = 0;
  const res = {
    headersSent: false,
    writeHead(code: number) { status = code; return this; },
    end() {},
  } as unknown as ServerResponse;
  await handler(req, res);
  assert.equal(status, 403);
});
