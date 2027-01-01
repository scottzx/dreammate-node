import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { createHash, randomBytes } from 'node:crypto';
import {
  CONTROL_PATH,
  EMBED_PREFIX,
  PROXY_PREFIX,
  SESSION_OWNER_PREFIX,
  activeDeviceId,
  activeTarget,
  activeTargetKey,
  apply,
  buildBootScript,
  buildEmbedBootScript,
  buildEmbedUrl,
  buildShellBootScript,
  createHostSwitcher,
  injectBootScript,
  injectEmbedScripts,
  injectShellScripts,
  isDataPath,
  isSwitcherPath,
  publicDevice,
  publicTarget,
  resolveHostSwitcherConfig,
  rewriteEmbedHtmlAssets,
  SHELL_OWNED_STREAMS,
  upstreamTarget,
} from '../src/host-switcher.js';
import { gzipSync } from 'node:zlib';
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

test('stays focused on host switching and ignores legacy slim fields', () => {
  // Slimming lives centrally in yima-shared-loopback so switched remote Hosts
  // share the exact same HTTP + WS trimming & compression policy as the local
  // Host. Unknown legacy fields (such as an older `slim` block) are ignored
  // cleanly rather than breaking startup.
  const resolved = resolveHostSwitcherConfig({
    devices: [{ id: 'a', url: 'http://127.0.0.1:3088' }],
    slim: { maxMessages: 40, minMessages: 15, minTurns: 1 },
  });
  assert.equal('slim' in resolved, false);
  const source = readFileSync(new URL('../src/host-switcher.js', import.meta.url), 'utf8');
  assert.equal(source.includes('rewriteFollowOpenPayload'), false);
  assert.equal(source.includes('slimFollowFrame'), false);
  assert.equal(source.includes('slimSessionEvent'), false);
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

test('resolves nested device -> profile configs, local inheritance, credentials, and aliases', () => {
  const resolved = resolveHostSwitcherConfig({
    devices: [
      {
        id: 'mac',
        label: 'Mac 笔记本',
        local: true,
        defaultProfile: 'desk',
        profiles: [
          { id: 'desk', label: 'Desk', url: 'http://127.0.0.1:3472' },
          { id: 'superagent', label: 'SuperAgent', mode: 'shell', url: 'http://127.0.0.1:3082', token: 'sa-secret' },
        ],
      },
      {
        id: 'windows',
        label: 'Windows · WSL',
        token: 'win-shared',
        defaultProfile: 'desk',
        profiles: [
          { id: 'desk', label: 'Desk', url: 'http://100.75.225.56:3088' },
          { id: 'wsl-mate', label: 'WSL-mate', mode: 'shell', url: 'https://scott-pc-wsl.ts.net:3082' },
        ],
      },
    ],
  });
  assert.equal(resolved.targets.length, 4);
  assert.deepEqual(resolved.targets.map((t) => t.targetKey), [
    'mac--desk',
    'mac--superagent',
    'windows--desk',
    'windows--wsl-mate',
  ]);
  // Only mac--desk is local; sibling profile mac--superagent MUST remain proxied.
  assert.equal(resolved.targets[0].local, true);
  assert.equal(resolved.targets[1].local, false);
  assert.equal(resolved.targets[1].mode, 'shell');
  // Device-level credential inherited by child profiles.
  assert.equal(resolved.targets[2].token, 'win-shared');
  assert.equal(resolved.targets[3].token, 'win-shared');
  assert.equal(resolved.targets[3].mode, 'shell');
  // Public serialization strips credentials.
  const pub = publicDevice(resolved.devices[1]);
  assert.equal(JSON.stringify(pub).includes('win-shared'), false);
  assert.equal(pub.defaultProfile, 'desk');
  assert.deepEqual(pub.profiles.map((p) => p.targetKey), ['windows--desk', 'windows--wsl-mate']);
  assert.equal(JSON.stringify(publicTarget(resolved.targets[1])).includes('sa-secret'), false);
  // Cookie resolution: exact key, legacy device id alias, and fallback.
  assert.equal(activeTargetKey({ headers: { cookie: 'dsh_dreammate_host=mac--superagent' } }, resolved), 'mac--superagent');
  assert.equal(activeTargetKey({ headers: { cookie: 'dsh_dreammate_host=windows' } }, resolved), 'windows--desk');
  assert.equal(activeTarget({ headers: { cookie: 'dsh_dreammate_host=windows' } }, resolved).deviceId, 'windows');
  assert.equal(activeTargetKey({ headers: { cookie: 'dsh_dreammate_host=missing' } }, resolved), 'mac--desk');
  // Invalid configs throw.
  assert.throws(() => resolveHostSwitcherConfig({
    devices: [{ id: 'a', profiles: [{ id: 'p', mode: 'bogus', url: 'http://a.test' }] }],
  }), /must be "data" or "shell"/);
  assert.throws(() => resolveHostSwitcherConfig({
    devices: [{ id: 'a', defaultProfile: 'nope', profiles: [{ id: 'p', url: 'http://a.test' }] }],
  }), /defaultProfile/);
  assert.throws(() => resolveHostSwitcherConfig({
    devices: [
      { id: 'a', profiles: [{ id: 'b', url: 'http://a.test' }] },
      { id: 'a--b', url: 'http://b.test' },
    ],
  }), /duplicate target key/);
});

test('boot patch proxies same-device non-local data profile and yields on shell mode', () => {
  const resolved = resolveHostSwitcherConfig({
    devices: [
      {
        id: 'mac',
        local: true,
        defaultProfile: 'desk',
        profiles: [
          { id: 'desk', url: 'http://127.0.0.1:3472' },
          { id: 'alt', mode: 'data', url: 'http://127.0.0.1:3473', token: 't1' },
          { id: 'superagent', mode: 'shell', url: 'http://127.0.0.1:3082', token: 't2' },
        ],
      },
    ],
  });
  const runWithCookie = (cookie) => {
    const calls = [];
    class FakeWS { constructor(url) { calls.push(['ws', url]); } }
    const window = {
      location: { href: 'http://127.0.0.1:3472/', origin: 'http://127.0.0.1:3472', host: '127.0.0.1:3472' },
      fetch(url) { calls.push(['fetch', String(url)]); },
      WebSocket: FakeWS,
    };
    const ctx = vm.createContext({ window, document: { cookie }, location: window.location, URL, Request, encodeURIComponent, console });
    vm.runInContext(buildBootScript(resolved).replace(/^<script>|<\/script>$/g, ''), ctx);
    window.fetch('/api/session/list');
    new window.WebSocket('/api/remote.mux');
    return { window, calls };
  };
  const alt = runWithCookie('dsh_dreammate_host=mac--alt');
  assert.deepEqual(alt.calls, [
    ['fetch', `http://127.0.0.1:3472${PROXY_PREFIX}/mac--alt/api/session/list`],
    ['ws', `http://127.0.0.1:3472${PROXY_PREFIX}/mac--alt/api/remote.mux`],
  ]);
  const shell = runWithCookie('dsh_dreammate_host=mac--superagent');
  assert.deepEqual(shell.calls, [
    ['fetch', '/api/session/list'],
    ['ws', '/api/remote.mux'],
  ]);
  assert.equal(shell.window.__DSH_HOST_SWITCHER__.mode, 'shell');
});

test('shell boot script rewrites only /api/remote.mux WS and leaves HTTP paths untouched', () => {
  const resolved = resolveHostSwitcherConfig({
    devices: [
      {
        id: 'mac',
        label: 'Mac',
        local: true,
        defaultProfile: 'desk',
        profiles: [
          { id: 'desk', label: 'Desk', url: 'http://127.0.0.1:3472' },
          { id: 'superagent', label: 'SuperAgent', mode: 'shell', url: 'http://127.0.0.1:3082', token: 'sa-secret' },
        ],
      },
    ],
  });
  const target = resolved.targets[1];
  const calls = [];
  class FakeWS { constructor(url) { calls.push(['ws', url]); } }
  const window = {
    location: { href: 'https://scott-mac.test:3080/', origin: 'https://scott-mac.test:3080', host: 'scott-mac.test:3080' },
    fetch(url) { calls.push(['fetch', String(url)]); },
    WebSocket: FakeWS,
  };
  const ctx = vm.createContext({ window, location: window.location, URL, encodeURIComponent, console });
  vm.runInContext(buildShellBootScript(resolved, target).replace(/^<script>|<\/script>$/g, ''), ctx);
  window.fetch('/orchestrator/api/state');
  window.fetch('/api/session/list');
  new window.WebSocket('/api/remote.mux');
  new window.WebSocket('/orchestrator/ws');
  window.__DSH_TRANSPORT__.createWebSocket('wss://scott-mac.test:3080/api/remote.mux');
  assert.deepEqual(calls, [
    ['fetch', '/orchestrator/api/state'],
    ['fetch', '/api/session/list'],
    ['ws', `https://scott-mac.test:3080${PROXY_PREFIX}/mac--superagent/api/remote.mux`],
    ['ws', '/orchestrator/ws'],
    ['ws', `wss://scott-mac.test:3080${PROXY_PREFIX}/mac--superagent/api/remote.mux`],
  ]);
  const html = injectShellScripts('<html><head><title>SA</title></head><body><div id="app"></div></body></html>', resolved, target);
  assert.equal(html.includes('sa-secret'), false);
  assert.match(html, /__dm_shell_switcher__/);
  assert.ok(html.indexOf('__DSH_HOST_SWITCHER__') < html.indexOf('<title>'));
  assert.ok(html.indexOf('__dm_shell_switcher__') > html.indexOf('<div id="app">'));
});

test('proxyShellHttp injects switcher into gzipped HTML, rewrites redirects, and passes /orchestrator verbatim', async t => {
  const rawHtml = '<!doctype html><html><head><title>SA</title></head><body><main>ok</main></body></html>';
  let seenAcceptEncoding;
  const upstream = await endpoint(t, (request, response) => {
    const url = new URL(request.url, 'http://upstream.test');
    if (url.pathname === '/connect') {
      response.writeHead(302, { 'set-cookie': 'sa_cookie=ok; Path=/' });
      response.end();
      return;
    }
    if (url.pathname === '/') {
      seenAcceptEncoding = request.headers['accept-encoding'];
      const gz = gzipSync(Buffer.from(rawHtml, 'utf8'));
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip', etag: '"abc"' });
      response.end(gz);
      return;
    }
    if (url.pathname === '/orchestrator/api/state') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ runtime: 'ready', detail: 'verbatim' }));
      return;
    }
    if (url.pathname === '/redir') {
      response.writeHead(302, { location: `http://${request.headers.host}/after` });
      response.end();
      return;
    }
    response.writeHead(404);
    response.end('missing');
  });
  const resolved = resolveHostSwitcherConfig({
    devices: [
      {
        id: 'mac',
        label: 'Mac',
        local: true,
        defaultProfile: 'desk',
        profiles: [
          { id: 'desk', label: 'Desk', url: 'http://127.0.0.1:3472' },
          { id: 'superagent', label: 'SuperAgent', mode: 'shell', url: upstream.url, token: 'sa-secret' },
        ],
      },
    ],
  });
  const target = resolved.targets[1];
  const switcher = createHostSwitcher(resolved);
  const local = await endpoint(t, (request, response) => {
    switcher.proxyShellHttp(request, response, target, request.url);
  });

  const htmlRes = await fetch(`${local.url}/`, { headers: { accept: 'text/html' } });
  assert.equal(htmlRes.status, 200);
  assert.equal(seenAcceptEncoding, 'identity');
  assert.equal(htmlRes.headers.get('etag'), null);
  assert.equal(htmlRes.headers.get('cache-control'), 'no-store');
  const html = await htmlRes.text();
  assert.match(html, /__DSH_HOST_SWITCHER__/);
  assert.match(html, /__dm_shell_switcher__/);
  assert.equal(html.includes('sa-secret'), false);

  const orchRes = await fetch(`${local.url}/orchestrator/api/state`);
  assert.equal(orchRes.status, 200);
  assert.deepEqual(await orchRes.json(), { runtime: 'ready', detail: 'verbatim' });

  const redirRes = await fetch(`${local.url}/redir`, { redirect: 'manual' });
  assert.equal(redirRes.status, 302);
  assert.equal(redirRes.headers.get('location'), '/after');
});

