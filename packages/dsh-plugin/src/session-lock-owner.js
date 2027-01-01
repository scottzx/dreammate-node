// Local DSH session write-lock owner discovery.
//
// DSH holds an OS file lock on `<dshHome>/sessions/<workspace>/<sessionId>/session.lock`
// (a 0-byte file without PID metadata). When two local profiles (such as `desk` and
// `superagent`) share `~/.dsh/sessions/`, inspecting open `session.lock` descriptors
// of running DSH Host processes identifies the exact owning profile without touching
// the lock file or perturbing any active session.

import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFileCb);

export const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const DEFAULT_CACHE_TTL_MS = 1500;
const EXEC_TIMEOUT_MS = 2500;

export function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

function isDshHostCommand(args) {
  if (!args || typeof args !== 'string') return false;
  // Exclude helper/sidecar processes that never own session.lock write handles.
  if (/(?:acp-mcp-stdio|dsh-cua-native|embed-shim|dsh-token-gateway|\btmux\b)/i.test(args)) {
    return false;
  }
  return /(?:dsh-desktop-host|@deepseek-ai\/dsh\/lib\/bin\.js|\/dsh\/lib\/bin\.js|\bdsh\s+(?:web|--profile))/i.test(args);
}

function extractFlagValue(args, flag) {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(`(?:^|\\s)${escaped}(?:=|\\s+)(?:"([^"]+)"|'([^']+)'|([^\\s]+))`);
  const match = re.exec(args);
  if (!match) return undefined;
  return (match[1] ?? match[2] ?? match[3] ?? '').trim() || undefined;
}

/** Parse `ps -axo pid=,args=` output into a Map<pid, { pid, profileId, port? }>. */
export function parseDshProcesses(psOutput) {
  const result = new Map();
  if (typeof psOutput !== 'string' || !psOutput.trim()) return result;
  for (const rawLine of psOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^(\d+)\s+([\s\S]+)$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const args = match[2];
    if (!Number.isSafeInteger(pid) || pid <= 0 || !isDshHostCommand(args)) continue;
    const profileId = extractFlagValue(args, '--profile') || 'desktop';
    const rawPort = extractFlagValue(args, '--port');
    const port = rawPort && /^\d+$/.test(rawPort) ? Number.parseInt(rawPort, 10) : undefined;
    result.set(pid, { pid, profileId, ...(port ? { port } : {}) });
  }
  return result;
}

/** Parse `lsof -Fn -p <pids>` output into a Map<sessionId, { pid, profileId, port? }>. */
export function parseLsofSessionLocks(lsofOutput, processMap) {
  const locks = new Map();
  if (typeof lsofOutput !== 'string' || !lsofOutput.trim()) return locks;
  let currentPid = null;
  for (const rawLine of lsofOutput.split(/\r?\n/)) {
    if (!rawLine) continue;
    const tag = rawLine[0];
    const value = rawLine.slice(1);
    if (tag === 'p') {
      const parsed = Number.parseInt(value, 10);
      currentPid = Number.isSafeInteger(parsed) ? parsed : null;
      continue;
    }
    if (tag === 'n' && currentPid !== null) {
      const owner = processMap.get(currentPid);
      if (!owner) continue;
      // Match `.../<sessionId>/session.lock` (both POSIX and Windows separators just in case).
      const lockMatch = /[/\\]([^/\\]+)[/\\]session\.lock$/.exec(value);
      if (!lockMatch) continue;
      const sessionId = lockMatch[1];
      if (!isValidSessionId(sessionId)) continue;
      if (!locks.has(sessionId)) locks.set(sessionId, owner);
    }
  }
  return locks;
}

function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    return u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '::1' || u.hostname === '[::1]';
  } catch {
    return false;
  }
}

function portOfUrl(rawUrl) {
  try {
    const u = new URL(rawUrl);
    if (u.port) return Number.parseInt(u.port, 10);
    return u.protocol === 'https:' ? 443 : 80;
  } catch {
    return undefined;
  }
}

