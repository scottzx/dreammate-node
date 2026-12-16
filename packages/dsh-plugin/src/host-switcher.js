// DreamMate Host Switcher — an independently loadable DSH component embedded in
// the DreamMate bundle. It keeps one official DSH shell and switches the Host
// behind that shell between configured devices.
//
// Security model:
//   - The browser always talks to the local DSH origin.
//   - Every control and proxy request still passes the local Connection admission.
//   - Upstream launch tokens/cookies stay in the Host process and are never sent
//     to the browser or included in /__dreammate/hosts responses.
//   - Selecting a device is a preference cookie, not an authority grant: only ids
//     present in the resolved config can be selected.

import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import {
  DEFAULT_SLIM_CONFIG,
  isTaskToolName,
  loadWsModule,
  resolveSlimConfig,
  rewriteFollowOpenPayload,
  slimFollowFrame,
  slimSessionEvent,
} from '../yima-shared-loopback.mjs';

export const name = 'dreammate-host-switcher';
export const inject = ['connection', 'connection.authentication', 'webServer'];

export const CONTROL_PATH = '/__dreammate/hosts';
export const PROXY_PREFIX = '/__dreammate/proxy';
export const DEFAULT_COOKIE_NAME = 'dsh_dreammate_host';
const DATA_PATHS = ['/api', '/sidebar', '/git', '/pet'];
// The browser shell — HTML and every /plugins bundle — always comes from the
// local Host; the switcher only proxies data. A remote `pluginEvents/follow`
// stream would push that Host's own plugin graph into the shell, and the client
// would reconcile against it: unload plugins the remote lacks (including this
// switcher) and hot-replace others with revisions that only exist on the remote.
// Those script tags are not proxied, so they 404 and the page reports
// "plugins failed to sync". Keep the shell's plugin graph local.
export const SHELL_OWNED_STREAMS = new Set(['pluginEvents/follow']);
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'host', 'origin', 'referer',
  'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanText(value, field, { max = 512, optional = false } = {}) {
  if (optional && (value === undefined || value === null || value === '')) return undefined;
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\u0000-\u001f]/.test(value)) {
    throw new TypeError(`dreammate-host-switcher: ${field} must be a nonempty string of at most ${max} characters`);
  }
  return value.trim();
}