test('apply installs reversible shell request interceptors and respects admission and control paths', async t => {
  const upstream = await endpoint(t, (request, response) => {
    if (request.url?.startsWith('/connect')) {
      response.writeHead(302, { 'set-cookie': 'sa=1; Path=/' });
      response.end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ from: 'shell-upstream', url: request.url }));
  });

  let localHits = 0;
  let admitted = true;
  const server = createServer((req, res) => {
    localHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ from: 'local', url: req.url }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const port = server.address().port;
  const routes = [];
  const disposers = [];
  const ctx = {
    connection: { admit: () => (admitted ? { peer: {} } : { rejection: 401 }) },
    webServer: {
      protocol: 'http:',
      server,
      register(route) { routes.push(route); const d = () => {}; disposers.push(d); return d; },
      registerUpgrade() { const d = () => {}; disposers.push(d); return d; },
      tapIndex() { const d = () => {}; disposers.push(d); return d; },
    },
    effect(body) { const d = body(); disposers.push(d); },
  };
  await apply(ctx, {
    devices: [
      {
        id: 'mac',
        label: 'Mac',
        local: true,
        defaultProfile: 'desk',
        profiles: [
          { id: 'desk', label: 'Desk', url: `http://127.0.0.1:${port}` },
          { id: 'superagent', label: 'SuperAgent', mode: 'shell', url: upstream.url, token: 'sa-secret' },
        ],
      },
    ],
  });

  // Switcher control paths stay local.
  assert.equal(isSwitcherPath('/__dreammate/hosts'), true);
  assert.equal(isSwitcherPath('/orchestrator/api/state'), false);
  const ctrlRes = await fetch(`http://127.0.0.1:${port}/__dreammate/hosts`, {
    headers: { cookie: 'dsh_dreammate_host=mac--superagent' },
  });
  assert.deepEqual(await ctrlRes.json(), { from: 'local', url: '/__dreammate/hosts' });
  assert.equal(localHits, 1);

  // Admitted request with shell cookie proxies to shell upstream.
  const shellRes = await fetch(`http://127.0.0.1:${port}/orchestrator/api/state`, {
    headers: { cookie: 'dsh_dreammate_host=mac--superagent' },
  });
  assert.deepEqual(await shellRes.json(), { from: 'shell-upstream', url: '/orchestrator/api/state' });
  assert.equal(localHits, 1);

  // Unadmitted request falls through to local DSH handler (never uses upstream creds).
  admitted = false;
  const fallbackRes = await fetch(`http://127.0.0.1:${port}/orchestrator/api/state`, {
    headers: { cookie: 'dsh_dreammate_host=mac--superagent' },
  });
  assert.deepEqual(await fallbackRes.json(), { from: 'local', url: '/orchestrator/api/state' });
  assert.equal(localHits, 2);

  // Disposing restores the original listener.
  for (const d of disposers.reverse()) d();
  admitted = true;
  const afterDispose = await fetch(`http://127.0.0.1:${port}/orchestrator/api/state`, {
    headers: { cookie: 'dsh_dreammate_host=mac--superagent' },
  });
  assert.deepEqual(await afterDispose.json(), { from: 'local', url: '/orchestrator/api/state' });
  assert.equal(localHits, 3);

  // Activate route supports both targetKey and legacy deviceId alias.
  const activateByDevice = routes.find((r) => r.path === `${CONTROL_PATH}/mac/activate`);
  const activateByKey = routes.find((r) => r.path === `${CONTROL_PATH}/mac--superagent/activate`);
  assert.ok(activateByDevice);
  assert.ok(activateByKey);
  const resHeaders = {};
  let body;
  activateByKey.handler({ method: 'POST', headers: {} }, {
    setHeader(k, v) { resHeaders[k] = v; },
    writeHead() {},
    end(v) { body = JSON.parse(v); },
  });
  assert.equal(body.activeTargetKey, 'mac--superagent');
  assert.equal(body.activeProfileId, 'superagent');
  assert.match(resHeaders['set-cookie'], /dsh_dreammate_host=mac--superagent/);
});

