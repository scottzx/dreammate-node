// DreamMate Host Switcher — an independently loadable DSH component embedded in
// the DreamMate bundle. It keeps one official DSH origin and switches the Host
// (and optional profile) behind it between configured devices and profiles.
//
// Security model:
//   - The browser always talks to the local DSH origin.
//   - Every control and proxy request still passes the local Connection admission.
//   - Upstream launch tokens/cookies stay in the Host process and are never sent
//     to the browser or included in /__dreammate/hosts responses.
//   - Selecting a device/profile is a preference cookie, not an authority grant:
//     only keys present in the resolved config can be selected.

import { readFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { gunzip as gunzipCb, brotliDecompress as brotliDecompressCb, inflate as inflateCb } from 'node:zlib';
import { promisify } from 'node:util';
import { loadWsModule } from '../yima-shared-loopback.mjs';
import { createSessionLockResolver, isValidSessionId } from './session-lock-owner.js';

const gunzipAsync = promisify(gunzipCb);
const brotliDecompressAsync = promisify(brotliDecompressCb);
const inflateAsync = promisify(inflateCb);

export const name = 'dreammate-host-switcher';
export const inject = ['connection', 'connection.authentication', 'webServer'];

export const CONTROL_PATH = '/__dreammate/hosts';
export const PROXY_PREFIX = '/__dreammate/proxy';
export const EMBED_PREFIX = '/__dreammate/embed';
export const SESSION_OWNER_PREFIX = '/__dreammate/sessions';
export const SWITCHER_PREFIX = '/__dreammate/';
export const DEFAULT_COOKIE_NAME = 'dsh_dreammate_host';
export const DEFAULT_PROFILE_ID = 'default';
const VALID_MODES = new Set(['data', 'shell']);
const DATA_PATHS = ['/api', '/sidebar', '/git', '/pet'];
// The browser shell — HTML and every /plugins bundle — always comes from the
// local Host in `data` mode; the switcher only proxies data. A remote
// `pluginEvents/follow` stream would push that Host's own plugin graph into the
// shell, and the client would reconcile against it: unload plugins the remote
// lacks (including this switcher) and hot-replace others with revisions that
// only exist on the remote. In `shell` mode the entire origin (HTML, /plugins,
// /assets, /orchestrator, etc.) comes from the target profile, so
// `pluginEvents/follow` MUST pass through.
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

function validateId(value, field) {
  const id = cleanText(value, field, { max: 64 });
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id)) {
    throw new TypeError(`dreammate-host-switcher: ${field} ${JSON.stringify(id)} is invalid`);
  }
  return id;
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

function readCredential(item, fieldPrefix) {
  const token = cleanText(item.token, `${fieldPrefix}.token`, { max: 4096, optional: true });
  const tokenFile = cleanText(item.tokenFile, `${fieldPrefix}.tokenFile`, { max: 4096, optional: true });
  const cookie = cleanText(item.cookie, `${fieldPrefix}.cookie`, { max: 8192, optional: true });
  if ([token, tokenFile, cookie].filter(Boolean).length > 1) {
    throw new TypeError(`dreammate-host-switcher: ${fieldPrefix} must use only one of token, tokenFile, or cookie`);
  }
  if (token) return { token };
  if (tokenFile) return { tokenFile };
  if (cookie) return { cookie };
  return {};
}

function resolveMode(rawMode, field) {
  if (rawMode === undefined || rawMode === null || rawMode === '') return 'data';
  if (typeof rawMode !== 'string' || !VALID_MODES.has(rawMode)) {
    throw new TypeError(`dreammate-host-switcher: ${field} must be "data" or "shell"`);
  }
  return rawMode;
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
  const seenDevices = new Set();
  const seenTargetKeys = new Set();
  const flatTargets = [];

  const devices = (raw.devices ?? []).map((item, index) => {
    if (!isPlainObject(item)) throw new TypeError(`dreammate-host-switcher: devices[${index}] must be an object`);
    const id = validateId(item.id, `devices[${index}].id`);
    if (seenDevices.has(id)) throw new TypeError(`dreammate-host-switcher: duplicate device id ${id}`);
    seenDevices.add(id);
    const label = cleanText(item.label ?? id, `devices[${index}].label`, { max: 128 });
    const deviceLocal = item.local === true;
    const deviceCred = readCredential(item, `devices[${index}]`);

    const hasProfiles = item.profiles !== undefined;
    let profiles;
    let defaultProfile;

    if (hasProfiles) {
      if (!Array.isArray(item.profiles) || item.profiles.length === 0) {
        throw new TypeError(`dreammate-host-switcher: devices[${index}].profiles must be a non-empty array`);
      }
      const seenProfiles = new Set();
      profiles = item.profiles.map((profRaw, pIndex) => {
        if (!isPlainObject(profRaw)) {
          throw new TypeError(`dreammate-host-switcher: devices[${index}].profiles[${pIndex}] must be an object`);
        }
        const profileId = validateId(profRaw.id, `devices[${index}].profiles[${pIndex}].id`);
        if (seenProfiles.has(profileId)) {
          throw new TypeError(`dreammate-host-switcher: duplicate profile id ${profileId} in device ${id}`);
        }
        seenProfiles.add(profileId);
        const targetKey = `${id}--${profileId}`;
        if (seenTargetKeys.has(targetKey)) {
          throw new TypeError(`dreammate-host-switcher: duplicate target key ${targetKey}`);
        }
        seenTargetKeys.add(targetKey);
        const profCred = readCredential(profRaw, `devices[${index}].profiles[${pIndex}]`);
        const mergedCred = Object.keys(profCred).length > 0 ? profCred : deviceCred;
        const mode = resolveMode(profRaw.mode ?? item.mode, `devices[${index}].profiles[${pIndex}].mode`);
        const profile = {
          id: profileId,
          targetKey,
          deviceId: id,
          deviceLabel: label,
          label: cleanText(profRaw.label ?? profileId, `devices[${index}].profiles[${pIndex}].label`, { max: 128 }),
          url: resolveUrl(profRaw.url, `devices[${index}].profiles[${pIndex}].url`),
          local: profRaw.local === true,
          mode,
          ...mergedCred,
        };
        return profile;
      });
      if (item.defaultProfile !== undefined && item.defaultProfile !== null && item.defaultProfile !== '') {
        defaultProfile = validateId(item.defaultProfile, `devices[${index}].defaultProfile`);
        if (!profiles.some((p) => p.id === defaultProfile)) {
          throw new TypeError(`dreammate-host-switcher: devices[${index}].defaultProfile ${JSON.stringify(defaultProfile)} not found in profiles`);
        }
      } else {
        defaultProfile = (profiles.find((p) => p.local) ?? profiles[0]).id;
      }
      // If device says local: true and none of its profiles explicitly set local: true,
      // promote only its defaultProfile so sibling profiles on the same machine remain proxied.
      if (deviceLocal && !profiles.some((p) => p.local)) {
        profiles = profiles.map((p) => (p.id === defaultProfile ? { ...p, local: true } : p));
      }
    } else {
      const targetKey = id;
      if (seenTargetKeys.has(targetKey)) {
        throw new TypeError(`dreammate-host-switcher: duplicate target key ${targetKey}`);
      }
      seenTargetKeys.add(targetKey);
      const mode = resolveMode(item.mode, `devices[${index}].mode`);
      defaultProfile = DEFAULT_PROFILE_ID;
      profiles = [{
        id: DEFAULT_PROFILE_ID,
        targetKey,
        deviceId: id,
        deviceLabel: label,
        label,
        url: resolveUrl(item.url, `devices[${index}].url`),
        local: deviceLocal,
        mode,
        ...deviceCred,
      }];
    }

    return {
      id,
      label,
      local: deviceLocal,
      defaultProfile,
      hasExplicitProfiles: hasProfiles,
      profiles,
    };
  });

  // Collect all targets and guarantee exactly one local shell target when devices are present.
  let hasLocalTarget = devices.some((d) => d.profiles.some((p) => p.local));
  if (devices.length > 0 && !hasLocalTarget) {
    const firstDevice = devices[0];
    const defaultId = firstDevice.defaultProfile;
    firstDevice.profiles = firstDevice.profiles.map((p) => (p.id === defaultId ? { ...p, local: true } : p));
    firstDevice.local = true;
    hasLocalTarget = true;
  }

  // Build frozen devices + flat targets lookup. Keep top-level url on legacy devices
  // so existing code/tests inspecting resolved.devices[i].url continue to work.
  const frozenDevices = devices.map((device) => {
    const frozenProfiles = Object.freeze(device.profiles.map((p) => Object.freeze(p)));
    for (const p of frozenProfiles) flatTargets.push(p);
    const defaultTarget = frozenProfiles.find((p) => p.id === device.defaultProfile) ?? frozenProfiles[0];
    const deviceLocal = device.local || frozenProfiles.some((p) => p.local);
    return Object.freeze({
      id: device.id,
      label: device.label,
      local: deviceLocal,
      defaultProfile: device.defaultProfile,
      url: defaultTarget.url,
      mode: defaultTarget.mode,
      ...(defaultTarget.token ? { token: defaultTarget.token } : {}),
      ...(defaultTarget.tokenFile ? { tokenFile: defaultTarget.tokenFile } : {}),
      ...(defaultTarget.cookie ? { cookie: defaultTarget.cookie } : {}),
      profiles: frozenProfiles,
    });
  });

  // Slimming is owned centrally by yima-shared-loopback (the web/remote entry)
  // so switched remote Hosts follow the exact same trimming & compression policy
  // as the local Host without maintaining a second slimming layer here.
  return Object.freeze({
    cookieName,
    devices: Object.freeze(frozenDevices),
    targets: Object.freeze(flatTargets),
  });
}