function resolveUrl(value, field) {
  const text = cleanText(value, field, { max: 2048 });
  let url;
  try { url = new URL(text); } catch { throw new TypeError(`dreammate-host-switcher: ${field} must be an absolute HTTP(S) URL`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(`dreammate-host-switcher: ${field} must use http or https`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new TypeError(`dreammate-host-switcher: ${field} must not contain credentials, query, or hash`);
  }
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.href.replace(/\/$/, '');
}

/** Validate row config without ever retaining unknown fields. */
export function resolveHostSwitcherConfig(raw = {}) {
  if (!isPlainObject(raw)) throw new TypeError('dreammate-host-switcher: config must be an object');
  const cookieName = cleanText(raw.cookieName ?? DEFAULT_COOKIE_NAME, 'cookieName', { max: 128 });
  if (!/^[A-Za-z0-9_.-]+$/.test(cookieName)) {
    throw new TypeError('dreammate-host-switcher: cookieName contains unsupported characters');
  }
  if (raw.devices !== undefined && !Array.isArray(raw.devices)) {
    throw new TypeError('dreammate-host-switcher: devices must be an array');
  }
  const seen = new Set();
  const devices = (raw.devices ?? []).map((item, index) => {
    if (!isPlainObject(item)) throw new TypeError(`dreammate-host-switcher: devices[${index}] must be an object`);
    const id = cleanText(item.id, `devices[${index}].id`, { max: 64 });
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
      throw new TypeError(`dreammate-host-switcher: device id ${JSON.stringify(id)} is invalid`);
    }
    if (seen.has(id)) throw new TypeError(`dreammate-host-switcher: duplicate device id ${id}`);
    seen.add(id);
    const token = cleanText(item.token, `devices[${index}].token`, { max: 4096, optional: true });
    const tokenFile = cleanText(item.tokenFile, `devices[${index}].tokenFile`, { max: 4096, optional: true });
    const cookie = cleanText(item.cookie, `devices[${index}].cookie`, { max: 8192, optional: true });
    if ([token, tokenFile, cookie].filter(Boolean).length > 1) {
      throw new TypeError(`dreammate-host-switcher: device ${id} must use only one of token, tokenFile, or cookie`);
    }
    return Object.freeze({
      id,
      label: cleanText(item.label ?? id, `devices[${index}].label`, { max: 128 }),
      url: resolveUrl(item.url, `devices[${index}].url`),
      local: item.local === true,
      ...(token ? { token } : {}),
      ...(tokenFile ? { tokenFile } : {}),
      ...(cookie ? { cookie } : {}),
    });
  });
  if (devices.length > 0 && !devices.some((device) => device.local)) {
    devices[0] = Object.freeze({ ...devices[0], local: true });
  }
  // A phone on a slow link should not receive the same history window as a
  // desktop. The window is a request-time budget, so it has to be resolved here
  // and handed to the proxy rather than trimmed after the bytes arrive.
  const slim = resolveSlimConfig(raw.slim);
  return Object.freeze({ cookieName, devices: Object.freeze(devices), slim });
}

export function parseCookies(header = '') {
  const cookies = new Map();
  for (const part of String(header).split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (key) cookies.set(key, value);
  }
  return cookies;
}

export function activeDeviceId(request, config) {
  const selected = parseCookies(request.headers?.cookie).get(config.cookieName);
  if (selected && config.devices.some((device) => device.id === selected)) return selected;
  return (config.devices.find((device) => device.local) ?? config.devices[0])?.id;
}

export function publicDevice(device) {
  return { id: device.id, label: device.label, local: device.local };
}

/** Remove the proxy mount and return the upstream path, including its query. */
export function upstreamTarget(requestUrl, deviceId, proxyPrefix = PROXY_PREFIX) {
  const incoming = new URL(requestUrl, 'http://dreammate-switcher.invalid');
  const mount = `${proxyPrefix}/${encodeURIComponent(deviceId)}`;
  if (incoming.pathname === mount) return `/${incoming.search}`;
  if (!incoming.pathname.startsWith(`${mount}/`)) return undefined;
  return `${incoming.pathname.slice(mount.length)}${incoming.search}`;
}

/** Paths whose bytes must come from the selected Host rather than the local shell. */
export function isDataPath(pathname) {
  return DATA_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));
}

function injectIntoHead(html, script) {
  if (typeof html !== 'string') return html;
  const marker = /<head(?:\s[^>]*)?>/i.exec(html);
  if (marker) {
    const at = marker.index + marker[0].length;
    return `${html.slice(0, at)}\n${script}\n${html.slice(at)}`;
  }
  return `${script}\n${html}`;
}

/**
 * Build the parse-time transport patch. It runs before the DSH client boots, so
 * HTTP RPC and the Gateway WebSocket both reach the selected Host on first load.
 */