test('apply upgrades non-control WebSockets to shell target and restores listener on dispose', async t => {
  const key = randomBytes(16).toString('base64');
  const accept = createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
  let upstreamPath;
  const upstreamSockets = new Set();
  const upstream = createServer((req, res) => {
    if (req.url?.startsWith('/connect')) {
      res.writeHead(302, { 'set-cookie': 'sa=ok; Path=/' });
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  upstream.on('upgrade', (req, socket) => {
    upstreamSockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => upstreamSockets.delete(socket));
    upstreamPath = req.url;
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    for (const s of upstreamSockets) s.destroy();
    upstream.closeAllConnections();
    upstream.close(resolve);
  }));

  const server = createServer((_req, res) => { res.writeHead(404); res.end(); });
  server.on('upgrade', (_req, socket) => {
    socket.write('HTTP/1.1 403 Forbidden\r\n\r\n');
    socket.destroy();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections();
    server.close(resolve);
  }));
  const port = server.address().port;
  const disposers = [];
  const ctx = {
    connection: { admit: () => ({ peer: {} }) },
    webServer: {
      protocol: 'http:',
      server,
      register() { const d = () => {}; disposers.push(d); return d; },
      registerUpgrade() { const d = () => {}; disposers.push(d); return d; },
      tapIndex() { const d = () => {}; disposers.push(d); return d; },
    },
    effect(body) { const d = body(); disposers.push(d); },
  };
  await apply(ctx, {
    devices: [
      {
        id: 'mac',
        local: true,
        defaultProfile: 'desk',
        profiles: [
          { id: 'desk', url: `http://127.0.0.1:${port}` },
          { id: 'superagent', mode: 'shell', url: `http://127.0.0.1:${upstream.address().port}`, token: 'sa-secret' },
        ],
      },
    ],
  });

  const wsReply = await new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1', () => {
      socket.write([
        'GET /orchestrator/ws HTTP/1.1',
        `Host: 127.0.0.1:${port}`,
        'Cookie: dsh_dreammate_host=mac--superagent',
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
  assert.match(wsReply, /^HTTP\/1\.1 101 Switching Protocols/);
  assert.equal(upstreamPath, '/orchestrator/ws');

  for (const d of disposers.reverse()) d();
});

test('shell switcher docks strictly inside sidebar footer on H5/collapsed DSH and only floats on non-DSH pages', () => {
  const resolved = resolveHostSwitcherConfig({
    devices: [
      {
        id: 'mac',
        local: true,
        defaultProfile: 'desk',
        profiles: [
          { id: 'desk', label: 'Desk', url: 'http://127.0.0.1:3472' },
          { id: 'superagent', label: 'SuperAgent', mode: 'shell', url: 'http://127.0.0.1:3082' },
        ],
      },
    ],
  });
  const target = resolved.targets.find((item) => item.targetKey === 'mac--superagent');
  const injected = injectShellScripts('<html><head></head><body></body></html>', resolved, target);
  const scripts = [...injected.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const scriptCode = scripts.find((s) => s.includes('__dm_shell_switcher__'));
  assert.ok(scriptCode, 'injectShellScripts must include the shell switcher script');

  function createFakeEnv({ hasFooter = false, collapsed = false, drawer = false, isDsh = false } = {}) {
    function makeEl(tag, opts = {}) {
      const el = {
        tagName: tag.toUpperCase(),
        id: opts.id || '',
        className: opts.className || '',
        attrs: { ...(opts.attrs || {}) },
        style: {},
        children: [],
        parentNode: null,
        textContent: '',
        listeners: {},
        setAttribute(k, v) { this.attrs[k] = String(v); },
        getAttribute(k) { return this.attrs[k]; },
        addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); },
        appendChild(child) {
          if (child.parentNode && child.parentNode !== this) {
            child.parentNode.removeChild(child);
          }
          if (!this.children.includes(child)) this.children.push(child);
          child.parentNode = this;
          return child;
        },
        removeChild(child) {
          const i = this.children.indexOf(child);
          if (i !== -1) this.children.splice(i, 1);
          if (child.parentNode === this) child.parentNode = null;
          return child;
        },
        contains(node) {
          let cur = node;
          while (cur) { if (cur === this) return true; cur = cur.parentNode; }
          return false;
        },
        closest(selector) {
          let cur = this;
          while (cur) {
            if (selector === '[data-sidebar-collapsed]' && 'data-sidebar-collapsed' in cur.attrs) return cur;
            cur = cur.parentNode;
          }
          return null;
        },
      };
      return el;
    }

    const head = makeEl('head');
    const body = makeEl('body');
    const frame = makeEl('div', {
      attrs: {
        ...(collapsed ? { 'data-sidebar-collapsed': 'true' } : {}),
        ...(drawer ? { 'data-sidebar-drawer': 'true' } : {}),
      },
    });
    const footer = makeEl('div', { className: 'abc_footerActions' });
    if (hasFooter) {
      frame.appendChild(footer);
      body.appendChild(frame);
    }

    let resizeListener = null;
    const docListeners = {};
    const document = {
      head,
      body,
      createElement: (tag) => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag),
      getElementById(id) {
        const walk = (n) => {
          if (n.id === id) return n;
          for (const c of n.children) { const hit = walk(c); if (hit) return hit; }
          return null;
        };
        return walk(body);
      },
      querySelector(sel) {
        if (sel === '[class*="_footerActions"]') return body.contains(footer) ? footer : null;
        if (sel.includes('data-sidebar-drawer')) {
          return (body.contains(frame) && ('data-sidebar-drawer' in frame.attrs || 'data-sidebar-collapsed' in frame.attrs))
            ? frame
            : null;
        }
        return null;
      },
      addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    };

    const windowObj = {
      document,
      location: { href: 'http://127.0.0.1:3080/', reload() {} },
      addEventListener(type, fn) { if (type === 'resize') resizeListener = fn; },
      ...(isDsh ? { __ModuleLoader__: {} } : {}),
    };
    const sandbox = {
      window: windowObj,
      document,
      location: windowObj.location,
      fetch: () => Promise.resolve({ ok: true }),
      setTimeout,
      clearTimeout,
      MutationObserver: undefined,
    };
    vm.runInNewContext(scriptCode, sandbox);
    return { body, frame, footer, document, triggerResize: () => resizeListener && resizeListener() };
  }

  // 1. H5 drawer closed (data-sidebar-drawer + data-sidebar-collapsed): must stay docked in footer, never floating.
  const h5Closed = createFakeEnv({ hasFooter: true, collapsed: true, drawer: true, isDsh: true });
  const h5Root = h5Closed.footer.children.find((el) => el.id === '__dm_shell_switcher__');
  assert.ok(h5Root, 'switcher must stay inside _footerActions when H5 drawer is collapsed');
  assert.equal(h5Root.className, 'dms-docked');
  assert.equal(h5Closed.body.children.some((el) => el.id === '__dm_shell_switcher__'), false);

  // 2. Desktop collapsed sidebar: must stay docked in footer (compact rail mode), never floating.
  const desktopCollapsed = createFakeEnv({ hasFooter: true, collapsed: true, drawer: false, isDsh: true });
  const dcRoot = desktopCollapsed.footer.children.find((el) => el.id === '__dm_shell_switcher__');
  assert.ok(dcRoot, 'switcher must stay inside _footerActions when desktop sidebar is collapsed');
  assert.equal(dcRoot.className, 'dms-docked');

  // 3. Hydrating DSH page (window.__ModuleLoader__ present, footer mounts later): must NOT float before footer mounts.
  const hydrating = createFakeEnv({ hasFooter: false, isDsh: true });
  assert.equal(hydrating.body.children.some((el) => el.id === '__dm_shell_switcher__'), false);
  hydrating.frame.appendChild(hydrating.footer);
  hydrating.body.appendChild(hydrating.frame);
  hydrating.triggerResize();
  const hydratedRoot = hydrating.footer.children.find((el) => el.id === '__dm_shell_switcher__');
  assert.ok(hydratedRoot, 'switcher must dock as soon as _footerActions mounts');
  assert.equal(hydratedRoot.className, 'dms-docked');

  // 4. Genuine non-DSH page (no footer, no DSH markers): falls back to dms-floating on document.body.
  const nonDsh = createFakeEnv({ hasFooter: false, isDsh: false });
  const floatRoot = nonDsh.body.children.find((el) => el.id === '__dm_shell_switcher__');
  assert.ok(floatRoot, 'non-DSH target page must retain floating fallback');
  assert.equal(floatRoot.className, 'dms-floating');
});

