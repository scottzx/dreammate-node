import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { DEFAULT_DISCOVER_PORTS, parseTailscaleStatus, probeDshPort, probeSuperAgentPort } from '../src/host-switcher-discovery.js';

const SAMPLE = JSON.stringify({
  Self: { DNSName: 'scott-mac.tailfb4720.ts.net.', TailscaleIPs: ['100.88.227.56', 'fd7a::1'], OS: 'macOS', Online: true },
  Peer: {
    a: { DNSName: 'scott-pc-wsl.tailfb4720.ts.net.', TailscaleIPs: ['100.75.225.56', 'fd7a::2'], OS: 'linux', Online: true },
    b: { DNSName: 'phone.tailfb4720.ts.net.', TailscaleIPs: ['100.76.184.7'], OS: 'iOS', Online: false },
    c: { DNSName: 'no-v4.tailfb4720.ts.net.', TailscaleIPs: ['fd7a::3'], OS: 'linux', Online: true },
  },
});

test('parseTailscaleStatus keeps Self and peers with IPv4, dropping IPv6-only nodes', () => {
  const out = parseTailscaleStatus(SAMPLE);
  assert.deepEqual(out.map((n) => n.name), ['scott-mac', 'scott-pc-wsl', 'phone']);
  assert.equal(out[1].ipv4, '100.75.225.56');
  assert.equal(out[1].online, true);
  assert.equal(out[1].os, 'linux');
  assert.equal(out[2].online, false);
  assert.equal(out[0].dnsName, 'scott-mac.tailfb4720.ts.net');
  assert.deepEqual(out[0].source, 'tailnet');
  assert.equal(parseTailscaleStatus('not json').length, 0);
});

test('probeDshPort recognises the DSH 401 fingerprint and rejects other responses', async () => {
  const server = createServer((req, res) => {
    if (req.url === '/') { res.writeHead(401, { 'content-type': 'text/plain' }); res.end('dsh web authentication required; reopen the URL printed by dsh web.'); }
    else { res.writeHead(200); res.end('hello'); }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    assert.equal(await probeDshPort('127.0.0.1', port, 2000), true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  // 端口没人听 → 直接 false（不抛）
  assert.equal(await probeDshPort('127.0.0.1', port, 200), false);
});

test('probeSuperAgentPort recognises /orchestrator/api/state JSON and defaults include 3082', async () => {
  assert.equal(DEFAULT_DISCOVER_PORTS.includes(3082), true);
  const server = createServer((req, res) => {
    if (req.url === '/orchestrator/api/state') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ runtime: 'ready' }));
      return;
    }
    res.writeHead(404);
    res.end('nope');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  try {
    assert.equal(await probeSuperAgentPort('127.0.0.1', port, 2000), true);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  assert.equal(await probeSuperAgentPort('127.0.0.1', port, 200), false);
});