export function buildBootScript(config) {
  const local = config.devices.find((device) => device.local) ?? config.devices[0];
  const bootstrap = {
    cookieName: config.cookieName,
    localDeviceId: local?.id,
    devices: config.devices.map(publicDevice),
  };
  const serialized = JSON.stringify(bootstrap).replace(/</g, '\\u003c');
  return `<script>(function(){
  var cfg=${serialized};
  var match=document.cookie.match(new RegExp('(?:^|; )'+cfg.cookieName+'=([^;]*)'));
  var active=match?decodeURIComponent(match[1]):cfg.localDeviceId;
  if(!cfg.devices.some(function(d){return d.id===active;})) active=cfg.localDeviceId;
  var remote=active && active!==cfg.localDeviceId;
  window.__DSH_HOST_SWITCHER__={activeDeviceId:active,localDeviceId:cfg.localDeviceId,devices:cfg.devices};
  if(!remote) return;
  var prefix=${JSON.stringify(PROXY_PREFIX)}+'/'+encodeURIComponent(active);
  function pathOf(raw){try{return new URL(raw,location.href)}catch(e){return null}}
  function dataPath(path){return ['/api','/sidebar','/git','/pet'].some(function(p){return path===p||path.indexOf(p+'/')===0})}
  function rewrite(raw){
    var u=pathOf(raw); if(!u) return raw;
    var socketScheme=u.protocol==='ws:'||u.protocol==='wss:';
    var webScheme=u.protocol==='http:'||u.protocol==='https:';
    if(!socketScheme&&!webScheme) return raw;
    if(u.host!==location.host) return raw;
    if(!dataPath(u.pathname)) return raw;
    u.pathname=prefix+u.pathname; return u.href;
  }
  var originalFetch=window.fetch;
  window.fetch=function(input,init){
    if(typeof input==='string'||input instanceof URL) return originalFetch.call(window,rewrite(input),init);
    if(input instanceof Request){var next=rewrite(input.url); return originalFetch.call(window,next===input.url?input:new Request(next,input),init)}
    return originalFetch.call(window,input,init);
  };
  var OriginalWebSocket=window.WebSocket;
  if(OriginalWebSocket) window.WebSocket=function(url,protocols){return new OriginalWebSocket(rewrite(url),protocols)};
  if(window.WebSocket){window.WebSocket.prototype=OriginalWebSocket.prototype;Object.setPrototypeOf(window.WebSocket,OriginalWebSocket)}
  var OriginalEventSource=window.EventSource;
  if(OriginalEventSource) window.EventSource=function(url,options){return new OriginalEventSource(rewrite(url),options)};
  if(window.EventSource){window.EventSource.prototype=OriginalEventSource.prototype;Object.setPrototypeOf(window.EventSource,OriginalEventSource)}
  window.__DSH_TRANSPORT__=window.__DSH_TRANSPORT__||{};
  var originalCreateWebSocket=window.__DSH_TRANSPORT__.createWebSocket;
  if(OriginalWebSocket) window.__DSH_TRANSPORT__.createWebSocket=function(url){
    var next=rewrite(url);
    return originalCreateWebSocket?originalCreateWebSocket(next):new OriginalWebSocket(next);
  };
  window.__DSH_TRANSPORT__.ownsHost=true;
})();</script>`;
}

export function injectBootScript(html, config) {
  return injectIntoHead(html, buildBootScript(config));
}

function sendJson(response, status, body) {
  const payload = JSON.stringify(body);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  response.end(payload);
}

function setSelectionCookie(response, config, deviceId, secure) {
  const value = encodeURIComponent(deviceId);
  response.setHeader('set-cookie',
    `${config.cookieName}=${value}; Path=/; Max-Age=31536000; SameSite=Strict${secure ? '; Secure' : ''}`);
}

function requestModule(url) {
  return url.protocol === 'https:' ? httpsRequest : httpRequest;
}

function cookieFromSetCookie(values) {
  const pairs = [];
  for (const value of values) {
    const first = String(value).split(';', 1)[0];
    if (first) pairs.push(first);
  }
  return pairs.join('; ');
}