test('embed HTML rewrite and boot script isolate traffic to target proxy without touching cookies', () => {
  const resolved = resolveHostSwitcherConfig({
    devices: [
      {
        id: 'mac',
        label: 'Mac',
        local: true,
        defaultProfile: 'desk',
        profiles: [
          { id: 'desk', label: 'Desk', url: 'http://127.0.0.1:3472' },
          { id: 'superagent', label: 'SuperAgent', mode: 'shell', url: 'http://127.0.0.1:3082', token: 'sa-secret' },
        ],
      },
    ],
  });
  const target = resolved.targets.find((item) => item.targetKey === 'mac--superagent');
  assert.equal(
    buildEmbedUrl('mac--superagent', 'session-d9807eb4-eb98-441d-94f5-05a992e6317d'),
    `${EMBED_PREFIX}/mac--superagent/?__dm_session=session-d9807eb4-eb98-441d-94f5-05a992e6317d`,
  );

  const rawHtml = '<html><head><link rel="stylesheet" href="/assets/app.css"><link rel="stylesheet" href="./assets/index.css"><script src="plugins/??a/client.js&amp;rev=1"></script><script src="/plugins/main.js"></script><script src="//cdn.example.com/x.js"></script><a href="/__dreammate/hosts">h</a></head><body>ok</body></html>';
  const rewritten = rewriteEmbedHtmlAssets(rawHtml, 'mac--superagent');
  assert.match(rewritten, /href="\/__dreammate\/proxy\/mac--superagent\/assets\/app\.css"/);
  assert.match(rewritten, /href="\/__dreammate\/proxy\/mac--superagent\/assets\/index\.css"/);
  assert.match(rewritten, /src="\/__dreammate\/proxy\/mac--superagent\/plugins\/\?\?a\/client\.js&amp;rev=1"/);
  assert.match(rewritten, /src="\/__dreammate\/proxy\/mac--superagent\/plugins\/main\.js"/);
  assert.match(rewritten, /src="\/\/cdn\.example\.com\/x\.js"/);
  assert.match(rewritten, /href="\/__dreammate\/hosts"/);

  const injected = injectEmbedScripts(rawHtml, resolved, target);
  assert.match(injected, /__dm_embed_style__/);
  assert.match(injected, /\[data-slot="sidebar"\]/);
  assert.match(injected, /window\.__DSH_EMBED_MODE__/);
  assert.doesNotMatch(injected, /sa-secret/);

  // Execute the embed boot script in a sandboxed VM and verify fetch/WS rewrite + __dm_embed=1 flag.
  const scriptCode = buildEmbedBootScript(resolved, target).match(/<script>([\s\S]*?)<\/script>/)?.[1];
  assert.ok(scriptCode);
  const fetched = [];
  const wsUrls = [];
  function FakeWS(url) { wsUrls.push(String(url)); }
  const sandbox = {
    URL,
    URLSearchParams,
    location: new URL('http://127.0.0.1:3472/__dreammate/embed/mac--superagent/?__dm_session=session-abc'),
    fetch: (input) => { fetched.push(String(input)); return Promise.resolve(); },
    WebSocket: FakeWS,
    EventSource: undefined,
    addEventListener: () => {},
    parent: null,
  };
  sandbox.window = sandbox;
  vm.runInNewContext(scriptCode, sandbox);

  assert.equal(sandbox.__DSH_EMBED_MODE__.targetKey, 'mac--superagent');
  assert.equal(sandbox.__DSH_EMBED_MODE__.sessionId, 'session-abc');
  assert.equal(sandbox.__DSH_EMBED_PENDING_SESSION__, 'session-abc');

  sandbox.fetch('/plugins/foo.js');
  sandbox.fetch('plugins/??rel.js');
  sandbox.fetch('/api/session/list');
  sandbox.fetch('/__dreammate/hosts');
  new sandbox.WebSocket('ws://127.0.0.1:3472/api/remote.mux');

  assert.deepEqual(fetched, [
    'http://127.0.0.1:3472/__dreammate/proxy/mac--superagent/plugins/foo.js',
    'http://127.0.0.1:3472/__dreammate/proxy/mac--superagent/plugins/??rel.js',
    'http://127.0.0.1:3472/__dreammate/proxy/mac--superagent/api/session/list',
    '/__dreammate/hosts',
  ]);
  assert.deepEqual(wsUrls, [
    'ws://127.0.0.1:3472/__dreammate/proxy/mac--superagent/api/remote.mux?__dm_embed=1',
  ]);
});

