import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import {
  CONTROL_PATH,
  PROXY_PREFIX,
  activeDeviceId,
  apply,
  buildBootScript,
  createHostSwitcher,
  injectBootScript,
  isDataPath,
  publicDevice,
  resolveHostSwitcherConfig,
  SHELL_OWNED_STREAMS,
  upstreamTarget,
} from '../src/host-switcher.js';
import { endpoint } from './helpers.mjs';

const config = () => resolveHostSwitcherConfig({
  devices: [
    { id: 'mac', label: 'Mac', local: true, url: 'http://127.0.0.1:3466' },
    { id: 'windows', label: 'Windows', url: 'http://127.0.0.1:3080', token: 'secret-token' },
  ],
});

test('resolves devices, defaults the first local device, and redacts credentials', () => {
  const resolved = resolveHostSwitcherConfig({
    devices: [
      { id: 'a', label: 'A', url: 'http://127.0.0.1:3000/' },
      { id: 'b', label: 'B', url: 'https://example.test/root/', token: 'secret' },
    ],
  });
  assert.equal(resolved.devices[0].local, true);
  assert.equal(resolved.devices[0].url, 'http://127.0.0.1:3000');
  assert.equal(resolved.devices[1].url, 'https://example.test/root');
  assert.deepEqual(publicDevice(resolved.devices[1]), { id: 'b', label: 'B', local: false });
  assert.equal(JSON.stringify(publicDevice(resolved.devices[1])).includes('secret'), false);
  assert.throws(() => resolveHostSwitcherConfig({ devices: [
    { id: 'a', url: 'http://a.test' }, { id: 'a', url: 'http://b.test' },
  ] }), /duplicate device id/);
  assert.throws(() => resolveHostSwitcherConfig({ devices: [
    { id: 'a', url: 'file:///tmp/a' },
  ] }), /http or https/);
});

test('carries a slim history window so a slow link does not get the full transcript', () => {
  const base = { devices: [{ id: 'a', url: 'http://127.0.0.1:3088' }] };
  // Default: unchanged behaviour, the proxy keeps the shipped 200-message window.
  assert.equal(resolveHostSwitcherConfig(base).slim.maxMessages, 200);
  // A tuned window must reach the proxy, which rewrites session/follow requests.
  const tuned = resolveHostSwitcherConfig({ ...base, slim: { maxMessages: 40, minMessages: 15, minTurns: 1 } });
  assert.equal(tuned.slim.maxMessages, 40);
  assert.equal(tuned.slim.minMessages, 15);
  assert.equal(tuned.slim.minTurns, 1);
  // `slim: false` is the documented escape hatch and must stay available.
  assert.equal(resolveHostSwitcherConfig({ ...base, slim: false }).slim.enabled, false);
});

test('selects only configured devices from the preference cookie', () => {
  const resolved = config();
  assert.equal(activeDeviceId({ headers: { cookie: 'dsh_dreammate_host=windows' } }, resolved), 'windows');
  assert.equal(activeDeviceId({ headers: { cookie: 'dsh_dreammate_host=unknown' } }, resolved), 'mac');
  assert.equal(activeDeviceId({ headers: {} }, resolved), 'mac');
});

test('maps proxy paths and classifies DSH data paths', () => {
  assert.equal(upstreamTarget(`${PROXY_PREFIX}/windows/api/session/list?x=1`, 'windows'), '/api/session/list?x=1');
  assert.equal(upstreamTarget(`${PROXY_PREFIX}/windows`, 'windows'), '/');
  assert.equal(upstreamTarget(`${PROXY_PREFIX}/other/api/x`, 'windows'), undefined);
  for (const path of ['/api', '/api/remote.mux', '/sidebar/ws/terminal', '/git/status', '/pet/state']) {
    assert.equal(isDataPath(path), true, path);
  }
  for (const path of ['/assets/app.js', '/__dreammate/hosts', '/plugins/x/client.js']) {
    assert.equal(isDataPath(path), false, path);
  }
});