/** Create the testable proxy core used by the DSH row. */
export function createHostSwitcher(config, {
  readTokenFile = (path) => readFile(path, 'utf8'),
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
  slimConfig = DEFAULT_SLIM_CONFIG,
} = {}) {
  const cookieCache = new Map();

  async function authorize(device, force = false) {
    if (device.cookie) return device.cookie;
    if (!force && cookieCache.has(device.id)) return cookieCache.get(device.id);
    const token = device.token ?? (device.tokenFile ? (await readTokenFile(device.tokenFile)).trim() : undefined);
    if (!token) throw new Error(`device ${device.id} has no upstream credential`);
    const connect = new URL('/connect', device.url);
    connect.searchParams.set('token', token);
    connect.searchParams.set('interactions', 'answer');
    const response = await fetchImpl(connect, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (response.status < 300 || response.status >= 400) {
      throw new Error(`device ${device.id} credential exchange failed with HTTP ${response.status}`);
    }
    const values = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
    const cookie = cookieFromSetCookie(values);
    if (!cookie) throw new Error(`device ${device.id} credential exchange returned no cookie`);
    cookieCache.set(device.id, cookie);
    return cookie;
  }

  function targetUrl(device, path) {
    const url = new URL(device.url);
    const incoming = new URL(path, 'http://dreammate-switcher.invalid');
    url.pathname = incoming.pathname;
    url.search = incoming.search;
    return url;
  }

  function proxyHttp(request, response, device, path, attempt = 0) {
    const target = targetUrl(device, path);
    void authorize(device).then((cookie) => {
      const headers = {};
      for (const [key, value] of Object.entries(request.headers)) {
        if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue;
        headers[key] = value;
      }
      headers.host = target.host;
      headers.origin = target.origin;
      headers.referer = `${target.origin}/`;
      headers.cookie = cookie;
      const upstream = requestModule(target)(target, {
        method: request.method,
        headers,
      }, (upstreamResponse) => {
        if (upstreamResponse.statusCode === 401) {
          cookieCache.delete(device.id);
          if (attempt === 0 && (request.method === 'GET' || request.method === 'HEAD')) {
            upstreamResponse.resume();
            proxyHttp(request, response, device, path, 1);
            return;
          }
        }
        const responseHeaders = { ...upstreamResponse.headers };
        delete responseHeaders['set-cookie'];
        response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.statusMessage, responseHeaders);
        upstreamResponse.pipe(response);
      });
      upstream.on('error', () => {
        if (!response.headersSent) sendJson(response, 502, { error: `upstream ${device.id} is unavailable` });
        else response.destroy();
      });
      request.on('aborted', () => upstream.destroy());
      response.on('close', () => { if (!response.writableEnded) upstream.destroy(); });
      if (request.method !== 'GET' && request.method !== 'HEAD') request.pipe(upstream);
      else upstream.end();
    }).catch((error) => {
      if (!response.headersSent) sendJson(response, 502, { error: `upstream ${device.id} authentication failed: ${error instanceof Error ? error.message : String(error)}` });
      else response.destroy();
    });
  }

  function proxyUpgradeRaw(request, socket, head, device, target, cookie) {
    const headers = {};
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined || ['host', 'origin', 'referer', 'cookie', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].includes(key.toLowerCase())) continue;
      headers[key] = value;
    }
    headers.host = target.host;
    headers.origin = target.origin;
    headers.cookie = cookie;
    const upstream = requestModule(target)(target, { method: 'GET', headers }, (upstreamResponse) => {
      socket.write(`HTTP/1.1 ${upstreamResponse.statusCode ?? 502} ${upstreamResponse.statusMessage ?? ''}\r\n`);
      for (let i = 0; i < upstreamResponse.rawHeaders.length; i += 2) {
        socket.write(`${upstreamResponse.rawHeaders[i]}: ${upstreamResponse.rawHeaders[i + 1]}\r\n`);
      }
      socket.write('\r\n');
      upstreamResponse.pipe(socket);
    });
    upstream.on('upgrade', (upstreamResponse, upstreamSocket, upstreamHead) => {
      socket.write(`HTTP/1.1 ${upstreamResponse.statusCode ?? 101} ${upstreamResponse.statusMessage ?? 'Switching Protocols'}\r\n`);
      for (let i = 0; i < upstreamResponse.rawHeaders.length; i += 2) {
        socket.write(`${upstreamResponse.rawHeaders[i]}: ${upstreamResponse.rawHeaders[i + 1]}\r\n`);
      }
      socket.write('\r\n');
      if (upstreamHead.length) upstreamSocket.write(upstreamHead);
      if (head.length) upstreamSocket.write(head);
      socket.pipe(upstreamSocket).pipe(socket);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
    socket.on('close', () => upstream.destroy());
    upstream.end();
  }

  async function proxyUpgradeSlim(request, socket, head, device, target, cookie) {
    const wsModule = await loadWsModule();
    if (!wsModule) return false;
    const { WebSocket, WebSocketServer } = wsModule;
    const server = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    const streams = new Map();
    const pending = [];
    let upstream;
    let downstream;
    const textOf = (data) => Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');

    const forwardClient = (data) => {
      if (!upstream || upstream.readyState !== WebSocket.OPEN) {
        pending.push(data);
        return;
      }
      let message;
      const text = textOf(data);
      try { message = JSON.parse(text); } catch { upstream.send(data); return; }
      // A shell-owned stream never reached the Host, so its cancel/end must not be
      // forwarded either; just drop the bookkeeping.
      if ((message?.type === 'cancel' || message?.type === 'end')
          && streams.get(message.streamId)?.shellOwned) {
        streams.delete(message.streamId);
        return;
      }
      if (message?.type === 'open') {
        if (SHELL_OWNED_STREAMS.has(message.endpoint)) {
          // The mux protocol has no server-side `open` ack: a Host only ever sends
          // `item` / `error` / `end`. Replying with anything else makes the client
          // treat it as an invalid frame, fail every stream and close the socket
          // with 4002 — so this stream simply stays open and silent.
          streams.set(message.streamId, { endpoint: message.endpoint, shellOwned: true, preservedTaskCalls: new Set() });
          return;
        }
        streams.set(message.streamId, { endpoint: message.endpoint, preservedTaskCalls: new Set() });
        if (message.endpoint === 'session/follow' && slimConfig.enabled) {
          message = { ...message, payload: rewriteFollowOpenPayload(message.payload, slimConfig) };
        }
      }
      upstream.send(JSON.stringify(message));
    };

    server.handleUpgrade(request, socket, head, (ws) => {
      downstream = ws;
      const url = new URL(target);
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      upstream = new WebSocket(url, {
        perMessageDeflate: false,
        headers: { host: target.host, origin: target.origin, cookie },
      });
      upstream.on('open', () => {
        while (pending.length) forwardClient(pending.shift());
      });
      upstream.on('message', (data) => {
        let message;
        const text = textOf(data);
        try { message = JSON.parse(text); } catch { downstream.send(data); return; }
        const stream = streams.get(message.streamId);
        if (stream?.shellOwned) return;
        if (message?.type === 'item' && stream?.endpoint === 'session/follow' && slimConfig.enabled) {
          message = { ...message, value: slimFollowFrame(message.value, slimConfig) };
        } else if (message?.type === 'item' && stream?.endpoint === 'session/observeEvent'
            && message.value?.type === 'event' && message.value.event) {
          const event = message.value.event;
          if (event.type === 'tool/call' && slimConfig.preserveTaskTools && isTaskToolName(event.data?.name)) {
            stream.preservedTaskCalls.add(String(event.data.callId));
          }
          const nextEvent = slimConfig.enabled
            ? slimSessionEvent(event, slimConfig, stream.preservedTaskCalls)
            : event;
          message = { ...message, value: { ...message.value, event: nextEvent } };
        }
        downstream.send(JSON.stringify(message));
      });
      downstream.on('message', forwardClient);
      downstream.on('close', () => { upstream.close(); server.close(); });
      upstream.on('close', () => { downstream.close(); server.close(); });
      downstream.on('error', () => upstream.terminate());
      upstream.on('error', () => downstream.terminate());
    });
    return true;
  }

  function proxyUpgrade(request, socket, head, device, path) {
    const target = targetUrl(device, path);
    void authorize(device).then(async (cookie) => {
      // The mux always goes through the JSON proxy: it owns stream bookkeeping and
      // keeps SHELL_OWNED_STREAMS effective. `slim` only decides whether payloads
      // are trimmed inside that layer — tying the proxy itself to the slim switch
      // would silently re-open the shell to a remote plugin graph.
      if (path === '/api/remote.mux') {
        try {
          if (await proxyUpgradeSlim(request, socket, head, device, target, cookie)) return;
        } catch {
          // Fall back to transparent upgrade when the optional ws module is unavailable.
        }
      }
      proxyUpgradeRaw(request, socket, head, device, target, cookie);
    }).catch(() => socket.destroy());
  }

  return { authorize, proxyHttp, proxyUpgrade, cookieCache };
}