export function isSwitcherPath(pathname) {
  return pathname === CONTROL_PATH || pathname.startsWith(SWITCHER_PREFIX);
}

export function parseCookies(header = '') {
  const cookies = new Map();
  for (const part of String(header).split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const key = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (key) {
      try { cookies.set(key, decodeURIComponent(value)); } catch { cookies.set(key, value); }
    }
  }
  return cookies;
}

/** Find a target by exact targetKey, or fall back to device.id -> defaultProfile. */
export function resolveTarget(config, rawKey) {
  if (!rawKey) return undefined;
  const targets = config.targets ?? [];
  const exact = targets.find((t) => t.targetKey === rawKey);
  if (exact) return exact;
  const device = (config.devices ?? []).find((d) => d.id === rawKey);
  if (!device) return undefined;
  return device.profiles?.find((p) => p.id === device.defaultProfile) ?? device.profiles?.[0];
}

export function localTarget(config) {
  const targets = config.targets ?? [];
  return targets.find((t) => t.local) ?? targets[0];
}

export function activeTarget(request, config) {
  const selected = parseCookies(request.headers?.cookie).get(config.cookieName);
  return resolveTarget(config, selected) ?? localTarget(config);
}

export function activeTargetKey(request, config) {
  return activeTarget(request, config)?.targetKey;
}

export function activeDeviceId(request, config) {
  return activeTarget(request, config)?.deviceId;
}

export function publicTarget(target) {
  return {
    id: target.id,
    targetKey: target.targetKey,
    deviceId: target.deviceId,
    label: target.label,
    local: target.local,
    mode: target.mode,
  };
}

export function publicDevice(device) {
  const profiles = Array.isArray(device.profiles) ? device.profiles.map(publicTarget) : undefined;
  const base = { id: device.id, label: device.label, local: device.local };
  // Preserve legacy 3-field shape for single-profile devices with implicit default id
  // so existing callers checking strict equality keep passing.
  if (profiles && !(profiles.length === 1 && profiles[0].id === DEFAULT_PROFILE_ID && profiles[0].targetKey === device.id)) {
    return {
      ...base,
      defaultProfile: device.defaultProfile,
      profiles,
    };
  }
  return base;
}

function publicBootstrap(config) {
  const local = localTarget(config);
  const devices = config.devices.map((device) => ({
    id: device.id,
    label: device.label,
    local: device.local,
    defaultProfile: device.defaultProfile,
    profiles: (device.profiles ?? []).map(publicTarget),
  }));
  return {
    cookieName: config.cookieName,
    controlPath: CONTROL_PATH,
    proxyPrefix: PROXY_PREFIX,
    embedPrefix: EMBED_PREFIX,
    sessionOwnerPrefix: SESSION_OWNER_PREFIX,
    localTargetKey: local?.targetKey,
    localDeviceId: local?.deviceId,
    devices,
  };
}