test('slim: false really disables trimming, not just the mux listener', () => {
  // resolveSlimConfig(false) keeps the default budgets and still reports
  // enabled: false, so every call site must gate on enabled — otherwise
  // "disabled" would keep rewriting payloads with the default window.
  const source = readFileSync(new URL('../src/host-switcher.js', import.meta.url), 'utf8');
  const lines = source.split('\n');
  // Each of the three trimming call sites must sit behind `slimConfig.enabled`.
  const guarded = (marker) => {
    const at = lines.findIndex((line) => line.includes(marker));
    assert.notEqual(at, -1, marker);
    return lines.slice(Math.max(0, at - 3), at + 1).some((line) => line.includes('slimConfig.enabled'));
  };
  assert.equal(guarded('rewriteFollowOpenPayload(message.payload, slimConfig)'), true);
  assert.equal(guarded('slimFollowFrame(message.value, slimConfig)'), true);
  assert.equal(guarded('slimSessionEvent(event, slimConfig'), true);
});

test('a shell-owned stream is answered with silence, never a server open frame', () => {
  // RemoteStreamServerMessage is exactly item | error | end. Any other frame makes
  // the client fail every stream and close the socket with 4002, so the proxy must
  // not ack `open` at all — the stream just stays open and quiet.
  const source = readFileSync(new URL('../src/host-switcher.js', import.meta.url), 'utf8');
  assert.equal(/downstream\.send\(JSON\.stringify\(\{\s*type:\s*'open'/.test(source), false);
  assert.equal(source.includes('SHELL_OWNED_STREAMS'), true);
});

test('the shell keeps its own plugin graph instead of adopting the remote one', () => {
  // HTML and every /plugins bundle come from the local Host. If a remote
  // pluginEvents/follow reached the client, ClientEntries.reconcile() would
  // unload plugins the remote lacks (the switcher itself) and hot-replace others
  // with remote-only revisions — those script tags are not proxied, so they 404.
  assert.equal(SHELL_OWNED_STREAMS.has('pluginEvents/follow'), true);
  assert.equal(SHELL_OWNED_STREAMS.has('session/follow'), false);
  assert.equal(SHELL_OWNED_STREAMS.has('session/observeEvent'), false);
});

test('boot patch redirects first-load HTTP and WebSocket traffic only in remote mode', () => {
  const resolved = config();
  const calls = [];
  class FakeWebSocket {
    constructor(url) { calls.push(['ws', url]); }
  }
  class FakeEventSource {
    constructor(url) { calls.push(['sse', url]); }
  }
  const window = {
    location: { href: 'https://scott-mac.test:3080/', origin: 'https://scott-mac.test:3080', host: 'scott-mac.test:3080' },
    fetch(url) { calls.push(['fetch', String(url)]); return Promise.resolve({ ok: true }); },
    WebSocket: FakeWebSocket,
    EventSource: FakeEventSource,
  };
  const context = vm.createContext({
    window,
    document: { cookie: 'dsh_dreammate_host=windows' },
    location: window.location,
    URL,
    Request,
    encodeURIComponent,
    console,
  });
  vm.runInContext(buildBootScript(resolved).replace(/^<script>|<\/script>$/g, ''), context);
  window.fetch('/api/session/list?x=1');
  window.fetch('/__dreammate/hosts');
  new window.WebSocket('/api/remote.mux');
  new window.EventSource('/api/events');
  window.__DSH_TRANSPORT__.createWebSocket('/api/remote.mux');
  window.__DSH_TRANSPORT__.createWebSocket('wss://scott-mac.test:3080/api/remote.mux');
  assert.deepEqual(calls, [
    ['fetch', `https://scott-mac.test:3080${PROXY_PREFIX}/windows/api/session/list?x=1`],
    ['fetch', '/__dreammate/hosts'],
    ['ws', `https://scott-mac.test:3080${PROXY_PREFIX}/windows/api/remote.mux`],
    ['sse', `https://scott-mac.test:3080${PROXY_PREFIX}/windows/api/events`],
    ['ws', `https://scott-mac.test:3080${PROXY_PREFIX}/windows/api/remote.mux`],
    ['ws', `wss://scott-mac.test:3080${PROXY_PREFIX}/windows/api/remote.mux`],
  ]);
  assert.equal(window.__DSH_TRANSPORT__.ownsHost, true);
  assert.equal(window.__DSH_HOST_SWITCHER__.activeDeviceId, 'windows');
});

test('boot patch is inert for the local device', () => {
  const resolved = config();
  const calls = [];
  const window = {
    location: { href: 'http://127.0.0.1:3080/', origin: 'http://127.0.0.1:3080', host: '127.0.0.1:3080' },
    fetch(url) { calls.push(String(url)); },
  };
  const context = vm.createContext({
    window,
    document: { cookie: 'dsh_dreammate_host=mac' },
    location: window.location,
    URL,
    Request,
    encodeURIComponent,
    console,
  });
  vm.runInContext(buildBootScript(resolved).replace(/^<script>|<\/script>$/g, ''), context);
  window.fetch('/api/session/list');
  assert.deepEqual(calls, ['/api/session/list']);
  assert.equal(window.__DSH_TRANSPORT__, undefined);
});

test('injects boot script into the document head without exposing credentials', () => {
  const html = injectBootScript('<!doctype html><html><head><title>x</title></head><body></body></html>', config());
  assert.match(html, /<script>\(function\(\)\{/);
  assert.match(html, /__DSH_HOST_SWITCHER__/);
  assert.equal(html.includes('secret-token'), false);
  assert.ok(html.indexOf('<script>') < html.indexOf('<title>'));
});

test('proxy exchanges a launch token, forwards HTTP, and hides upstream set-cookie', async t => {
  let seen;
  const upstream = await endpoint(t, (request, response) => {
    const url = new URL(request.url, 'http://upstream.test');
    if (url.pathname === '/connect') {
      response.writeHead(302, { 'set-cookie': 'upstream_session=ok; Path=/; HttpOnly' });
      response.end();
      return;
    }
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      seen = {
        method: request.method,
        url: request.url,
        cookie: request.headers.cookie,
        host: request.headers.host,
        origin: request.headers.origin,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      response.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'do-not-leak=1' });
      response.end(JSON.stringify({ ok: true }));
    });
  });
  const resolved = config();
  const device = { ...resolved.devices[1], url: upstream.url, token: 'secret-token' };
  const switcher = createHostSwitcher(resolveHostSwitcherConfig({ devices: [resolved.devices[0], device] }));
  const local = await endpoint(t, (request, response) => {
    switcher.proxyHttp(request, response, device, upstreamTarget(request.url, device.id));
  });
  const response = await fetch(`${local.url}${PROXY_PREFIX}/windows/api/echo?x=1`, {
    method: 'POST',
    headers: { 'content-type': 'text/plain' },
    body: 'hello',
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('set-cookie'), null);
  assert.deepEqual(await response.json(), { ok: true });
  assert.equal(seen.method, 'POST');
  assert.equal(seen.url, '/api/echo?x=1');
  assert.equal(seen.cookie, 'upstream_session=ok');
  assert.equal(seen.host, new URL(upstream.url).host);
  assert.equal(seen.origin, upstream.url);
  assert.equal(seen.body, 'hello');
});

test('proxy upgrades the Gateway WebSocket with the upstream credential', async t => {
  const key = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  let upgraded = false;
  const upstreamSockets = new Set();
  const upstream = createServer((request, response) => {
    if (request.url?.startsWith('/connect')) {
      response.writeHead(302, { 'set-cookie': 'upstream_session=ok; Path=/' });
      response.end();
      return;
    }
    response.writeHead(404);
    response.end();
  });
  upstream.on('upgrade', (request, socket) => {
    socket.on('error', () => {});
    upstreamSockets.add(socket);
    socket.once('close', () => upstreamSockets.delete(socket));
    if (request.headers.cookie !== 'upstream_session=ok') {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    upgraded = true;
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    for (const socket of upstreamSockets) socket.destroy();
    upstream.closeAllConnections();
    upstream.close(resolve);
  }));
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  const resolved = resolveHostSwitcherConfig({ devices: [
    { id: 'mac', url: 'http://127.0.0.1:1', local: true },
    { id: 'windows', url: upstreamUrl, token: 'secret-token' },
  ] });
  const device = resolved.devices[1];
  const switcher = createHostSwitcher(resolved);
  const local = createServer();
  const localSockets = new Set();
  local.on('upgrade', (request, socket, head) => {
    socket.on('error', () => {});
    localSockets.add(socket);
    socket.once('close', () => localSockets.delete(socket));
    switcher.proxyUpgrade(request, socket, head, device, '/api/remote.mux');
  });
  await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    for (const socket of localSockets) socket.destroy();
    local.closeAllConnections();
    local.close(resolve);
  }));
  const response = await new Promise((resolve, reject) => {
    const socket = connect(local.address().port, '127.0.0.1', () => {
      socket.write([
        'GET /__dreammate/proxy/windows/api/remote.mux HTTP/1.1',
        `Host: 127.0.0.1:${local.address().port}`,
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Key: ${key}`,
        'Sec-WebSocket-Version: 13',
        '', '',
      ].join('\r\n'));
    });
    let data = '';
    socket.on('data', (chunk) => {
      data += chunk.toString('utf8');
      if (data.includes('\r\n\r\n')) { socket.destroy(); resolve(data); }
    });
    socket.on('error', reject);
  });
  assert.match(response, /^HTTP\/1\.1 101 Switching Protocols/);
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.match(response, new RegExp(`Sec-WebSocket-Accept: ${accept.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  assert.equal(upgraded, true);
});

test('DSH row registers control, proxy, upgrade, and index injection without leaking credentials', async () => {
  const routes = [];
  const upgrades = [];
  const taps = [];
  const disposers = [];
  const ctx = {
    connection: { admit: () => ({ peer: {} }) },
    webServer: {
      protocol: 'http:',
      register(route) { routes.push(route); const dispose = () => {}; disposers.push(dispose); return dispose; },
      registerUpgrade(route) { upgrades.push(route); const dispose = () => {}; disposers.push(dispose); return dispose; },
      tapIndex(tap) { taps.push(tap); const dispose = () => {}; disposers.push(dispose); return dispose; },
    },
    effect(body) { const dispose = body(); disposers.push(dispose); },
  };
  await apply(ctx, {
    devices: [
      { id: 'mac', label: 'Mac', local: true, url: 'http://127.0.0.1:3466' },
      { id: 'windows', label: 'Windows', url: 'http://127.0.0.1:3080', token: 'secret-token' },
    ],
  });
  assert.ok(routes.some((route) => route.path === CONTROL_PATH));
  assert.ok(routes.some((route) => route.kind === 'prefix' && route.path === PROXY_PREFIX));
  assert.ok(upgrades.some((route) => route.path === `${PROXY_PREFIX}/windows/api/remote.mux`));
  assert.equal(taps.length, 1);
  assert.equal(taps[0]('<html><head></head></html>').includes('secret-token'), false);

  const control = routes.find((route) => route.path === CONTROL_PATH);
  let status;
  let body;
  const response = {
    writeHead(value) { status = value; return this; },
    end(value) { body = value; return this; },
  };
  control.handler({ method: 'GET', headers: { cookie: 'dsh_dreammate_host=windows' } }, response);
  assert.equal(status, 200);
  const parsed = JSON.parse(body);
  assert.equal(parsed.activeDeviceId, 'windows');
  assert.equal(JSON.stringify(parsed).includes('secret-token'), false);
  for (const dispose of disposers.reverse()) dispose();
});

test('control route names stay stable', () => {
  assert.equal(CONTROL_PATH, '/__dreammate/hosts');
  assert.equal(PROXY_PREFIX, '/__dreammate/proxy');
});