test('apply serves /__dreammate/sessions/:id/owner and stateless /__dreammate/embed/:targetKey (including local loopback cookie passthrough)', async (t) => {
  const upstreamCookies = [];
  const upstream = createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://upstream.invalid');
    if (u.pathname === '/connect') {
      res.writeHead(302, { 'set-cookie': 'dsh_session=sa-cookie; Path=/; HttpOnly', location: '/' });
      res.end();
      return;
    }
    upstreamCookies.push({ url: req.url, cookie: req.headers.cookie, host: req.headers.host });
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end('<html><head><script src="/app.js"></script></head><body><main>Target Chat</main></body></html>');
  });
  await new Promise((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => upstream.close(resolve)));

  const routes = [];
  const disposers = [];
  const ctx = {
    connection: { admit: () => ({ ok: true }) },
    webServer: {
      protocol: 'http:',
      register(entry) { routes.push(entry); return () => {}; },
      registerUpgrade() { return () => {}; },
      tapIndex() { return () => {}; },
    },
    effect(fn) { disposers.push(fn()); },
  };

  const mockResolver = {
    async resolveOwner(sessionId, _cfg, { activeTarget: active }) {
      if (sessionId === 'session-owned-by-sa') {
        return {
          ok: true,
          sessionId,
          owned: true,
          self: active?.targetKey === 'mac--superagent',
          external: false,
          targetKey: 'mac--superagent',
          deviceId: 'mac',
          deviceLabel: 'Mac',
          profileId: 'superagent',
          label: 'SuperAgent',
          mode: 'shell',
        };
      }
      return { ok: true, sessionId, owned: false };
    },
  };

  await apply(ctx, {
    devices: [
      {
        id: 'mac',
        label: 'Mac',
        local: true,
        defaultProfile: 'desk',
        profiles: [
          // Local target without dedicated token: must reuse incoming browser cookie when embedded.
          { id: 'desk', label: 'Desk', local: true, url: `http://127.0.0.1:${upstream.address().port}` },
          { id: 'superagent', label: 'SuperAgent', mode: 'shell', url: `http://127.0.0.1:${upstream.address().port}`, token: 'sa-secret' },
        ],
      },
    ],
  }, { sessionLockResolver: mockResolver });

  const dispatch = (method, url, headers = {}) => new Promise((resolve) => {
    const pathname = new URL(url, 'http://127.0.0.1').pathname;
    const exact = routes.find((r) => r.kind === 'exact' && r.path === pathname);
    const prefix = routes.find((r) => r.kind === 'prefix' && (pathname === r.path || pathname.startsWith(`${r.path}/`)));
    const route = exact ?? prefix;
    assert.ok(route, `expected route for ${url}`);
    const chunks = [];
    const res = {
      statusCode: 200,
      headers: {},
      headersSent: false,
      writableEnded: false,
      destroyed: false,
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      writeHead(code, msgOrHeaders, maybeHeaders) {
        this.statusCode = code;
        const hdrs = typeof msgOrHeaders === 'object' ? msgOrHeaders : (maybeHeaders ?? {});
        for (const [k, v] of Object.entries(hdrs)) this.headers[k.toLowerCase()] = v;
        this.headersSent = true;
      },
      write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
      end(chunk) {
        if (chunk) chunks.push(Buffer.from(chunk));
        this.writableEnded = true;
        resolve({ status: this.statusCode, headers: this.headers, body: Buffer.concat(chunks).toString('utf8') });
      },
      on() {},
      once() {},
      emit() {},
      destroy() { this.destroyed = true; },
    };
    const req = { method, url, headers, on() {}, pipe() {} };
    route.handler(req, res);
  });

  // 1. Owner lookup from desk sees superagent + embedUrl.
  const ownerRes = await dispatch('GET', `${SESSION_OWNER_PREFIX}/session-owned-by-sa/owner`);
  assert.equal(ownerRes.status, 200);
  const ownerBody = JSON.parse(ownerRes.body);
  assert.equal(ownerBody.owned, true);
  assert.equal(ownerBody.self, false);
  assert.equal(ownerBody.targetKey, 'mac--superagent');
  assert.equal(ownerBody.embedUrl, `${EMBED_PREFIX}/mac--superagent/?__dm_session=session-owned-by-sa`);

  // 2. Owner lookup from superagent cookie marks self=true and omits embedUrl.
  const selfRes = await dispatch('GET', `${SESSION_OWNER_PREFIX}/session-owned-by-sa/owner`, {
    cookie: 'dsh_dreammate_host=mac--superagent',
  });
  const selfBody = JSON.parse(selfRes.body);
  assert.equal(selfBody.self, true);
  assert.equal(selfBody.embedUrl, undefined);

  // 3. Invalid sessionId is rejected with 400.
  const badRes = await dispatch('GET', `${SESSION_OWNER_PREFIX}/bad%20id/owner`);
  assert.equal(badRes.status, 400);

  // 4. Embed route for superagent proxies HTML, injects embed boot, rewrites assets, and sets NO preference cookie.
  const embedSa = await dispatch('GET', `${EMBED_PREFIX}/mac--superagent/?__dm_session=session-owned-by-sa`, {
    accept: 'text/html',
  });
  assert.equal(embedSa.status, 200);
  assert.equal(embedSa.headers['set-cookie'], undefined);
  assert.match(embedSa.body, /src="\/__dreammate\/proxy\/mac--superagent\/app\.js"/);
  assert.match(embedSa.body, /__DSH_EMBED_MODE__/);

  // 5. Bidirectional embed: local `mac--desk` (no token) reuses incoming browser cookie cleanly,
  // strips `dsh_dreammate_host` to avoid shell-proxy self-loop, and preserves incoming Host so
  // origin-scoped local auth cookies pass admission instead of 401 -> redirect loop.
  const embedDesk = await dispatch('GET', `${EMBED_PREFIX}/mac--desk/?__dm_session=session-desk-1`, {
    accept: 'text/html',
    host: 'scott-mac.tailfb4720.ts.net:3080',
    cookie: 'dsh_session=local-browser-cookie; dsh_dreammate_host=mac--superagent',
  });
  assert.equal(embedDesk.status, 200);
  assert.match(embedDesk.body, /src="\/__dreammate\/proxy\/mac--desk\/app\.js"/);
  const deskHit = upstreamCookies.find((entry) => entry.cookie?.includes('dsh_session=local-browser-cookie'));
  assert.ok(deskHit, 'local embed must forward incoming browser session cookie when no dedicated token is configured');
  assert.ok(!deskHit.cookie.includes('dsh_dreammate_host='), 'local embed must strip switcher preference cookie to prevent proxy loop');
  assert.equal(deskHit.host, 'scott-mac.tailfb4720.ts.net:3080', 'local embed must preserve incoming Host header for origin-scoped auth cookies');
});