/** Build the same-origin stateless embed URL for any configured device/profile target. */
export function buildEmbedUrl(targetKey, sessionId = '') {
  const base = `${EMBED_PREFIX}/${encodeURIComponent(String(targetKey))}/`;
  if (sessionId && isValidSessionId(sessionId)) {
    return `${base}?__dm_session=${encodeURIComponent(sessionId)}`;
  }
  return base;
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
 * Build the parse-time transport patch for `data` mode. It runs before the DSH
 * client boots, so HTTP RPC and the Gateway WebSocket both reach the selected
 * Host on first load.
 */
export function buildBootScript(config) {
  const bootstrap = publicBootstrap(config);
  const serialized = JSON.stringify(bootstrap).replace(/</g, '\\u003c');
  return `<script>(function(){
  var cfg=${serialized};
  var flat=[];
  var byKey={};
  var byDevice={};
  cfg.devices.forEach(function(d){
    var def=null;
    (d.profiles||[]).forEach(function(p){
      flat.push(p);
      byKey[p.targetKey]=p;
      if(p.id===d.defaultProfile) def=p;
    });
    byDevice[d.id]=def||(d.profiles&&d.profiles[0])||null;
  });
  var match=document.cookie.match(new RegExp('(?:^|; )'+cfg.cookieName+'=([^;]*)'));
  var rawActive=match?decodeURIComponent(match[1]):cfg.localTargetKey;
  var target=byKey[rawActive]||byDevice[rawActive]||byKey[cfg.localTargetKey]||flat[0];
  var active=target?target.targetKey:cfg.localTargetKey;
  var activeDevice=target?target.deviceId:cfg.localDeviceId;
  var activeProfile=target?target.id:undefined;
  window.__DSH_HOST_SWITCHER__={
    activeTargetKey:active,
    activeDeviceId:activeDevice,
    activeProfileId:activeProfile,
    localTargetKey:cfg.localTargetKey,
    localDeviceId:cfg.localDeviceId,
    controlPath:cfg.controlPath,
    proxyPrefix:cfg.proxyPrefix,
    embedPrefix:cfg.embedPrefix,
    sessionOwnerPrefix:cfg.sessionOwnerPrefix,
    mode:target?target.mode:'data',
    devices:cfg.devices,
    buildEmbedUrl:function(tk,sid){
      var base=cfg.embedPrefix+'/'+encodeURIComponent(String(tk||''))+'/';
      return sid?(base+'?__dm_session='+encodeURIComponent(String(sid))):base;
    },
    resolveSessionOwner:function(sid,opts){
      if(!sid) return Promise.resolve({ok:false,owned:false});
      var q=(opts&&opts.fresh)?'?fresh=1':'';
      return fetch(cfg.sessionOwnerPrefix+'/'+encodeURIComponent(String(sid))+'/owner'+q,{credentials:'same-origin'})
        .then(function(r){return r.ok?r.json():{ok:false,owned:false};})
        .catch(function(){return {ok:false,owned:false};});
    }
  };
  if(!target||target.local||target.mode==='shell') return;
  var prefix=cfg.proxyPrefix+'/'+encodeURIComponent(active);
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

/**
 * Build the parse-time WebSocket patch for `shell` mode. HTTP paths stay at
 * root (proxied server-side by cookie so /orchestrator/* passes through and
 * /api/session/* still hits yima-shared-loopback slimming). Only
 * /api/remote.mux WS is rewritten onto /__dreammate/proxy/<targetKey>/... so
 * yima-shared-loopback keeps applying conversation slimming, deflate level 6,
 * and 15s heartbeats on the proxied mux.
 */
export function buildShellBootScript(config, target) {
  const bootstrap = publicBootstrap(config);
  const state = {
    ...bootstrap,
    activeTargetKey: target.targetKey,
    activeDeviceId: target.deviceId,
    activeProfileId: target.id,
    activeMode: 'shell',
  };
  const serialized = JSON.stringify(state).replace(/</g, '\\u003c');
  return `<script>(function(){
  var cfg=${serialized};
  window.__DSH_HOST_SWITCHER__={
    activeTargetKey:cfg.activeTargetKey,
    activeDeviceId:cfg.activeDeviceId,
    activeProfileId:cfg.activeProfileId,
    localTargetKey:cfg.localTargetKey,
    localDeviceId:cfg.localDeviceId,
    controlPath:cfg.controlPath,
    proxyPrefix:cfg.proxyPrefix,
    embedPrefix:cfg.embedPrefix,
    sessionOwnerPrefix:cfg.sessionOwnerPrefix,
    mode:'shell',
    devices:cfg.devices,
    buildEmbedUrl:function(tk,sid){
      var base=cfg.embedPrefix+'/'+encodeURIComponent(String(tk||''))+'/';
      return sid?(base+'?__dm_session='+encodeURIComponent(String(sid))):base;
    },
    resolveSessionOwner:function(sid,opts){
      if(!sid) return Promise.resolve({ok:false,owned:false});
      var q=(opts&&opts.fresh)?'?fresh=1':'';
      return fetch(cfg.sessionOwnerPrefix+'/'+encodeURIComponent(String(sid))+'/owner'+q,{credentials:'same-origin'})
        .then(function(r){return r.ok?r.json():{ok:false,owned:false};})
        .catch(function(){return {ok:false,owned:false};});
    }
  };
  var muxPrefix=cfg.proxyPrefix+'/'+encodeURIComponent(cfg.activeTargetKey);
  function rewriteMux(raw){
    try{
      var u=new URL(raw,location.href);
      if(u.protocol!=='ws:'&&u.protocol!=='wss:'&&u.protocol!=='http:'&&u.protocol!=='https:') return raw;
      if(u.host!==location.host) return raw;
      if(u.pathname!=='/api/remote.mux') return raw;
      u.pathname=muxPrefix+'/api/remote.mux';
      return u.href;
    }catch(e){return raw;}
  }
  var OriginalWebSocket=window.WebSocket;
  if(OriginalWebSocket){
    window.WebSocket=function(url,protocols){return new OriginalWebSocket(rewriteMux(url),protocols);};
    window.WebSocket.prototype=OriginalWebSocket.prototype;
    Object.setPrototypeOf(window.WebSocket,OriginalWebSocket);
  }
  window.__DSH_TRANSPORT__=window.__DSH_TRANSPORT__||{};
  var originalCreateWebSocket=window.__DSH_TRANSPORT__.createWebSocket;
  if(OriginalWebSocket){
    window.__DSH_TRANSPORT__.createWebSocket=function(url){
      var next=rewriteMux(url);
      return originalCreateWebSocket?originalCreateWebSocket(next):new OriginalWebSocket(next);
    };
  }
  window.__DSH_TRANSPORT__.ownsHost=true;
})();</script>`;
}

/**
 * Zero-dependency floating switcher injected into `shell` mode HTML so users
 * can always switch back to another device/profile even when the target profile
 * does not ship dreammate-host-switcher or its React UI.
 */
export function buildShellSwitcherScript(config, target) {
  const payload = {
    controlPath: CONTROL_PATH,
    activeTargetKey: target.targetKey,
    activeDeviceId: target.deviceId,
    activeProfileId: target.id,
    activeDeviceLabel: target.deviceLabel,
    activeProfileLabel: target.label,
    devices: publicBootstrap(config).devices,
  };
  const serialized = JSON.stringify(payload).replace(/</g, '\\u003c');
  return `<script>(function(){
  var state=${serialized};
  if(!state.devices||!state.devices.length) return;
  if(document.getElementById('__dm_shell_switcher__')) return;
  function mount(){
    if(document.getElementById('__dm_shell_switcher__')||!document.body) return;
    var style=document.createElement('style');
    style.textContent=[
      '#__dm_shell_switcher__{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;font-size:12px;color:var(--dsw-alias-label-primary,#1f2937);}',
      '#__dm_shell_switcher__ *{box-sizing:border-box;}',
      '#__dm_shell_switcher__.dms-docked{position:relative;width:100%;min-width:0;padding:0;}',
      '#__dm_shell_switcher__.dms-floating{position:fixed;left:12px;bottom:12px;z-index:2147483000;}',
      '.dms-trigger{display:flex;align-items:center;gap:7px;height:32px;padding:0 9px;border-radius:var(--dsw-radius-md,8px);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;cursor:pointer;text-align:left;transition:background var(--ds-transition-duration,120ms) var(--ds-ease-in-out,ease),border-color var(--ds-transition-duration,120ms) var(--ds-ease-in-out,ease);}',
      '.dms-docked .dms-trigger{width:100%;}',
      '[data-sidebar-collapsed]:not([data-sidebar-drawer]) #__dm_shell_switcher__.dms-docked{width:auto;}',
      '[data-sidebar-collapsed]:not([data-sidebar-drawer]) #__dm_shell_switcher__.dms-docked .dms-trigger{width:32px;padding:0;justify-content:center;}',
      '[data-sidebar-collapsed]:not([data-sidebar-drawer]) #__dm_shell_switcher__.dms-docked .dms-main,[data-sidebar-collapsed]:not([data-sidebar-drawer]) #__dm_shell_switcher__.dms-docked .dms-chev{display:none;}',
      '[data-sidebar-collapsed]:not([data-sidebar-drawer]) #__dm_shell_switcher__.dms-docked .dms-panel{left:0;right:auto;width:248px;}',
      '.dms-floating .dms-trigger{border-radius:999px;height:30px;padding:0 10px;background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,0.94));backdrop-filter:blur(10px);box-shadow:var(--dsw-elevation-prominent,0 2px 12px rgba(0,0,0,0.14));}',
      '.dms-trigger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.12));}',
      '.dms-trigger[aria-expanded="true"]{background:var(--dsw-alias-interactive-bg-active,rgba(128,128,128,0.14));border-color:var(--dsw-alias-border-l3,rgba(128,128,128,0.4));}',
      '.dms-trigger:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,#3b82f6);outline-offset:1px;}',
      '.dms-trigger:disabled{opacity:0.65;cursor:progress;}',
      '.dms-icon{display:inline-flex;flex:none;color:var(--dsw-alias-label-secondary,#4b5563);}',
      '.dms-main{display:flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto;}',
      '.dms-device{font-weight:500;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0;}',
      '.dms-dot{width:6px;height:6px;border-radius:999px;flex:none;background:var(--dsw-alias-state-business-primary,#3b82f6);}',
      '.dms-badge{flex:none;padding:1px 6px;border-radius:var(--dsw-radius-sm,6px);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.12));color:var(--dsw-alias-label-secondary,#4b5563);font-size:11px;line-height:16px;white-space:nowrap;}',
      '.dms-chev{display:inline-flex;flex:none;color:var(--dsw-alias-label-tertiary,#6b7280);transition:transform var(--ds-transition-duration,120ms) var(--ds-ease-in-out,ease);}',
      '.dms-trigger[aria-expanded="true"] .dms-chev{transform:rotate(180deg);}',
      '.dms-panel{display:none;position:absolute;left:0;bottom:calc(100% + 6px);min-width:224px;max-width:calc(100vw - 24px);max-height:min(60vh,360px);overflow-y:auto;z-index:2147483001;padding:6px;border-radius:var(--dsw-radius-lg,12px);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.3));background:var(--dsw-alias-bg-layer-1,rgba(255,255,255,0.98));backdrop-filter:blur(12px);box-shadow:var(--dsw-elevation-prominent,0 10px 28px rgba(0,0,0,0.2));flex-direction:column;gap:2px;}',
      '.dms-docked .dms-panel{right:0;}',
      '.dms-floating .dms-panel{width:248px;}',
      '.dms-head{padding:4px 8px 6px;font-size:11px;font-weight:500;color:var(--dsw-alias-label-tertiary,#6b7280);letter-spacing:0.01em;}',
      '.dms-group{display:flex;flex-direction:column;gap:4px;padding:6px 8px;border-radius:var(--dsw-radius-md,8px);}',
      '.dms-group+.dms-group{border-top:1px solid var(--dsw-alias-border-l1,rgba(128,128,128,0.16));border-top-left-radius:0;border-top-right-radius:0;}',
      '.dms-gtitle{display:flex;align-items:center;gap:6px;font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary,#4b5563);min-width:0;}',
      '.dms-gtitle-text{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}',
      '.dms-chips{display:flex;flex-wrap:wrap;gap:5px;}',
      '.dms-chip{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 9px;border-radius:var(--dsw-radius-sm,6px);border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:var(--dsw-alias-bg-base,transparent);color:var(--dsw-alias-label-secondary,#4b5563);font:inherit;font-size:12px;cursor:pointer;}',
      '.dms-chip:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.12));color:var(--dsw-alias-label-primary,#111827);}',
      '.dms-chip-active{background:var(--dsw-alias-interactive-bg-active,rgba(59,130,246,0.12));border-color:var(--dsw-alias-state-business-primary,#3b82f6);color:var(--dsw-alias-label-primary,#111827);font-weight:500;}',
      '.dms-tag{font-size:10px;line-height:14px;padding:0 4px;border-radius:var(--dsw-radius-xs,4px);background:var(--dsw-alias-bg-layer-2,rgba(128,128,128,0.12));color:var(--dsw-alias-label-tertiary,#6b7280);}',
      '.dms-row{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;height:32px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md,8px);background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:12px;cursor:pointer;text-align:left;}',
      '.dms-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.12));}',
      '.dms-row-active{background:var(--dsw-alias-interactive-bg-active,rgba(59,130,246,0.12));font-weight:500;}',
      '.dms-err{padding:4px 8px 2px;font-size:11px;color:var(--dsw-alias-state-error-primary,#dc2626);}',
    ].join('');
    document.head.appendChild(style);

    var svgNS='http://www.w3.org/2000/svg';
    function makeHostIcon(){
      var svg=document.createElementNS(svgNS,'svg');
      svg.setAttribute('width','14');svg.setAttribute('height','14');svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('fill','none');svg.setAttribute('aria-hidden','true');
      var rect=document.createElementNS(svgNS,'rect');
      rect.setAttribute('x','2');rect.setAttribute('y','2.5');rect.setAttribute('width','12');rect.setAttribute('height','8.5');rect.setAttribute('rx','1.5');rect.setAttribute('stroke','currentColor');rect.setAttribute('stroke-width','1.3');
      var path=document.createElementNS(svgNS,'path');
      path.setAttribute('d','M5.5 13.5h5M8 11v2.5');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','1.3');path.setAttribute('stroke-linecap','round');
      svg.appendChild(rect);svg.appendChild(path);
      var wrap=document.createElement('span');wrap.className='dms-icon';wrap.appendChild(svg);return wrap;
    }
    function makeChevIcon(){
      var svg=document.createElementNS(svgNS,'svg');
      svg.setAttribute('width','12');svg.setAttribute('height','12');svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('fill','none');svg.setAttribute('aria-hidden','true');
      var path=document.createElementNS(svgNS,'path');
      path.setAttribute('d','M4 6.5l4 4 4-4');path.setAttribute('stroke','currentColor');path.setAttribute('stroke-width','1.4');path.setAttribute('stroke-linecap','round');path.setAttribute('stroke-linejoin','round');
      svg.appendChild(path);
      var wrap=document.createElement('span');wrap.className='dms-chev';wrap.appendChild(svg);return wrap;
    }

    var root=document.createElement('div');
    root.id='__dm_shell_switcher__';
    root.className='dms-floating';

    var trigger=document.createElement('button');
    trigger.type='button';
    trigger.className='dms-trigger';
    trigger.setAttribute('aria-haspopup','menu');
    trigger.setAttribute('aria-expanded','false');
    var main=document.createElement('span');
    main.className='dms-main';
    var devText=document.createElement('span');
    devText.className='dms-device';
    devText.textContent=state.activeDeviceLabel||state.activeDeviceId;
    var badge=document.createElement('span');
    badge.className='dms-badge';
    badge.textContent=state.activeProfileLabel||state.activeProfileId;
    main.appendChild(devText);
    main.appendChild(badge);
    trigger.appendChild(makeHostIcon());
    trigger.appendChild(main);
    trigger.appendChild(makeChevIcon());

    var panel=document.createElement('div');
    panel.className='dms-panel';
    panel.setAttribute('role','menu');

    var head=document.createElement('div');
    head.className='dms-head';
    head.textContent='\\u5207\\u6362\\u8bbe\\u5907\\u4e0e\\u73af\\u5883';
    panel.appendChild(head);

    var err=document.createElement('div');
    err.className='dms-err';
    err.style.display='none';

    var busy=false;
    var open=false;
    function setOpen(next){
      open=next;
      panel.style.display=open?'flex':'none';
      trigger.setAttribute('aria-expanded',open?'true':'false');
    }
    function activate(targetKey){
      if(busy||!targetKey||targetKey===state.activeTargetKey){setOpen(false);return;}
      busy=true;
      trigger.disabled=true;
      devText.textContent='\\u5207\\u6362\\u4e2d\\u2026';
      badge.style.display='none';
      err.style.display='none';
      setOpen(false);
      fetch(state.controlPath+'/'+encodeURIComponent(targetKey)+'/activate',{method:'POST',credentials:'same-origin'})
        .then(function(res){if(!res.ok) throw new Error('HTTP '+res.status); location.reload();})
        .catch(function(){
          busy=false;
          trigger.disabled=false;
          devText.textContent=state.activeDeviceLabel||state.activeDeviceId;
          badge.style.display='';
          err.style.display='block';
          err.textContent='\\u5207\\u6362\\u5931\\u8d25';
          setOpen(true);
        });
    }

    state.devices.forEach(function(d){
      var profiles=d.profiles||[];
      if(profiles.length<=1){
        var target=profiles[0];
        if(!target) return;
        var isActive=target.targetKey===state.activeTargetKey;
        var row=document.createElement('button');
        row.type='button';
        row.className='dms-row'+(isActive?' dms-row-active':'');
        var rtitle=document.createElement('span');
        rtitle.className='dms-gtitle';
        var rlabel=document.createElement('span');
        rlabel.className='dms-gtitle-text';
        rlabel.textContent=d.label;
        rtitle.appendChild(makeHostIcon());
        rtitle.appendChild(rlabel);
        row.appendChild(rtitle);
        if(isActive){var rdot=document.createElement('span');rdot.className='dms-dot';row.appendChild(rdot);}
        row.addEventListener('click',function(){activate(target.targetKey);});
        panel.appendChild(row);
        return;
      }
      var group=document.createElement('div');
      group.className='dms-group';
      var gtitle=document.createElement('div');
      gtitle.className='dms-gtitle';
      var gtext=document.createElement('span');
      gtext.className='dms-gtitle-text';
      gtext.textContent=d.label;
      gtitle.appendChild(makeHostIcon());
      gtitle.appendChild(gtext);
      var chips=document.createElement('div');
      chips.className='dms-chips';
      profiles.forEach(function(p){
        var isActive=p.targetKey===state.activeTargetKey;
        var chip=document.createElement('button');
        chip.type='button';
        chip.className='dms-chip'+(isActive?' dms-chip-active':'');
        if(isActive){var cdot=document.createElement('span');cdot.className='dms-dot';chip.appendChild(cdot);}
        var plabel=document.createElement('span');
        plabel.textContent=p.label;
        chip.appendChild(plabel);
        if(p.mode==='shell'){
          var tag=document.createElement('span');
          tag.className='dms-tag';
          tag.textContent='UI';
          chip.appendChild(tag);
        }
        chip.addEventListener('click',function(){activate(p.targetKey);});
        chips.appendChild(chip);
      });
      group.appendChild(gtitle);
      group.appendChild(chips);
      panel.appendChild(group);
    });
    panel.appendChild(err);

    trigger.addEventListener('click',function(){setOpen(!open);});
    document.addEventListener('click',function(e){if(open&&!root.contains(e.target)) setOpen(false);});
    document.addEventListener('keydown',function(e){if(open&&e.key==='Escape') setOpen(false);});

    root.appendChild(panel);
    root.appendChild(trigger);

    function findSidebarFooter(){
      return document.querySelector('[class*="_footerActions"]');
    }
    function isDshShellPage(){
      return Boolean(window.__ModuleLoader__)
        || Boolean(document.querySelector('[data-sidebar-drawer],[data-sidebar-collapsed],[data-sidebar-opener],[data-slot="sidebar"]'));
    }
    var syncing=false;
    function syncMount(){
      if(syncing) return;
      syncing=true;
      try{
        var slot=findSidebarFooter();
        if(slot){
          root.className='dms-docked';
          if(root.parentNode!==slot) slot.appendChild(root);
          if(open&&slot.closest&&slot.closest('[data-sidebar-collapsed]')) setOpen(false);
        }else if(isDshShellPage()){
          if(open) setOpen(false);
          if(root.parentNode) root.parentNode.removeChild(root);
        }else{
          root.className='dms-floating';
          if(root.parentNode!==document.body) document.body.appendChild(root);
        }
      }finally{syncing=false;}
    }
    syncMount();
    if(typeof MutationObserver==='function'){
      var timer=null;
      var obs=new MutationObserver(function(){
        if(timer) return;
        timer=setTimeout(function(){timer=null;syncMount();},80);
      });
      obs.observe(document.body,{childList:true,subtree:true,attributes:true,attributeFilter:['data-sidebar-collapsed','data-sidebar-drawer']});
    }
    window.addEventListener('resize',syncMount);

    // Mount lightweight right-pane embedded session host for shell mode so users
    // on 'superagent' (or any shell profile without the DreamMate client bundle)
    // can still seamlessly embed sessions owned by 'desk' or remote devices
    // without switching away from the current sidebar.
    (function initShellEmbedHost(){
      var hs=window.__DSH_HOST_SWITCHER__;
      if(!hs||typeof hs.openEmbeddedSession==='function') return;
      var styleEl=document.createElement('style');
      styleEl.textContent=[
        '#__dm_embed_host__{position:fixed;top:0;right:0;bottom:0;left:0;z-index:2147482000;display:none;flex-direction:column;background:var(--dsw-alias-bg-base,#fff);}',
        '#__dm_embed_host__.dm-open{display:flex;}',
        '.dm-eb-bar{display:flex;align-items:center;justify-content:space-between;gap:10px;height:36px;padding:0 12px;flex:none;border-bottom:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.22));background:var(--dsw-alias-bg-layer-1,rgba(248,250,252,0.96));font-size:12px;color:var(--dsw-alias-label-secondary,#4b5563);}',
        '.dm-eb-info{display:flex;align-items:center;gap:6px;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;}',
        '.dm-eb-dot{width:7px;height:7px;border-radius:999px;flex:none;background:var(--dsw-alias-state-business-primary,#3b82f6);}',
        '.dm-eb-target{font-weight:600;color:var(--dsw-alias-label-primary,#111827);}',
        '.dm-eb-actions{display:flex;align-items:center;gap:6px;flex:none;}',
        '.dm-eb-btn{height:24px;padding:0 8px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2,rgba(128,128,128,0.28));background:transparent;color:var(--dsw-alias-label-primary,#111827);font:inherit;font-size:11px;cursor:pointer;}',
        '.dm-eb-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(128,128,128,0.12));}',
        '.dm-eb-frame{flex:1 1 auto;width:100%;height:100%;border:0;background:transparent;}',
      ].join('');
      document.head.appendChild(styleEl);

      var host=document.createElement('div');
      host.id='__dm_embed_host__';
      var bar=document.createElement('div');
      bar.className='dm-eb-bar';
      var info=document.createElement('div');
      info.className='dm-eb-info';
      var dot=document.createElement('span');
      dot.className='dm-eb-dot';
      var labelEl=document.createElement('span');
      info.appendChild(dot);
      info.appendChild(labelEl);
      var actions=document.createElement('div');
      actions.className='dm-eb-actions';
      var switchBtn=document.createElement('button');
      switchBtn.type='button';
      switchBtn.className='dm-eb-btn';
      switchBtn.textContent='\\u5207\\u5230\\u8be5\\u73af\\u5883';
      var closeBtn=document.createElement('button');
      closeBtn.type='button';
      closeBtn.className='dm-eb-btn';
      closeBtn.textContent='\\u5173\\u95ed';
      actions.appendChild(switchBtn);
      actions.appendChild(closeBtn);
      bar.appendChild(info);
      bar.appendChild(actions);

      var iframe=document.createElement('iframe');
      iframe.className='dm-eb-frame';
      iframe.setAttribute('title','Embedded DreamMate Session');
      host.appendChild(bar);
      host.appendChild(iframe);
      document.body.appendChild(host);

      var current=null;
      var takeoverCooldown={};

      function findTargetMeta(targetKey){
        var found=null;
        (state.devices||[]).forEach(function(d){
          (d.profiles||[]).forEach(function(p){
            if(p.targetKey===targetKey) found={deviceLabel:d.label||d.id,profileLabel:p.label||p.id,targetKey:p.targetKey};
          });
        });
        return found||{deviceLabel:'',profileLabel:targetKey,targetKey:targetKey};
      }

      function syncBounds(){
        if(!current) return;
        var sidebar=document.querySelector('[data-slot="sidebar"],aside[class*="sidebar" i],[class*="_sidebar_"]');
        var left=0;
        if(sidebar){
          var rect=sidebar.getBoundingClientRect();
          if(rect.width>0&&rect.left<=2&&rect.width<window.innerWidth*0.6){
            left=Math.round(rect.right);
          }
        }
        host.style.left=left+'px';
      }

      function closeEmbedded(){
        current=null;
        host.classList.remove('dm-open');
        iframe.removeAttribute('src');
      }

      function openEmbedded(opts){
        if(!opts||!opts.targetKey) return false;
        var tk=String(opts.targetKey);
        var sid=opts.sessionId?String(opts.sessionId):'';
        var meta=findTargetMeta(tk);
        var devLabel=opts.deviceLabel||meta.deviceLabel;
        var profLabel=opts.profileLabel||meta.profileLabel;
        var titleText=(devLabel&&profLabel&&devLabel!==profLabel)?(devLabel+' \\u00b7 '+profLabel):(profLabel||devLabel||tk);
        labelEl.textContent='\\u6b63\\u5728\\u901a\\u8fc7 '+titleText+' \\u64cd\\u4f5c\\u6b64\\u4f1a\\u8bdd';
        var sameTarget=current&&current.targetKey===tk&&iframe.getAttribute('src');
        current={targetKey:tk,sessionId:sid,deviceLabel:devLabel,profileLabel:profLabel};
        host.classList.add('dm-open');
        syncBounds();
        if(sameTarget&&sid&&iframe.contentWindow){
          try{iframe.contentWindow.postMessage({type:'dreammate:embed-open-session',sessionId:sid},location.origin);}catch(e){}
          return true;
        }
        var url=hs.buildEmbedUrl(tk,sid);
        iframe.setAttribute('src',url);
        return true;
      }

      switchBtn.addEventListener('click',function(){
        if(current&&current.targetKey) activate(current.targetKey);
      });
      closeBtn.addEventListener('click',closeEmbedded);
      window.addEventListener('resize',syncBounds);
      document.addEventListener('click',function(e){
        if(!current) return;
        var sidebar=e.target&&e.target.closest&&e.target.closest('[data-slot="sidebar"],aside[class*="sidebar" i],[class*="_sidebar_"]');
        if(sidebar&&!host.contains(e.target)){
          // User clicked in the outer sidebar to pick another session; release embed overlay
          // so native navigation proceeds (if the newly clicked session is also locked, takeover will re-open).
          setTimeout(function(){
            if(current&&Date.now()-(takeoverCooldown[current.sessionId]||0)>400) closeEmbedded();
          },60);
        }
      },true);

      hs.openEmbeddedSession=openEmbedded;
      hs.closeEmbeddedSession=closeEmbedded;
      hs.getEmbeddedSession=function(){return current?Object.assign({},current):null;};
      hs.tryTakeOverLockedSession=function(sessionId,opts){
        if(!sessionId) return Promise.resolve({handled:false});
        var nowMs=Date.now();
        if(current&&current.sessionId===sessionId) return Promise.resolve({handled:true,targetKey:current.targetKey});
        if(takeoverCooldown[sessionId]&&nowMs-takeoverCooldown[sessionId]<2000){
          return Promise.resolve({handled:false,debounced:true});
        }
        takeoverCooldown[sessionId]=nowMs;
        return hs.resolveSessionOwner(sessionId,opts).then(function(owner){
          if(owner&&owner.ok&&owner.owned&&!owner.self&&!owner.external&&owner.targetKey){
            openEmbedded({
              targetKey:owner.targetKey,
              sessionId:sessionId,
              deviceLabel:owner.deviceLabel,
              profileLabel:owner.label||owner.profileId,
            });
            return {handled:true,targetKey:owner.targetKey,owner:owner};
          }
          return {handled:false,owner:owner};
        });
      };

      // Deep-link support: ?dmTarget=<targetKey>&dmSession=<sessionId>
      try{
        var params=new URLSearchParams(location.search);
        var dlTarget=params.get('dmTarget');
        var dlSession=params.get('dmSession')||'';
        if(dlTarget) openEmbedded({targetKey:dlTarget,sessionId:dlSession});
      }catch(e){}

      // Passive lock/resume-error observer for native (non-ACP) DSH sessions in shell mode.
      var lockRe=/(?:session\s+"([A-Za-z0-9][A-Za-z0-9._-]{0,127})"\s+is already owned by an active write handle|resume failed for session\s+"([A-Za-z0-9][A-Za-z0-9._-]{0,127})")/i;
      var lastMatchedErrSession='';
      if(typeof MutationObserver==='function'){
        var scanTimer=null;
        var scanLock=function(){
          scanTimer=null;
          if(current) return;
          var txt=(document.body&&document.body.innerText)||'';
          var m=lockRe.exec(txt);
          var sid=m?(m[1]||m[2]):'';
          if(!sid){lastMatchedErrSession='';return;}
          if(sid===lastMatchedErrSession) return;
          lastMatchedErrSession=sid;
          hs.tryTakeOverLockedSession(sid);
        };
        var lockObs=new MutationObserver(function(){
          if(!scanTimer) scanTimer=setTimeout(scanLock,180);
        });
        lockObs.observe(document.body,{childList:true,subtree:true,characterData:true});
      }
    })();
  }
  if(document.body) mount();
  else document.addEventListener('DOMContentLoaded',mount);
})();</script>`;
}

/**
 * Rewrite root-absolute (`src="/..."`) AND relative (`src="./assets/..."`,
 * `href="plugins/??..."`) HTML asset attributes inside an embedded target
 * document so scripts, stylesheets, plugin bundles, and icons load through
 * `/__dreammate/proxy/<targetKey>/...` without touching cookies.
 */
export function rewriteEmbedHtmlAssets(html, targetKey) {
  if (typeof html !== 'string') return html;
  const prefix = `${PROXY_PREFIX}/${encodeURIComponent(targetKey)}`;
  return html.replace(
    /(\b(?:src|href|action)\s*=\s*)(["'])([^"']+)\2/gi,
    (full, attr, quote, rawUrl) => {
      if (
        !rawUrl
        || rawUrl.startsWith('//')
        || rawUrl.startsWith('#')
        || rawUrl.startsWith('/__dreammate/')
        || /^[a-z][a-z0-9+.-]*:/i.test(rawUrl)
      ) {
        return full;
      }
      if (rawUrl.startsWith('/')) {
        return `${attr}${quote}${prefix}${rawUrl}${quote}`;
      }
      const normalized = rawUrl.replace(/^(?:\.\/)+/, '');
      return `${attr}${quote}${prefix}/${normalized}${quote}`;
    },
  );
}

/**
 * Build the parse-time script injected into `/__dreammate/embed/<targetKey>/...`
 * documents. It routes all same-origin HTTP/WS/EventSource/dynamic-script
 * traffic through `/__dreammate/proxy/<targetKey>/...` without modifying
 * `dsh_dreammate_host`, hides the target's own left sidebar & switcher chrome,
 * and opens the requested `__dm_session` (plus live `postMessage` switches).
 */
export function buildEmbedBootScript(config, target) {
  const bootstrap = publicBootstrap(config);
  const state = {
    proxyPrefix: bootstrap.proxyPrefix,
    embedPrefix: bootstrap.embedPrefix,
    targetKey: target.targetKey,
    deviceId: target.deviceId,
    profileId: target.id,
    deviceLabel: target.deviceLabel,
    label: target.label,
    mode: target.mode,
  };
  const serialized = JSON.stringify(state).replace(/</g, '\\u003c');
  return `<style id="__dm_embed_style__">
[data-slot="sidebar"],
[data-sidebar-drawer],
[data-sidebar-opener],
[data-side="sidebar"],
#__dm_shell_switcher__,
.dm-hs { display: none !important; }
div:has(> [data-slot="sidebar"]) {
  width: 0 !important;
  min-width: 0 !important;
  max-width: 0 !important;
  padding: 0 !important;
  margin: 0 !important;
  border: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
}
div:has(> div > [data-slot="sidebar"])[data-rightbar-collapsed="true"] {
  grid-template-columns: 0px minmax(0px, 1fr) 0px !important;
}
div:has(> div > [data-slot="sidebar"]):not([data-rightbar-collapsed="true"]) {
  grid-template-columns: 0px minmax(0px, 1fr) minmax(320px, 42%) !important;
}
</style>
<script>(function(){
  var cfg=${serialized};
  var prefix=cfg.proxyPrefix+'/'+encodeURIComponent(cfg.targetKey);
  var initialSession='';
  try{initialSession=new URLSearchParams(location.search).get('__dm_session')||'';}catch(e){}
  window.__DSH_EMBED_MODE__={
    targetKey:cfg.targetKey,
    deviceId:cfg.deviceId,
    profileId:cfg.profileId,
    deviceLabel:cfg.deviceLabel,
    label:cfg.label,
    mode:cfg.mode,
    sessionId:initialSession
  };
  window.__DSH_EMBED_PENDING_SESSION__=initialSession;

  function rewriteUrl(raw,isMuxWs){
    if(typeof raw!=='string'&&!(raw instanceof URL)) return raw;
    try{
      var u=new URL(String(raw),location.href);
      var isWeb=u.protocol==='http:'||u.protocol==='https:';
      var isWs=u.protocol==='ws:'||u.protocol==='wss:';
      if(!isWeb&&!isWs) return raw;
      if(u.host!==location.host) return raw;
      var embedMount=cfg.embedPrefix+'/'+encodeURIComponent(cfg.targetKey);
      if(u.pathname.indexOf(embedMount+'/')===0){
        u.pathname=prefix+u.pathname.slice(embedMount.length);
      }else if(u.pathname===embedMount){
        u.pathname=prefix+'/';
      }else if(u.pathname.indexOf('/__dreammate/')===0){
        return raw;
      }else{
        u.pathname=prefix+(u.pathname.charAt(0)==='/'?u.pathname:('/'+u.pathname));
      }
      if(isMuxWs&&u.pathname.slice(-15)==='/api/remote.mux'){
        u.searchParams.set('__dm_embed','1');
      }
      return u.href;
    }catch(e){return raw;}
  }

  var originalFetch=window.fetch;
  if(originalFetch){
    window.fetch=function(input,init){
      if(typeof input==='string'||input instanceof URL) return originalFetch.call(window,rewriteUrl(input,false),init);
      if(input instanceof Request){
        var next=rewriteUrl(input.url,false);
        return originalFetch.call(window,next===input.url?input:new Request(next,input),init);
      }
      return originalFetch.call(window,input,init);
    };
  }
  var OriginalWebSocket=window.WebSocket;
  if(OriginalWebSocket){
    window.WebSocket=function(url,protocols){return new OriginalWebSocket(rewriteUrl(url,true),protocols);};
    window.WebSocket.prototype=OriginalWebSocket.prototype;
    Object.setPrototypeOf(window.WebSocket,OriginalWebSocket);
  }
  var OriginalEventSource=window.EventSource;
  if(OriginalEventSource){
    window.EventSource=function(url,options){return new OriginalEventSource(rewriteUrl(url,false),options);};
    window.EventSource.prototype=OriginalEventSource.prototype;
    Object.setPrototypeOf(window.EventSource,OriginalEventSource);
  }
  window.__DSH_TRANSPORT__=window.__DSH_TRANSPORT__||{};
  var originalCreateWebSocket=window.__DSH_TRANSPORT__.createWebSocket;
  if(OriginalWebSocket){
    window.__DSH_TRANSPORT__.createWebSocket=function(url){
      var next=rewriteUrl(url,true);
      return originalCreateWebSocket?originalCreateWebSocket(next):new OriginalWebSocket(next);
    };
  }
  window.__DSH_TRANSPORT__.ownsHost=true;

  // Rewrite dynamically inserted <script src="/..."> and <link href="/..."> so lazy plugin bundles hit the embedded target.
  try{
    var scriptDesc=Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype,'src');
    if(scriptDesc&&scriptDesc.set){
      Object.defineProperty(HTMLScriptElement.prototype,'src',{
        configurable:true,enumerable:true,get:scriptDesc.get,
        set:function(v){scriptDesc.set.call(this,typeof v==='string'?rewriteUrl(v,false):v);}
      });
    }
    var linkDesc=Object.getOwnPropertyDescriptor(HTMLLinkElement.prototype,'href');
    if(linkDesc&&linkDesc.set){
      Object.defineProperty(HTMLLinkElement.prototype,'href',{
        configurable:true,enumerable:true,get:linkDesc.get,
        set:function(v){linkDesc.set.call(this,typeof v==='string'?rewriteUrl(v,false):v);}
      });
    }
    var imgDesc=Object.getOwnPropertyDescriptor(HTMLImageElement.prototype,'src');
    if(imgDesc&&imgDesc.set){
      Object.defineProperty(HTMLImageElement.prototype,'src',{
        configurable:true,enumerable:true,get:imgDesc.get,
        set:function(v){imgDesc.set.call(this,typeof v==='string'?rewriteUrl(v,false):v);}
      });
    }
    var origSetAttr=Element.prototype.setAttribute;
    if(origSetAttr){
      Element.prototype.setAttribute=function(name,value){
        if(typeof name==='string'&&typeof value==='string'){
          var lower=name.toLowerCase();
          var tag=this.tagName;
          if((lower==='src'&&(tag==='IMG'||tag==='SCRIPT'||tag==='SOURCE'||tag==='AUDIO'||tag==='VIDEO'))
            ||(lower==='href'&&tag==='LINK')){
            return origSetAttr.call(this,name,rewriteUrl(value,false));
          }
        }
        return origSetAttr.call(this,name,value);
      };
    }
  }catch(e){}

  var lastParentDelivered=initialSession;
  var lastReportedToParent='';

  function notifyParentSession(sid,urgent){
    if(!sid||typeof sid!=='string') return;
    if(!window.parent||window.parent===window) return;
    if(!urgent&&(sid===lastParentDelivered||sid===lastReportedToParent)) return;
    lastReportedToParent=sid;
    try{
      window.parent.postMessage({
        type:'dreammate:embed-session-selected',
        targetKey:cfg.targetKey,
        sessionId:sid,
        urgent:Boolean(urgent)
      },location.origin);
    }catch(e){}
  }

  function deliverSession(sid){
    if(!sid) return;
    lastParentDelivered=sid;
    lastReportedToParent=sid;
    window.__DSH_EMBED_MODE__.sessionId=sid;
    window.__DSH_EMBED_PENDING_SESSION__=sid;
    if(typeof window.__DSH_EMBED_OPEN_SESSION__==='function'){
      try{window.__DSH_EMBED_OPEN_SESSION__(sid);}catch(e){}
    }
  }

  // Detect in-embed session navigation (e.g. clicking an A2A subtask owned by the outer host)
  // via DSH's persisted selection key so the outer host can hand off locally without nesting.
  try{
    var origSetItem=Storage.prototype.setItem;
    if(origSetItem){
      Storage.prototype.setItem=function(key,val){
        var ret=origSetItem.apply(this,arguments);
        if(this===window.localStorage&&key==='dsh.sessions.current'&&typeof val==='string'){
          try{
            var parsed=JSON.parse(val);
            var sid=typeof parsed==='string'?parsed:(parsed&&typeof parsed.sessionId==='string'?parsed.sessionId:'');
            if(sid) notifyParentSession(sid,false);
          }catch(e){}
        }
        return ret;
      };
    }
  }catch(e){}

  // Fallback observer: if an in-embed session hits a write-lock or preset error, ask the outer host to route it.
  if(typeof MutationObserver==='function'){
    var embedLockRe=/(?:session\s+"([A-Za-z0-9][A-Za-z0-9._-]{0,127})"\s+is already owned by an active write handle|resume failed for session\s+"([A-Za-z0-9][A-Za-z0-9._-]{0,127})")/i;
    var embedScanTimer=null;
    var lastErrSid='';
    var scanEmbedLock=function(){
      embedScanTimer=null;
      var txt=document.body?document.body.innerText:'';
      var m=embedLockRe.exec(txt);
      var sid=m?(m[1]||m[2]):'';
      if(!sid){lastErrSid='';return;}
      if(sid===lastErrSid) return;
      lastErrSid=sid;
      notifyParentSession(sid,true);
    };
    var startEmbedObserver=function(){
      if(!document.body) return;
      var obs=new MutationObserver(function(){
        if(!embedScanTimer) embedScanTimer=setTimeout(scanEmbedLock,160);
      });
      obs.observe(document.body,{childList:true,subtree:true,characterData:true});
    };
    if(document.body) startEmbedObserver();
    else document.addEventListener('DOMContentLoaded',startEmbedObserver);
  }

  window.addEventListener('message',function(event){
    if(event.origin!==location.origin) return;
    var data=event.data;
    if(data&&data.type==='dreammate:embed-open-session'&&typeof data.sessionId==='string'&&data.sessionId){
      deliverSession(data.sessionId);
    }
  });

  if(window.parent&&window.parent!==window){
    try{window.parent.postMessage({type:'dreammate:embed-ready',targetKey:cfg.targetKey,sessionId:initialSession},location.origin);}catch(e){}
  }
})();</script>`;
}

export function injectEmbedScripts(html, config, target) {
  const rewritten = rewriteEmbedHtmlAssets(html, target.targetKey);
  return injectIntoHead(rewritten, buildEmbedBootScript(config, target));
}

export function injectBootScript(html, config) {
  return injectIntoHead(html, buildBootScript(config));
}

function injectBeforeBodyClose(html, script) {
  if (typeof html !== 'string') return html;
  const idx = html.toLowerCase().lastIndexOf('</body>');
  if (idx >= 0) {
    return `${html.slice(0, idx)}\n${script}\n${html.slice(idx)}`;
  }
  return `${html}\n${script}`;
}

export function injectShellScripts(html, config, target) {
  const withBoot = injectIntoHead(html, buildShellBootScript(config, target));
  return injectBeforeBodyClose(withBoot, buildShellSwitcherScript(config, target));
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

function setSelectionCookie(response, config, targetKey, secure) {
  const value = encodeURIComponent(targetKey);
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

function wantsHtml(request) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return false;
  const accept = String(request.headers?.accept ?? '');
  if (accept.includes('text/html')) return true;
  const pathname = new URL(request.url ?? '/', 'http://dreammate-switcher.invalid').pathname;
  return pathname === '/' || pathname.endsWith('.html');
}

async function decodeBuffer(buffer, encoding) {
  const enc = String(encoding ?? '').toLowerCase();
  if (enc === 'gzip') return gunzipAsync(buffer);
  if (enc === 'br') return brotliDecompressAsync(buffer);
  if (enc === 'deflate') return inflateAsync(buffer);
  return buffer;
}

function rewriteRedirectLocation(location, targetOrigin) {
  if (!location || !targetOrigin) return location;
  if (location.startsWith(targetOrigin)) {
    const rest = location.slice(targetOrigin.length);
    return rest || '/';
  }
  return location;
}

const MAX_SHELL_HTML_BYTES = 10 * 1024 * 1024;

function stripCookieFromHeader(header = '', name = '') {
  if (!header || !name) return header;
  return String(header)
    .split(';')
    .map((part) => part.trim())
    .filter((part) => {
      if (!part) return false;
      const at = part.indexOf('=');
      if (at <= 0) return true;
      return part.slice(0, at).trim() !== name;
    })
    .join('; ');
}

function usesIncomingBrowserCookie(target) {
  return Boolean(target?.local && !target.cookie && !target.token && !target.tokenFile);
}

function upstreamOriginHeaders(request, url, reuseIncomingHost) {
  if (reuseIncomingHost && typeof request.headers?.host === 'string' && request.headers.host.trim()) {
    const host = request.headers.host.trim();
    const rawProto = request.headers?.['x-forwarded-proto'];
    const proto = (typeof rawProto === 'string' && /^https?$/i.test(rawProto.trim()))
      ? `${rawProto.trim().toLowerCase()}:`
      : url.protocol;
    const origin = (typeof request.headers?.origin === 'string' && request.headers.origin.trim())
      ? request.headers.origin.trim()
      : `${proto}//${host}`;
    return { host, origin };
  }
  return { host: url.host, origin: url.origin };
}