function admissionRejection(admission) {
  return admission && typeof admission === 'object' && 'rejection' in admission ? admission.rejection : undefined;
}

function socketError(socket, status, reason) {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

/** DSH Host row: control API, authenticated reverse proxy, and boot injection. */
export async function apply(ctx, rawConfig = {}) {
  const config = resolveHostSwitcherConfig(rawConfig);
  const switcher = createHostSwitcher(config, { slimConfig: config.slim });

  function requireAdmission(request, response) {
    const admission = ctx.connection.admit(request);
    const rejection = admissionRejection(admission);
    if (rejection !== undefined) {
      if (typeof response.writeHead === 'function') {
        response.writeHead(rejection);
        response.end(rejection === 401 ? 'unauthorized' : 'forbidden');
      } else {
        const reason = rejection === 401 ? 'unauthorized' : 'forbidden';
        socketError(response, rejection, reason);
      }
      return false;
    }
    return true;
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'exact',
    path: CONTROL_PATH,
    handler(request, response) {
      if (!requireAdmission(request, response)) return;
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendJson(response, 405, { error: 'method not allowed' });
        return;
      }
      sendJson(response, 200, {
        devices: config.devices.map(publicDevice),
        activeDeviceId: activeDeviceId(request, config),
      });
    },
  }));

  for (const device of config.devices) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: `${CONTROL_PATH}/${encodeURIComponent(device.id)}/activate`,
      handler(request, response) {
        if (!requireAdmission(request, response)) return;
        if (request.method !== 'POST') {
          sendJson(response, 405, { error: 'method not allowed' });
          return;
        }
        setSelectionCookie(response, config, device.id, ctx.webServer.protocol === 'https:');
        sendJson(response, 200, { ok: true, activeDeviceId: device.id });
      },
    }));
    ctx.effect(() => ctx.webServer.registerUpgrade({
      path: `${PROXY_PREFIX}/${encodeURIComponent(device.id)}/api/remote.mux`,
      handler(request, socket, head) {
        if (!requireAdmission(request, socket)) return;
        switcher.proxyUpgrade(request, socket, head, device, '/api/remote.mux');
      },
    }));
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PROXY_PREFIX,
    handler(request, response) {
      if (!requireAdmission(request, response)) return;
      const match = /^\/__dreammate\/proxy\/([^/]+)(\/.*)?$/.exec(new URL(request.url ?? '/', 'http://invalid').pathname);
      const device = match && config.devices.find((item) => item.id === decodeURIComponent(match[1]));
      if (!device) {
        sendJson(response, 404, { error: 'unknown device' });
        return;
      }
      const path = upstreamTarget(request.url, device.id);
      if (!path) {
        sendJson(response, 404, { error: 'invalid proxy path' });
        return;
      }
      switcher.proxyHttp(request, response, device, path);
    },
  }));

  ctx.effect(() => ctx.webServer.tapIndex((html) => injectBootScript(html, config)));
}