/** Match a local DSH process `{ profileId, port }` against configured local-device targets. */
export function matchLocalTarget(config, owner) {
  if (!config || !owner) return undefined;
  const localDeviceIds = new Set(
    (config.devices ?? []).filter((d) => d.local).map((d) => d.id),
  );
  const candidates = (config.targets ?? []).filter(
    (t) => t.local || localDeviceIds.has(t.deviceId) || isLoopbackUrl(t.url),
  );
  if (candidates.length === 0) return undefined;

  const lowerProfile = String(owner.profileId ?? '').toLowerCase();
  const byExactId = candidates.find((t) => String(t.id ?? '').toLowerCase() === lowerProfile);
  if (byExactId) return byExactId;

  if (owner.port) {
    const byPort = candidates.find((t) => portOfUrl(t.url) === owner.port);
    if (byPort) return byPort;
  }

  // Common alias: desktop/default profile often maps to the local default target.
  if (lowerProfile === 'desktop' || lowerProfile === 'default') {
    return candidates.find((t) => t.local) ?? candidates[0];
  }
  return undefined;
}

export function createSessionLockResolver({
  ttlMs = DEFAULT_CACHE_TTL_MS,
  execFileImpl = execFileAsync,
  now = () => Date.now(),
} = {}) {
  let cachedAt = 0;
  let cachedLocks = null;
  let inflight = null;

  async function scanLocks() {
    let psOut = '';
    try {
      const res = await execFileImpl('ps', ['-axo', 'pid=,args='], {
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
      });
      psOut = typeof res === 'string' ? res : String(res?.stdout ?? '');
    } catch {
      return new Map();
    }
    const processes = parseDshProcesses(psOut);
    if (processes.size === 0) return new Map();

    const pids = [...processes.keys()].join(',');
    let lsofOut = '';
    try {
      const res = await execFileImpl('lsof', ['-Fn', '-p', pids], {
        timeout: EXEC_TIMEOUT_MS,
        maxBuffer: 8 * 1024 * 1024,
      });
      lsofOut = typeof res === 'string' ? res : String(res?.stdout ?? '');
    } catch (error) {
      // lsof exits 1 when some PIDs exit mid-scan or have no matches; partial stdout is still valid.
      lsofOut = typeof error?.stdout === 'string' ? error.stdout : '';
    }
    return parseLsofSessionLocks(lsofOut, processes);
  }

  async function getLockSnapshot({ fresh = false } = {}) {
    const ts = now();
    if (!fresh && cachedLocks && (ts - cachedAt) < ttlMs) {
      return cachedLocks;
    }
    if (!fresh && inflight) return inflight;
    const promise = scanLocks().then((locks) => {
      cachedLocks = locks;
      cachedAt = now();
      return locks;
    }).finally(() => {
      if (inflight === promise) inflight = null;
    });
    inflight = promise;
    return promise;
  }

  async function resolveOwner(sessionId, config, { activeTarget, fresh = false } = {}) {
    if (!isValidSessionId(sessionId)) {
      return { ok: false, error: 'invalid sessionId' };
    }
    const locks = await getLockSnapshot({ fresh });
    const lockOwner = locks.get(sessionId);
    if (!lockOwner) {
      return { ok: true, sessionId, owned: false };
    }
    const target = matchLocalTarget(config, lockOwner);
    if (!target) {
      return {
        ok: true,
        sessionId,
        owned: true,
        self: false,
        external: true,
        profileId: lockOwner.profileId,
        pid: lockOwner.pid,
      };
    }
    const self = Boolean(activeTarget && target.targetKey === activeTarget.targetKey);
    return {
      ok: true,
      sessionId,
      owned: true,
      self,
      external: false,
      targetKey: target.targetKey,
      deviceId: target.deviceId,
      deviceLabel: target.deviceLabel,
      profileId: target.id,
      label: target.label,
      mode: target.mode,
    };
  }

  return {
    getLockSnapshot,
    resolveOwner,
    clearCache() {
      cachedLocks = null;
      cachedAt = 0;
    },
  };
}