/** Create the testable proxy core used by the DSH row. */
export function createHostSwitcher(config, {
  readTokenFile = (path) => readFile(path, 'utf8'),
  fetchImpl = globalThis.fetch,
  timeoutMs = 15_000,
} = {}) {
  const cookieCache = new Map();

  function cacheKeyOf(target) {
    return target.targetKey ?? target.id;
  }

  async function authorize(target, options = {}) {
    const force = typeof options === 'boolean' ? options : options?.force === true;
    const incomingCookie = typeof options === 'object' && options ? options.incomingCookie : undefined;
    if (target.cookie) return target.cookie;
    const key = cacheKeyOf(target);
    if (!force && cookieCache.has(key)) return cookieCache.get(key);
    const token = target.token ?? (target.tokenFile ? (await readTokenFile(target.tokenFile)).trim() : undefined);
    if (!token) {
      // Local target (e.g. `mac--desk` embedded from `mac--superagent`) shares the
      // browser's already-admitted local session cookie when no dedicated token is configured.
      // Strip the switcher preference cookie so the local target never loops back into
      // whatever remote shell profile the outer browser window currently has selected.
      if (target.local && incomingCookie) {
        const stripped = stripCookieFromHeader(incomingCookie, config.cookieName);
        if (stripped) return stripped;
      }
      throw new Error(`target ${key} has no upstream credential`);
    }
    const connect = new URL('/connect', target.url);
    connect.searchParams.set('token', token);
    connect.searchParams.set('interactions', 'answer');
    const response = await fetchImpl(connect, { redirect: 'manual', signal: AbortSignal.timeout(timeoutMs) });
    if (response.status < 300 || response.status >= 400) {
      throw new Error(`target ${key} credential exchange failed with HTTP ${response.status}`);
    }
    const values = typeof response.headers.getSetCookie === 'function'
      ? response.headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter(Boolean);
    const cookie = cookieFromSetCookie(values);
    if (!cookie) throw new Error(`target ${key} credential exchange returned no cookie`);
    cookieCache.set(key, cookie);
    return cookie;
  }

  function targetUrl(target, path) {
    const url = new URL(target.url);
    const incoming = new URL(path, 'http://dreammate-switcher.invalid');
    url.pathname = incoming.pathname;
    url.search = incoming.search;
    return url;
  }

  function buildUpstreamHeaders(request, url, cookie, { forceIdentity = false, reuseIncomingHost = false } = {}) {
    const headers = {};
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined || HOP_BY_HOP.has(key.toLowerCase())) continue;
      headers[key] = value;
    }
    const { host, origin } = upstreamOriginHeaders(request, url, reuseIncomingHost);
    headers.host = host;
    headers.origin = origin;
    headers.referer = `${origin}/`;
    headers.cookie = cookie;
    if (forceIdentity) headers['accept-encoding'] = 'identity';
    return headers;
  }

  function proxyHttp(request, response, target, path, attempt = 0, options = {}) {
    const url = targetUrl(target, path);
    const targetKey = cacheKeyOf(target);
    const reuseIncomingHost = usesIncomingBrowserCookie(target);
    const injectEmbed = options.injectEmbed === true && request.method === 'GET';
    const injectShell = !injectEmbed && options.injectShell === true && target.mode === 'shell' && request.method === 'GET';
    const forceIdentity = (injectShell || injectEmbed) && wantsHtml(request);
    void authorize(target, { incomingCookie: request.headers?.cookie }).then((cookie) => {
      const headers = buildUpstreamHeaders(request, url, cookie, { forceIdentity, reuseIncomingHost });
      const upstream = requestModule(url)(url, {
        method: request.method,
        headers,
      }, (upstreamResponse) => {
        if (upstreamResponse.statusCode === 401) {
          cookieCache.delete(targetKey);
          if (attempt === 0 && (request.method === 'GET' || request.method === 'HEAD')) {
            upstreamResponse.resume();
            proxyHttp(request, response, target, path, 1, options);
            return;
          }
        }
        const responseHeaders = { ...upstreamResponse.headers };
        delete responseHeaders['set-cookie'];
        if (typeof responseHeaders.location === 'string') {
          responseHeaders.location = rewriteRedirectLocation(responseHeaders.location, url.origin);
        }
        const statusCode = upstreamResponse.statusCode ?? 502;
        const contentType = String(responseHeaders['content-type'] ?? '').toLowerCase();
        const shouldInjectHtml = (injectShell || injectEmbed)
          && statusCode !== 204
          && statusCode !== 304
          && contentType.includes('text/html');

        if (!shouldInjectHtml) {
          response.writeHead(statusCode, upstreamResponse.statusMessage, responseHeaders);
          upstreamResponse.pipe(response);
          return;
        }

        const chunks = [];
        let size = 0;
        let overflow = false;
        upstreamResponse.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_SHELL_HTML_BYTES) {
            overflow = true;
            chunks.length = 0;
            upstream.destroy();
            if (!response.headersSent) sendJson(response, 502, { error: `upstream ${targetKey} HTML response too large` });
            return;
          }
          chunks.push(chunk);
        });
        upstreamResponse.on('end', () => {
          if (overflow || response.headersSent || response.destroyed) return;
          void (async () => {
            try {
              const raw = Buffer.concat(chunks);
              const plain = await decodeBuffer(raw, responseHeaders['content-encoding']);
              const injected = injectEmbed
                ? injectEmbedScripts(plain.toString('utf8'), config, target)
                : injectShellScripts(plain.toString('utf8'), config, target);
              const body = Buffer.from(injected, 'utf8');
              delete responseHeaders['content-encoding'];
              delete responseHeaders['transfer-encoding'];
              delete responseHeaders.etag;
              responseHeaders['cache-control'] = 'no-store';
              responseHeaders['content-length'] = String(body.length);
              response.writeHead(statusCode, upstreamResponse.statusMessage, responseHeaders);
              response.end(body);
            } catch (error) {
              if (!response.headersSent) {
                sendJson(response, 502, { error: `upstream ${targetKey} HTML rewrite failed: ${error instanceof Error ? error.message : String(error)}` });
              } else {
                response.destroy();
              }
            }
          })();
        });
        upstreamResponse.on('error', () => {
          if (!response.headersSent) sendJson(response, 502, { error: `upstream ${targetKey} is unavailable` });
          else response.destroy();
        });
      });
      upstream.on('error', () => {
        if (!response.headersSent) sendJson(response, 502, { error: `upstream ${targetKey} is unavailable` });
        else response.destroy();
      });
      request.on('aborted', () => upstream.destroy());
      response.on('close', () => { if (!response.writableEnded) upstream.destroy(); });
      if (request.method !== 'GET' && request.method !== 'HEAD') request.pipe(upstream);
      else upstream.end();
    }).catch((error) => {
      if (!response.headersSent) sendJson(response, 502, { error: `upstream ${targetKey} authentication failed: ${error instanceof Error ? error.message : String(error)}` });
      else response.destroy();
    });
  }

  function proxyShellHttp(request, response, target, path = request.url ?? '/') {
    proxyHttp(request, response, target, path, 0, { injectShell: true });
  }

  function proxyEmbedHttp(request, response, target, path = '/') {
    proxyHttp(request, response, target, path, 0, { injectEmbed: true });
  }

  function proxyUpgradeRaw(request, socket, head, target, url, cookie) {
    const headers = {};
    for (const [key, value] of Object.entries(request.headers)) {
      if (value === undefined || ['host', 'origin', 'referer', 'cookie', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto'].includes(key.toLowerCase())) continue;
      headers[key] = value;
    }
    const { host, origin } = upstreamOriginHeaders(request, url, usesIncomingBrowserCookie(target));
    headers.host = host;
    headers.origin = origin;
    headers.cookie = cookie;
    const upstream = requestModule(url)(url, { method: 'GET', headers }, (upstreamResponse) => {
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

  async function proxyUpgradeMux(request, socket, head, target, url, cookie) {
    const wsModule = await loadWsModule();
    if (!wsModule) return false;
    const { WebSocket, WebSocketServer } = wsModule;
    const server = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    const shellOwnedStreams = new Set();
    const pending = [];
    let upstream;
    let downstream;
    const textOf = (data) => Buffer.isBuffer(data) ? data.toString('utf8') : Buffer.from(data).toString('utf8');

    const forwardClient = (data, isBinary = false) => {
      if (!upstream || upstream.readyState !== WebSocket.OPEN) {
        pending.push([data, isBinary]);
        return;
      }
      if (isBinary) {
        upstream.send(data, { binary: true });
        return;
      }
      const text = textOf(data);
      let message;
      try { message = JSON.parse(text); } catch { upstream.send(text); return; }
      // A shell-owned stream never reached the Host, so its cancel/end must not be
      // forwarded either; just drop the bookkeeping.
      if ((message?.type === 'cancel' || message?.type === 'end')
          && shellOwnedStreams.has(message.streamId)) {
        shellOwnedStreams.delete(message.streamId);
        return;
      }
      if (message?.type === 'open' && SHELL_OWNED_STREAMS.has(message.endpoint)) {
        // The mux protocol has no server-side `open` ack: a Host only ever sends
        // `item` / `error` / `end`. Replying with anything else makes the client
        // treat it as an invalid frame, fail every stream and close the socket
        // with 4002 — so this stream simply stays open and silent.
        shellOwnedStreams.add(message.streamId);
        return;
      }
      upstream.send(text);
    };

    server.handleUpgrade(request, socket, head, (ws) => {
      downstream = ws;
      const wsUrl = new URL(url);
      wsUrl.protocol = wsUrl.protocol === 'https:' ? 'wss:' : 'ws:';
      const { host, origin } = upstreamOriginHeaders(request, url, usesIncomingBrowserCookie(target));
      upstream = new WebSocket(wsUrl, {
        perMessageDeflate: false,
        headers: { host, origin, cookie },
      });
      upstream.on('open', () => {
        while (pending.length) {
          const [data, isBinary] = pending.shift();
          forwardClient(data, isBinary);
        }
      });
      upstream.on('message', (data, isBinary = false) => {
        if (isBinary) {
          downstream.send(data, { binary: true });
          return;
        }
        const text = textOf(data);
        if (shellOwnedStreams.size > 0) {
          try {
            const message = JSON.parse(text);
            if (shellOwnedStreams.has(message?.streamId)) return;
          } catch {
            // Non-JSON payload passes through verbatim.
          }
        }
        downstream.send(text);
      });
      downstream.on('message', forwardClient);
      downstream.on('close', () => { upstream.close(); server.close(); });
      upstream.on('close', () => { downstream.close(); server.close(); });
      downstream.on('error', () => upstream.terminate());
      upstream.on('error', () => downstream.terminate());
    });
    return true;
  }

  function proxyUpgrade(request, socket, head, target, path) {
    const incomingUrl = new URL(request.url ?? path, 'http://dreammate-switcher.invalid');
    const isEmbedMux = incomingUrl.searchParams.get('__dm_embed') === '1';
    const url = targetUrl(target, path);
    void authorize(target, { incomingCookie: request.headers?.cookie }).then(async (cookie) => {
      // In `data` mode the mux goes through the JSON proxy to keep
      // SHELL_OWNED_STREAMS isolated from remote plugin graphs. In `shell` mode
      // or embedded iframe mode (`__dm_embed=1`), the target owns its own UI &
      // plugin graph, so pluginEvents/follow passes straight through.
      if (path === '/api/remote.mux' && target.mode !== 'shell' && !isEmbedMux) {
        try {
          if (await proxyUpgradeMux(request, socket, head, target, url, cookie)) return;
        } catch {
          // Fall back to transparent upgrade when the optional ws module is unavailable.
        }
      }
      proxyUpgradeRaw(request, socket, head, target, url, cookie);
    }).catch(() => socket.destroy());
  }

  return { authorize, proxyHttp, proxyShellHttp, proxyEmbedHttp, proxyUpgrade, cookieCache };
}

function admissionRejection(admission) {
  return admission && typeof admission === 'object' && 'rejection' in admission ? admission.rejection : undefined;
}

function socketError(socket, status, reason) {
  if (socket.destroyed) return;
  socket.write(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  socket.destroy();
}

function hasRemoteShellTargets(config) {
  return config.targets.some((t) => !t.local && t.mode === 'shell');
}

function installShellInterceptors(server, ctx, config, switcher) {
  if (!server || typeof server.listeners !== 'function' || typeof server.removeListener !== 'function' || typeof server.on !== 'function') {
    return () => {};
  }
  const origRequestListeners = server.listeners('request');
  const origUpgradeListeners = server.listeners('upgrade');

  const requestInterceptor = (request, response) => {
    let pathname = '/';
    try { pathname = new URL(request.url ?? '/', 'http://dreammate-switcher.invalid').pathname; } catch { pathname = '/'; }
    if (!isSwitcherPath(pathname)) {
      const target = activeTarget(request, config);
      if (target && !target.local && target.mode === 'shell') {
        const admission = ctx.connection.admit(request);
        if (admissionRejection(admission) === undefined) {
          switcher.proxyShellHttp(request, response, target, request.url ?? '/');
          return;
        }
      }
    }
    for (const listener of origRequestListeners) listener.call(server, request, response);
  };

  const upgradeInterceptor = (request, socket, head) => {
    let pathname = '/';
    try { pathname = new URL(request.url ?? '/', 'http://dreammate-switcher.invalid').pathname; } catch { pathname = '/'; }
    if (!isSwitcherPath(pathname)) {
      const target = activeTarget(request, config);
      if (target && !target.local && target.mode === 'shell') {
        const admission = ctx.connection.admit(request);
        if (admissionRejection(admission) === undefined) {
          switcher.proxyUpgrade(request, socket, head, target, request.url ?? '/');
          return;
        }
      }
    }
    for (const listener of origUpgradeListeners) listener.call(server, request, socket, head);
  };

  for (const listener of origRequestListeners) server.removeListener('request', listener);
  for (const listener of origUpgradeListeners) server.removeListener('upgrade', listener);
  server.on('request', requestInterceptor);
  server.on('upgrade', upgradeInterceptor);

  return () => {
    server.removeListener('request', requestInterceptor);
    server.removeListener('upgrade', upgradeInterceptor);
    for (const listener of origRequestListeners) server.on('request', listener);
    for (const listener of origUpgradeListeners) server.on('upgrade', listener);
  };
}

/** DSH Host row: control API, authenticated reverse proxy, and boot injection. */
export async function apply(ctx, rawConfig = {}, options = {}) {
  const config = resolveHostSwitcherConfig(rawConfig);
  const switcher = createHostSwitcher(config);
  const lockResolver = options.sessionLockResolver ?? createSessionLockResolver();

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
      const target = activeTarget(request, config);
      sendJson(response, 200, {
        devices: config.devices.map(publicDevice),
        targets: config.targets.map(publicTarget),
        activeDeviceId: target?.deviceId,
        activeProfileId: target?.id,
        activeTargetKey: target?.targetKey,
      });
    },
  }));

  const registeredActivateKeys = new Set();
  const registerActivate = (key, target) => {
    if (registeredActivateKeys.has(key)) return;
    registeredActivateKeys.add(key);
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact',
      path: `${CONTROL_PATH}/${encodeURIComponent(key)}/activate`,
      handler(request, response) {
        if (!requireAdmission(request, response)) return;
        if (request.method !== 'POST') {
          sendJson(response, 405, { error: 'method not allowed' });
          return;
        }
        setSelectionCookie(response, config, target.targetKey, ctx.webServer.protocol === 'https:');
        sendJson(response, 200, {
          ok: true,
          activeDeviceId: target.deviceId,
          activeProfileId: target.id,
          activeTargetKey: target.targetKey,
        });
      },
    }));
  };

  for (const target of config.targets) {
    registerActivate(target.targetKey, target);
    ctx.effect(() => ctx.webServer.registerUpgrade({
      path: `${PROXY_PREFIX}/${encodeURIComponent(target.targetKey)}/api/remote.mux`,
      handler(request, socket, head) {
        if (!requireAdmission(request, socket)) return;
        switcher.proxyUpgrade(request, socket, head, target, '/api/remote.mux');
      },
    }));
  }

  // Backward-compat activate alias: posting /__dreammate/hosts/<deviceId>/activate
  // activates that device's defaultProfile when targetKey differs from device.id.
  for (const device of config.devices) {
    const def = device.profiles.find((p) => p.id === device.defaultProfile) ?? device.profiles[0];
    if (def && !registeredActivateKeys.has(device.id)) registerActivate(device.id, def);
  }

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: SESSION_OWNER_PREFIX,
    handler(request, response) {
      if (!requireAdmission(request, response)) return;
      if (request.method !== 'GET' && request.method !== 'HEAD') {
        sendJson(response, 405, { error: 'method not allowed' });
        return;
      }
      const parsed = new URL(request.url ?? '/', 'http://invalid');
      const match = /^\/__dreammate\/sessions\/([^/]+)\/owner$/.exec(parsed.pathname);
      if (!match) {
        sendJson(response, 404, { error: 'not found' });
        return;
      }
      let sessionId;
      try { sessionId = decodeURIComponent(match[1]); } catch { sessionId = ''; }
      if (!isValidSessionId(sessionId)) {
        sendJson(response, 400, { ok: false, error: 'invalid sessionId' });
        return;
      }
      const fresh = parsed.searchParams.get('fresh') === '1';
      const current = activeTarget(request, config);
      void lockResolver.resolveOwner(sessionId, config, { activeTarget: current, fresh }).then((result) => {
        if (!result.ok) {
          sendJson(response, 400, result);
          return;
        }
        const body = result.owned && !result.self && !result.external && result.targetKey
          ? { ...result, embedUrl: buildEmbedUrl(result.targetKey, sessionId) }
          : result;
        sendJson(response, 200, body);
      }).catch((error) => {
        sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      });
    },
  }));

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: EMBED_PREFIX,
    handler(request, response) {
      if (!requireAdmission(request, response)) return;
      const match = /^\/__dreammate\/embed\/([^/]+)(\/.*)?$/.exec(new URL(request.url ?? '/', 'http://invalid').pathname);
      const rawKey = match ? decodeURIComponent(match[1]) : undefined;
      const target = resolveTarget(config, rawKey);
      if (!target) {
        sendJson(response, 404, { error: 'unknown device' });
        return;
      }
      const path = upstreamTarget(request.url, rawKey, EMBED_PREFIX);
      if (!path) {
        sendJson(response, 404, { error: 'invalid embed path' });
        return;
      }
      switcher.proxyEmbedHttp(request, response, target, path);
    },
  }));

  ctx.effect(() => ctx.webServer.register({
    kind: 'prefix',
    path: PROXY_PREFIX,
    handler(request, response) {
      if (!requireAdmission(request, response)) return;
      const match = /^\/__dreammate\/proxy\/([^/]+)(\/.*)?$/.exec(new URL(request.url ?? '/', 'http://invalid').pathname);
      const rawKey = match ? decodeURIComponent(match[1]) : undefined;
      const target = resolveTarget(config, rawKey);
      if (!target) {
        sendJson(response, 404, { error: 'unknown device' });
        return;
      }
      const path = upstreamTarget(request.url, rawKey);
      if (!path) {
        sendJson(response, 404, { error: 'invalid proxy path' });
        return;
      }
      switcher.proxyHttp(request, response, target, path);
    },
  }));

  if (hasRemoteShellTargets(config) && ctx.webServer.server) {
    ctx.effect(() => installShellInterceptors(ctx.webServer.server, ctx, config, switcher));
  }

  ctx.effect(() => ctx.webServer.tapIndex((html) => injectBootScript(html, config)));
}
