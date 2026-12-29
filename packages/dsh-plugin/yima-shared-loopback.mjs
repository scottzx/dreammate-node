// Loader adapter shipped with the DreamMate DSH plugin; it keeps the contract
// of the standalone dsh-config profile extension of the same name.
//
// Fixed loopback entry for the desktop profile's own web server. Tailscale
// Serve proxies the phone and the browser to this port so requests share the
// desktop process's session writer instead of starting a second `dsh web`.
//
// When remote slimming is enabled (default), `/api/remote.mux` WebSocket streams
// (`session/follow`, `session/observeEvent`) and history paging endpoints
// (`POST /api/session/page`, `/api/session/events`) keep user and assistant
// message blocks intact while keeping only tool call names and omitting heavy
// tool outputs, `meta` dumps, redundant `assistant/message.data.stream` replay
// buffers, and `request/header.header.tools` schemas. The local Electron desktop
// UI does not traverse this loopback listener and stays 100% untouched.
//
// The list endpoints a remote browser pulls on its first frame join the same
// treatment: `POST /api/session/list` drops the projection keys the remote list
// view never renders, and `POST /api/commands/list` drops the prose of every
// descriptor and is cached for a short window so a reconnect storm (the client
// re-pulls the whole table for every session key on every reconnect) costs no
// upstream work.
//
// The DSH web server only knows gzip. This entry re-encodes its own responses
// with brotli when the client accepts it and keeps the immutable client
// bundles (`/assets/`, `/plugins/`) compressed in memory, so the cold start of
// a phone browser drops by roughly a quarter of its bytes.

import { createServer, request as httpRequest } from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { brotliCompress, brotliDecompress, constants as zlibConstants, gunzip, gzip } from 'node:zlib';

const brotliCompressAsync = promisify(brotliCompress);
const brotliDecompressAsync = promisify(brotliDecompress);
const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export const name = 'yima-shared-loopback';
export const inject = ['connection', 'connection.authentication', 'webServer', 'typertGateway'];

const REMOTE_STREAM_MUX_PATH = '/api/remote.mux';
const HOST_SWITCHER_PROXY_RE = /^\/__dreammate\/proxy\/[^/]+(\/.*)$/;
const DEFAULT_HOST_SWITCHER_COOKIE = 'dsh_dreammate_host';

function readHostSwitcherTarget(req, cookieName = DEFAULT_HOST_SWITCHER_COOKIE) {
  const header = req?.headers?.cookie;
  if (!header) return '';
  for (const part of String(header).split(';')) {
    const at = part.indexOf('=');
    if (at <= 0) continue;
    const key = part.slice(0, at).trim();
    if (key === cookieName) return part.slice(at + 1).trim();
  }
  return '';
}

/** Strip the Host Switcher proxy mount (`/__dreammate/proxy/<id>`) when present. */
export function unwrapProxiedPath(pathname) {
  const match = HOST_SWITCHER_PROXY_RE.exec(pathname);
  return match ? match[1] : pathname;
}

/** Resolve the slim HTTP route for either a local path or a Host Switcher proxied path. */
export function matchSlimHttpRoute(pathname) {
  return SLIM_HTTP_ROUTES.get(unwrapProxiedPath(pathname));
}

/** Whether an upgrade path targets a Host Switcher proxied `/api/remote.mux` socket. */
export function isProxiedRemoteMuxPath(pathname) {
  const match = HOST_SWITCHER_PROXY_RE.exec(pathname);
  return match !== null && match[1] === REMOTE_STREAM_MUX_PATH;
}
// Every proxied HTTP route: the two history paging endpoints plus the list
// endpoints a remote browser pulls on its first frame.
const SLIM_HTTP_ROUTES = new Map([
  ['/api/session/page', { methods: ['POST'], transform: 'rpcRecords' }],
  ['/api/session/events', { methods: ['POST'], transform: 'rpcRecords' }],
  ['/api/session/list', { methods: ['POST'], transform: 'sessionList' }],
  ['/api/commands/list', { methods: ['POST'], transform: 'commandList', cacheTtlMs: 'commandListCacheTtlMs' }],
]);
// Static client payloads the remote browser pulls once per cold start. They
// are immutable and text-shaped, so a cached brotli re-encode pays off.
const COMPRESSIBLE_ASSET_PREFIXES = ['/assets/', '/plugins/'];
const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
const DEFAULT_MAX_MISSED_HEARTBEATS = 2;
const DEFAULT_STREAM_INBOX_BYTES = 262_144;
const DEFAULT_COMPRESSION_LEVEL = 6;
const DEFAULT_BROTLI_QUALITY = 4;
const COMPRESS_THRESHOLD_BYTES = 512;
const MAX_CACHED_REQUEST_BYTES = 65_536;
const MAX_ASSET_CACHE_BYTES = 64 * 1024 * 1024;
// Keep HTTP keep-alive comfortably above reverse-proxy (Tailscale Serve / Electron fetch)
// idle windows so Node's 5s default never races a pooled connection reuse with ECONNRESET.
const DEFAULT_SERVER_KEEP_ALIVE_TIMEOUT_MS = 65_000;
const DEFAULT_SERVER_HEADERS_TIMEOUT_MS = 66_000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 30_000;

export const DEFAULT_SLIM_CONFIG = Object.freeze({
  enabled: true,
  // Initial history budget for session/follow (DSH default: maxMessages=500, minMessages=50, minTurns=2).
  // 200 keeps a long conversation readable on a phone while the tool-output
  // trimming below does the heavy lifting; the window stays bounded so one
  // session can never ship its whole history in one frame.
  maxMessages: 200,
  // The turn window is what actually decides how much history the phone gets:
  // the host stops at the first Turn boundary after both minima, so the
  // message cap above only ever acts as a safety net.
  minMessages: 50,
  minTurns: 1,
  // Strip tool call arguments so the UI displays only the tool name.
  stripToolArguments: true,
  // Keep task/plan/todo/goal tool calls and their results intact. These carry
  // the user-visible plan, not bulky incidental tool output.
  preserveTaskTools: true,
  // Omit tool/result output body & meta (keep error indicator when isError=true).
  omitToolResults: true,
  // Optional short placeholder text inside tool/result content; empty string yields content=[].
  toolResultPlaceholder: '',
  // Keep a short error summary when a tool failed (preserves validateSessionEventData invariant).
  keepToolError: true,
  maxToolErrorChars: 240,
  // Strip redundant data.stream replay chunks on settled assistant/message events.
  dropAssistantStream: true,
  // Remove request/header.data.header.tools schema list (~50 KB each).
  stripRequestHeaderTools: true,
  // Truncate oversized job labels/details.
  maxJobLabelChars: 160,
  // Drop compaction/summary rawOutput while keeping summary.
  dropCompactionRawOutput: true,
  // Slim live assistant-stream tool-call argument deltas (keeps text/reasoning deltas intact).
  slimLiveToolDeltas: true,
  // Trim the session list payload: every row carries a full projection dump
  // (~1 KB), and the remote list view only renders a few of its keys. The
  // dropped keys are accounting or duplicate state; the live control stream
  // re-supplies them when a session is opened.
  slimSessionList: true,
  dropSessionListValues: ['tokenUsage', 'workingDirectory', 'modelSelection'],
  // Trim the command table: keep the identity fields, cut the prose.
  slimCommandList: true,
  maxCommandDescriptionChars: 200,
  maxCommandHintChars: 120,
  // Serve a repeated identical command-table pull from memory for this long.
  // A reconnect storm (the client re-pulls the whole table per session key on
  // every reconnect) then costs zero upstream work.
  commandListCacheTtlMs: 30_000,
  // HTTP response encoding for proxied payloads: 'auto' prefers brotli, which
  // the DSH web server never emits (it only knows gzip).
  httpCompression: 'auto',
  brotliQuality: DEFAULT_BROTLI_QUALITY,
  // Re-encode static client payloads (JS/CSS bundles) with brotli and keep
  // them in memory; they are immutable, so the cache is safe.
  compressAssets: true,
  assetCacheTtlMs: 3_600_000,
});

function positiveInt(value, fallback) {
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function nonNegativeInt(value, fallback) {
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function stringList(value, fallback) {
  if (!Array.isArray(value)) return [...fallback];
  const out = value.filter((item) => typeof item === 'string' && item.length > 0);
  return out.length > 0 ? out : [...fallback];
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function truncateText(text, maxChars) {
  if (typeof text !== 'string' || text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}…`;
}

export function resolveSlimConfig(raw) {
  if (raw === false) {
    return Object.freeze({ ...DEFAULT_SLIM_CONFIG, enabled: false });
  }
  const input = raw && typeof raw === 'object' ? raw : {};
  const enabled = input.enabled !== false;
  const maxMessages = positiveInt(input.maxMessages, DEFAULT_SLIM_CONFIG.maxMessages);
  const minMessages = Math.min(positiveInt(input.minMessages, DEFAULT_SLIM_CONFIG.minMessages), maxMessages);
  const minTurns = positiveInt(input.minTurns, DEFAULT_SLIM_CONFIG.minTurns);
  return Object.freeze({
    enabled,
    maxMessages,
    minMessages,
    minTurns,
    stripToolArguments: input.stripToolArguments !== false,
    preserveTaskTools: input.preserveTaskTools !== false,
    omitToolResults: input.omitToolResults !== false,
    toolResultPlaceholder: typeof input.toolResultPlaceholder === 'string'
      ? input.toolResultPlaceholder
      : DEFAULT_SLIM_CONFIG.toolResultPlaceholder,
    keepToolError: input.keepToolError !== false,
    maxToolErrorChars: positiveInt(input.maxToolErrorChars, DEFAULT_SLIM_CONFIG.maxToolErrorChars),
    dropAssistantStream: input.dropAssistantStream !== false,
    stripRequestHeaderTools: input.stripRequestHeaderTools !== false,
    maxJobLabelChars: positiveInt(input.maxJobLabelChars, DEFAULT_SLIM_CONFIG.maxJobLabelChars),
    dropCompactionRawOutput: input.dropCompactionRawOutput !== false,
    slimLiveToolDeltas: input.slimLiveToolDeltas !== false,
    slimSessionList: input.slimSessionList !== false,
    dropSessionListValues: Object.freeze(stringList(
      input.dropSessionListValues,
      DEFAULT_SLIM_CONFIG.dropSessionListValues,
    )),
    slimCommandList: input.slimCommandList !== false,
    maxCommandDescriptionChars: positiveInt(
      input.maxCommandDescriptionChars,
      DEFAULT_SLIM_CONFIG.maxCommandDescriptionChars,
    ),
    maxCommandHintChars: positiveInt(input.maxCommandHintChars, DEFAULT_SLIM_CONFIG.maxCommandHintChars),
    commandListCacheTtlMs: nonNegativeInt(
      input.commandListCacheTtlMs,
      DEFAULT_SLIM_CONFIG.commandListCacheTtlMs,
    ),
    httpCompression: input.httpCompression === 'gzip' || input.httpCompression === 'brotli' || input.httpCompression === 'none'
      ? input.httpCompression
      : DEFAULT_SLIM_CONFIG.httpCompression,
    brotliQuality: Number.isSafeInteger(input.brotliQuality) && input.brotliQuality >= 1 && input.brotliQuality <= 11
      ? input.brotliQuality
      : DEFAULT_SLIM_CONFIG.brotliQuality,
    compressAssets: input.compressAssets !== false,
    assetCacheTtlMs: nonNegativeInt(input.assetCacheTtlMs, DEFAULT_SLIM_CONFIG.assetCacheTtlMs),
  });
}

export function rewriteFollowOpenPayload(payload, config = DEFAULT_SLIM_CONFIG) {
  if (!isPlainObject(payload) || !isPlainObject(payload.args)) return payload;
  const req = payload.args.request;
  if (!isPlainObject(req)) return payload;

  const nextMax = typeof req.maxMessages === 'number' && Number.isSafeInteger(req.maxMessages) && req.maxMessages > 0
    ? Math.min(req.maxMessages, config.maxMessages)
    : config.maxMessages;

  let nextTurnWindow = req.turnWindow;
  if (isPlainObject(req.turnWindow)) {
    const rawMinMsg = Number.isSafeInteger(req.turnWindow.minMessages) && req.turnWindow.minMessages > 0
      ? Math.min(req.turnWindow.minMessages, config.minMessages, nextMax)
      : Math.min(config.minMessages, nextMax);
    const rawMinTurns = Number.isSafeInteger(req.turnWindow.minTurns) && req.turnWindow.minTurns > 0
      ? Math.min(req.turnWindow.minTurns, config.minTurns)
      : config.minTurns;
    nextTurnWindow = { minMessages: rawMinMsg, minTurns: rawMinTurns };
  } else if (req.turnWindow === undefined) {
    nextTurnWindow = { minMessages: Math.min(config.minMessages, nextMax), minTurns: config.minTurns };
  }

  return {
    args: {
      ...payload.args,
      request: {
        ...req,
        maxMessages: nextMax,
        turnWindow: nextTurnWindow,
      },
    },
  };
}

function extractFirstText(content) {
  if (!Array.isArray(content)) return '';
  for (const block of content) {
    if (block && typeof block === 'object' && typeof block.text === 'string' && block.text.trim()) {
      return block.text.trim();
    }
  }
  return '';
}

function slimAcpToolBlock(block, config) {
  if (!block || typeof block !== 'object' || !block.acpTool || typeof block.acpTool !== 'object') {
    return block;
  }
  const tool = block.acpTool.tool;
  if (!tool || typeof tool !== 'object' || Array.isArray(tool)) return block;
  if (config.preserveTaskTools && isTaskToolName(tool.name)) return block;
  let changed = false;
  const nextTool = { ...tool };
  if (config.stripToolArguments && Object.hasOwn(nextTool, 'rawInput') && nextTool.rawInput !== undefined) {
    if (typeof nextTool.rawInput !== 'object' || nextTool.rawInput === null || Object.keys(nextTool.rawInput).length > 0) {
      nextTool.rawInput = {};
      changed = true;
    }
  }
  if (config.omitToolResults) {
    if (Object.hasOwn(nextTool, 'rawOutput') && nextTool.rawOutput !== undefined) {
      if (typeof nextTool.rawOutput !== 'object' || nextTool.rawOutput === null || Object.keys(nextTool.rawOutput).length > 0) {
        nextTool.rawOutput = {};
        changed = true;
      }
    }
    if (Array.isArray(nextTool.content) && nextTool.content.length > 0) {
      nextTool.content = [];
      changed = true;
    }
  }
  if (!changed) return block;
  return {
    ...block,
    acpTool: {
      ...block.acpTool,
      tool: nextTool,
    },
  };
}

export function isTaskToolName(name) {
  return typeof name === 'string' && /(?:^|_)(?:todo|plan|task|goal|schedule)(?:_|$)/i.test(name);
}

function taskCallId(event) {
  const source = event?.data?.message?.source;
  return source?.callId === undefined ? undefined : String(source.callId);
}

// Dropped tool arguments keep the tool NAME but must not render as a summary.
// DSH's card derives its text from `firstLine(arguments)`; a literal '{}'
// parses as an empty object and the row then shows "{}" instead of the tool
// title. A single newline splits to '' at index 0, so the card falls back to
// its localized title ("Run command") or the generic tool name.
const STRIPPED_ARGUMENTS = '\n';

/** Whether a string is already a stripped placeholder, so re-slimming stays idempotent. */
function isStrippedArguments(value) {
  return value === STRIPPED_ARGUMENTS || value === '{}';
}

export function slimSessionEvent(event, config = DEFAULT_SLIM_CONFIG, preservedTaskCalls) {
  if (!event || typeof event !== 'object' || typeof event.type !== 'string') return event;
  const data = event.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) return event;

  switch (event.type) {
    case 'user/message':
      return event;

    case 'assistant/attempt': {
      if (!config.dropAssistantStream || !Array.isArray(data.stream) || data.stream.length === 0) {
        return event;
      }
      // Keep an empty array (never omit) because dsh-client-ui-trajectory iterates event.data.stream.
      return { ...event, data: { ...data, stream: [] } };
    }

    case 'assistant/message': {
      let changed = false;
      let nextData = data;
      if (config.dropAssistantStream && Array.isArray(data.stream) && data.stream.length > 0) {
        // Keep an empty array (never omit) because dsh-client-ui-trajectory iterates event.data.stream.
        nextData = { ...nextData, stream: [] };
        changed = true;
      }
      if ((config.stripToolArguments || config.omitToolResults)
          && nextData.message && typeof nextData.message === 'object'
          && Array.isArray(nextData.message.content)) {
        let contentChanged = false;
        const nextContent = nextData.message.content.map((block) => {
          if (config.stripToolArguments && block && typeof block === 'object' && block.type === 'tool-call'
              && !(config.preserveTaskTools && isTaskToolName(block.name))
              && typeof block.arguments === 'string' && !isStrippedArguments(block.arguments)) {
            contentChanged = true;
            return { ...block, arguments: STRIPPED_ARGUMENTS };
          }
          const slimAcp = slimAcpToolBlock(block, config);
          if (slimAcp !== block) {
            contentChanged = true;
            return slimAcp;
          }
          return block;
        });
        if (contentChanged) {
          nextData = { ...nextData, message: { ...nextData.message, content: nextContent } };
          changed = true;
        }
      }
      return changed ? { ...event, data: nextData } : event;
    }

    case 'tool/call': {
      if (config.preserveTaskTools && isTaskToolName(data.name)) return event;
      if (!config.stripToolArguments || typeof data.arguments !== 'string' || isStrippedArguments(data.arguments)) {
        return event;
      }
      return { ...event, data: { ...data, arguments: STRIPPED_ARGUMENTS } };
    }

    case 'tool/result': {
      if (config.preserveTaskTools && preservedTaskCalls?.has(taskCallId(event))) return event;
      if (!config.omitToolResults) return event;
      const message = data.message;
      if (!message || typeof message !== 'object' || Array.isArray(message)) return event;

      const isError = message.isError === true || data.error !== undefined;
      let nextContent = [];
      if (isError && config.keepToolError) {
        const firstText = extractFirstText(message.content);
        const summary = firstText
          ? truncateText(firstText, config.maxToolErrorChars)
          : (typeof data.error?.message === 'string'
            ? truncateText(data.error.message, config.maxToolErrorChars)
            : '');
        if (summary) nextContent = [{ type: 'text', text: summary }];
      } else if (config.toolResultPlaceholder) {
        nextContent = [{ type: 'text', text: config.toolResultPlaceholder }];
      }

      const nextMessage = {
        ...message,
        content: nextContent,
        ...(data.error !== undefined ? { isError: true } : {}),
      };
      const { meta: _droppedMeta, ...restData } = data;
      return { ...event, data: { ...restData, message: nextMessage } };
    }

    case 'tool/ptc-dispatch-start':
    case 'tool/ptc-dispatch': {
      if (config.preserveTaskTools && isTaskToolName(data.name)) return event;
      let changed = false;
      const nextData = { ...data };
      if (config.stripToolArguments && Object.hasOwn(nextData, 'arguments')) {
        nextData.arguments = {};
        changed = true;
      }
      if (config.omitToolResults) {
        if (Array.isArray(nextData.content) && nextData.content.length > 0) {
          nextData.content = [];
          changed = true;
        }
        if (Object.hasOwn(nextData, 'meta')) {
          delete nextData.meta;
          changed = true;
        }
      }
      return changed ? { ...event, data: nextData } : event;
    }

    case 'request/header': {
      if (!config.stripRequestHeaderTools) return event;
      const header = data.header;
      if (!header || typeof header !== 'object' || Array.isArray(header) || !Object.hasOwn(header, 'tools')) {
        return event;
      }
      // validateSessionEventData rejects an empty tools array; omit the key entirely.
      const { tools: _droppedTools, ...restHeader } = header;
      return { ...event, data: { ...data, header: restHeader } };
    }

    case 'job/registered':
    case 'job/settled': {
      let changed = false;
      const nextData = { ...data };
      if (typeof nextData.label === 'string' && nextData.label.length > config.maxJobLabelChars) {
        nextData.label = truncateText(nextData.label, config.maxJobLabelChars);
        changed = true;
      }
      if (typeof nextData.detail === 'string' && nextData.detail.length > config.maxJobLabelChars) {
        nextData.detail = truncateText(nextData.detail, config.maxJobLabelChars);
        changed = true;
      }
      return changed ? { ...event, data: nextData } : event;
    }

    case 'compaction/summary': {
      if (!config.dropCompactionRawOutput || !Object.hasOwn(data, 'rawOutput')) return event;
      const { rawOutput: _dropped, ...restData } = data;
      return { ...event, data: restData };
    }

    default:
      return event;
  }
}

function slimRecord(record, config, preservedTaskCalls) {
  if (!record || typeof record !== 'object' || record.type !== 'event' || !record.event) return record;
  if (config.preserveTaskTools && record.event.type === 'tool/call' && isTaskToolName(record.event.data?.name)) {
    preservedTaskCalls?.add(String(record.event.data.callId));
  }
  const slimmed = slimSessionEvent(record.event, config, preservedTaskCalls);
  return slimmed === record.event ? record : { ...record, event: slimmed };
}

function slimLiveChunk(chunk, config) {
  if (!config.slimLiveToolDeltas || !chunk || typeof chunk !== 'object') return chunk;
  if (chunk.type === 'tool-call-delta' && typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0) {
    return { ...chunk, argumentsDelta: '' };
  }
  if (chunk.type === 'block-end' && chunk.block && typeof chunk.block === 'object') {
    if (chunk.block.type === 'tool-call' && typeof chunk.block.arguments === 'string'
        && !isStrippedArguments(chunk.block.arguments)) {
      return { ...chunk, block: { ...chunk.block, arguments: STRIPPED_ARGUMENTS } };
    }
    const slimAcp = slimAcpToolBlock(chunk.block, config);
    if (slimAcp !== chunk.block) {
      return { ...chunk, block: slimAcp };
    }
  }
  return chunk;
}

function slimAssistantStreamRecord(record, config) {
  if (!record || typeof record !== 'object') return record;
  if (record.type === 'tool-call-chunks' && config.slimLiveToolDeltas && Array.isArray(record.args)) {
    const hasNonEmpty = record.args.some((a) => typeof a === 'string' && a.length > 0);
    if (hasNonEmpty) return { ...record, args: record.args.map(() => '') };
  }
  if (record.type === 'chunk' && record.chunk) {
    const nextChunk = slimLiveChunk(record.chunk, config);
    if (nextChunk !== record.chunk) return { ...record, chunk: nextChunk };
  }
  return record;
}

export function slimFollowFrame(frame, config = DEFAULT_SLIM_CONFIG) {
  if (!frame || typeof frame !== 'object') return frame;

  if (frame.type === 'snapshot' && Array.isArray(frame.records)) {
    let changed = false;
    const preservedTaskCalls = new Set();
    const nextRecords = frame.records.map((rec) => {
      const next = slimRecord(rec, config, preservedTaskCalls);
      if (next !== rec) changed = true;
      return next;
    });
    let nextAssistantStream = frame.assistantStream;
    if (config.slimLiveToolDeltas && nextAssistantStream && typeof nextAssistantStream === 'object') {
      if (Array.isArray(nextAssistantStream.chunks) && nextAssistantStream.chunks.length > 0) {
        let chunksChanged = false;
        const nextChunks = nextAssistantStream.chunks.map((c) => {
          const next = slimLiveChunk(c, config);
          if (next !== c) chunksChanged = true;
          return next;
        });
        if (chunksChanged) {
          nextAssistantStream = { ...nextAssistantStream, chunks: nextChunks };
          changed = true;
        }
      }
      const aa = nextAssistantStream.activeAttempt;
      if (aa && typeof aa === 'object' && Array.isArray(aa.stream) && aa.stream.length > 0) {
        let streamChanged = false;
        const nextStream = aa.stream.map((rec) => {
          const next = slimAssistantStreamRecord(rec, config);
          if (next !== rec) streamChanged = true;
          return next;
        });
        if (streamChanged) {
          nextAssistantStream = { ...nextAssistantStream, activeAttempt: { ...aa, stream: nextStream } };
          changed = true;
        }
      }
    }
    if (!changed) return frame;
    return {
      ...frame,
      records: nextRecords,
      ...(frame.assistantStream !== undefined ? { assistantStream: nextAssistantStream } : {}),
    };
  }

  if (frame.type === 'event' && frame.event) {
    return slimRecord(frame, config);
  }

  if (frame.type === 'assistant-stream' && frame.frame && typeof frame.frame === 'object') {
    const inner = frame.frame;
    if (inner.type === 'chunk' && inner.chunk) {
      const nextChunk = slimLiveChunk(inner.chunk, config);
      if (nextChunk !== inner.chunk) {
        return { ...frame, frame: { ...inner, chunk: nextChunk } };
      }
    } else if (inner.type === 'chunks' && Array.isArray(inner.chunks)) {
      let changed = false;
      const nextChunks = inner.chunks.map((c) => {
        const next = slimLiveChunk(c, config);
        if (next !== c) changed = true;
        return next;
      });
      if (changed) {
        return { ...frame, frame: { ...inner, chunks: nextChunks } };
      }
    }
  }

  return frame;
}

export function slimRpcResponseBody(body, config = DEFAULT_SLIM_CONFIG) {
  if (!body || typeof body !== 'object') return { body, changed: false };
  const result = body.result;
  if (!result || typeof result !== 'object' || result.ok !== true || !result.value) {
    return { body, changed: false };
  }
  const page = result.value;
  if (typeof page !== 'object' || !Array.isArray(page.records)) {
    return { body, changed: false };
  }
  let changed = false;
  const preservedTaskCalls = new Set();
  const nextRecords = page.records.map((rec) => {
    const next = slimRecord(rec, config, preservedTaskCalls);
    if (next !== rec) changed = true;
    return next;
  });
  if (!changed) return { body, changed: false };
  return {
    changed: true,
    body: { ...body, result: { ...result, value: { ...page, records: nextRecords } } },
  };
}

function readRpcValue(body) {
  if (!body || typeof body !== 'object') return undefined;
  const result = body.result;
  if (!result || typeof result !== 'object' || result.ok !== true) return undefined;
  return result.value;
}

function slimSessionListItem(item, config) {
  if (!isPlainObject(item)) return item;
  const projections = item.projections;
  if (!isPlainObject(projections) || !isPlainObject(projections.values)) return item;
  const values = projections.values;
  let nextValues = values;
  let changed = false;
  for (const key of config.dropSessionListValues) {
    if (!Object.hasOwn(nextValues, key)) continue;
    if (nextValues === values) nextValues = { ...values };
    delete nextValues[key];
    changed = true;
  }
  if (!changed) return item;
  return { ...item, projections: { ...projections, values: nextValues } };
}

/**
 * Trim one session list response: every row carries a full projection dump,
 * and the remote list view renders only a few of its keys. The dropped keys
 * are accounting or duplicate state; the live control stream re-supplies them
 * once the session is opened.
 */
export function slimSessionListResponse(body, config = DEFAULT_SLIM_CONFIG) {
  if (!config.slimSessionList) return { body, changed: false };
  const page = readRpcValue(body);
  if (!isPlainObject(page) || !Array.isArray(page.items)) return { body, changed: false };
  let changed = false;
  const items = page.items.map((item) => {
    const next = slimSessionListItem(item, config);
    if (next !== item) changed = true;
    return next;
  });
  if (!changed) return { body, changed: false };
  return {
    changed: true,
    body: { ...body, result: { ...body.result, value: { ...page, items } } },
  };
}

function trimCommandDescriptor(entry, config) {
  if (!isPlainObject(entry)) return entry;
  let next = entry;
  if (typeof entry.description === 'string' && entry.description.length > config.maxCommandDescriptionChars) {
    next = { ...next, description: truncateText(entry.description, config.maxCommandDescriptionChars) };
  }
  const input = entry.input;
  if (isPlainObject(input) && typeof input.hint === 'string' && input.hint.length > config.maxCommandHintChars) {
    next = { ...next, input: { ...input, hint: truncateText(input.hint, config.maxCommandHintChars) } };
  }
  return next;
}

/**
 * Trim the command descriptor table: the identity fields stay, the prose is
 * cut. A reconnect storm re-pulls this table per session key, so every byte
 * here is paid again on every reconnect.
 */
export function slimCommandsListResponse(body, config = DEFAULT_SLIM_CONFIG) {
  if (!config.slimCommandList) return { body, changed: false };
  const list = readRpcValue(body);
  if (!Array.isArray(list)) return { body, changed: false };
  let changed = false;
  const next = list.map((entry) => {
    const trimmed = trimCommandDescriptor(entry, config);
    if (trimmed !== entry) changed = true;
    return trimmed;
  });
  if (!changed) return { body, changed: false };
  return {
    changed: true,
    body: { ...body, result: { ...body.result, value: next } },
  };
}

const SLIM_TRANSFORMS = Object.freeze({
  rpcRecords: slimRpcResponseBody,
  sessionList: slimSessionListResponse,
  commandList: slimCommandsListResponse,
});

export async function loadWsModule() {
  try {
    const mod = await import('ws');
    const WebSocket = mod.WebSocket ?? mod.default;
    const WebSocketServer = mod.WebSocketServer ?? WebSocket?.Server;
    if (WebSocket && WebSocketServer) return { WebSocket, WebSocketServer };
  } catch {
    // Fall through to createRequire resolution.
  }

  const here = dirname(fileURLToPath(import.meta.url));
  const basePaths = [
    // Installed inside <profile>/node_modules/@1agents/dreammate-node/vendor/dsh/
    join(here, '..', '..', '..', '..', '..', 'package.json'),
    // Standalone <profile>/local/ layout
    join(here, '..', 'package.json'),
    join(process.cwd(), 'package.json'),
    ...(process.env.DSH_INSTALL_DIR ? [join(process.env.DSH_INSTALL_DIR, 'package.json')] : []),
    join(homedir(), '.dsh', 'profiles', 'desktop', 'package.json'),
    '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json',
  ];

  for (const base of basePaths) {
    try {
      const req = createRequire(base);
      const mod = req('ws');
      const WebSocket = mod.WebSocket ?? mod;
      const WebSocketServer = mod.WebSocketServer ?? mod.Server;
      if (WebSocket && WebSocketServer) return { WebSocket, WebSocketServer };
    } catch {
      // Try next candidate.
    }
  }
  return undefined;
}

function rejectUpgrade(socket, status) {
  const reason = status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Conflict';
  const body = reason.toLowerCase();
  socket.end([
    `HTTP/1.1 ${String(status)} ${reason}`,
    'Connection: close',
    'Content-Type: text/plain; charset=utf-8',
    `Content-Length: ${String(Buffer.byteLength(body))}`,
    '',
    body,
  ].join('\r\n'));
}

class UplinkProtocolError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'RemoteError';
    this.wireFailure = { code, message, details };
  }
}

class UplinkInbox {
  constructor(maxBytes, endpoint, onViolation) {
    this.maxBytes = maxBytes;
    this.endpoint = endpoint;
    this.onViolation = onViolation;
    this.queue = [];
    this.head = 0;
    this.bytes = 0;
    this.ended = false;
    this.closed = false;
    this.taken = false;
    this.failure = undefined;
    this.wake = undefined;
  }

  push(value, frameBytes) {
    if (this.failure !== undefined || this.closed) return;
    if (this.ended) {
      this.violate(new UplinkProtocolError(
        'gateway/protocol',
        'api gateway: Remote stream uplink item after end',
        { endpoint: this.endpoint },
      ));
      return;
    }
    if (this.bytes + frameBytes > this.maxBytes) {
      this.violate(new UplinkProtocolError(
        'gateway/uplink-overflow',
        `api gateway: Remote stream uplink exceeded ${String(this.maxBytes)} buffered bytes`,
        { endpoint: this.endpoint },
      ));
      return;
    }
    this.queue.push({ value, bytes: frameBytes });
    this.bytes += frameBytes;
    this.signal();
  }

  end() {
    if (this.ended) return;
    this.ended = true;
    this.signal();
  }

  fail(error) {
    if (this.failure !== undefined) return;
    this.failure = error;
    this.queue.length = 0;
    this.head = 0;
    this.bytes = 0;
    this.signal();
  }

  [Symbol.asyncIterator]() {
    if (this.taken) throw new Error('yima-shared-loopback: uplink inbox already has a consumer');
    this.taken = true;
    return this;
  }

  async next() {
    while (true) {
      if (this.closed) return { value: undefined, done: true };
      if (this.head < this.queue.length) {
        const entry = this.queue[this.head++];
        if (this.head > 64 && this.head * 2 >= this.queue.length) {
          this.queue = this.queue.slice(this.head);
          this.head = 0;
        }
        this.bytes -= entry.bytes;
        return { value: entry.value, done: false };
      }
      if (this.failure !== undefined) throw this.failure;
      if (this.ended) return { value: undefined, done: true };
      await new Promise((resolve) => { this.wake = resolve; });
    }
  }

  return() {
    this.closed = true;
    this.queue.length = 0;
    this.head = 0;
    this.bytes = 0;
    this.signal();
    return Promise.resolve({ value: undefined, done: true });
  }

  violate(error) {
    this.fail(error);
    this.onViolation(error);
  }

  signal() {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }
}

function parseClientMessage(text) {
  let decoded;
  try {
    decoded = JSON.parse(text);
  } catch (cause) {
    throw new Error('api gateway: Remote stream message is not JSON', { cause });
  }
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new Error('api gateway: Remote stream message must be an object');
  }
  const { type, streamId } = decoded;
  if (typeof streamId !== 'string' || streamId.length === 0) {
    throw new Error('api gateway: Remote stream message missing streamId');
  }
  if (type === 'cancel' || type === 'end' || type === 'item') return decoded;
  if (type === 'open' && typeof decoded.endpoint === 'string' && decoded.endpoint.length > 0) {
    return decoded;
  }
  throw new Error('api gateway: invalid Remote stream client message');
}

function rawToText(data) {
  if (typeof data === 'string') return data;
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

function bindPeer(websocket, peer) {
  try {
    return peer.ctx.effect(
      () => () => { websocket.close(1001, 'peer left'); },
      'yima-shared-loopback: Remote stream socket bound to its Peer',
    );
  } catch {
    websocket.close(1001, 'peer left');
    return undefined;
  }
}

export function transformMuxFrame(endpoint, value, slimConfig = DEFAULT_SLIM_CONFIG, preservedTaskCalls) {
  if (endpoint === 'session/follow') {
    return slimFollowFrame(value, slimConfig);
  }
  if (endpoint === 'session/observeEvent' && value && typeof value === 'object' && value.type === 'event') {
    if (value.event?.type === 'tool/call' && slimConfig.preserveTaskTools && isTaskToolName(value.event.data?.name)) {
      preservedTaskCalls?.add(String(value.event.data.callId));
    }
    const nextEvent = slimSessionEvent(value.event, slimConfig, preservedTaskCalls);
    return nextEvent === value.event ? value : { ...value, event: nextEvent };
  }
  return value;
}

function safeCloseCode(code) {
  if (code === 1000) return 1000;
  if (Number.isInteger(code) && code >= 3000 && code <= 4999) return code;
  return undefined;
}

class SlimRemoteMuxServer {
  constructor({ WebSocket, WebSocketServer, wireStream, slimConfig, options = {}, logger }) {
    this.WebSocket = WebSocket;
    this.wireStream = wireStream;
    this.slimConfig = slimConfig;
    this.logger = logger;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.maxMissedHeartbeats = options.maxMissedHeartbeats ?? DEFAULT_MAX_MISSED_HEARTBEATS;
    this.streamInboxBytes = options.streamInboxBytes ?? DEFAULT_STREAM_INBOX_BYTES;
    this.compression = options.compression !== false;
    this.compressionLevel = options.compressionLevel ?? DEFAULT_COMPRESSION_LEVEL;
    this.logStats = options.logStats !== false;

    this.connections = new Set();
    this.missedHeartbeats = new WeakMap();
    this.preservedTaskCalls = new Set();
    this.heartbeatTimer = undefined;

    this.server = new WebSocketServer({
      noServer: true,
      perMessageDeflate: this.compression
        ? { zlibDeflateOptions: { level: this.compressionLevel } }
        : false,
    });
  }

  handleUpgrade(req, socket, head, peer) {
    this.server.handleUpgrade(req, socket, head, (websocket) => {
      const release = bindPeer(websocket, peer);
      if (release === undefined) return;

      const alive = () => { this.missedHeartbeats.set(websocket, 0); };
      alive();
      this.startHeartbeat();

      const connection = new SlimMuxConnection({
        WebSocket: this.WebSocket,
        socket: websocket,
        peer,
        wireStream: this.wireStream,
        slimConfig: this.slimConfig,
        streamInboxBytes: this.streamInboxBytes,
        compression: this.compression,
        logStats: this.logStats,
        logger: this.logger,
        alive,
      });

      const done = connection.run()
        .catch((error) => {
          this.logger?.warn?.('[yima-shared-loopback] mux connection error:', error);
        })
        .then(async () => { await release(); })
        .catch((error) => {
          this.logger?.warn?.('[yima-shared-loopback] mux peer cleanup error:', error);
        });

      this.connections.add(done);
      void done.then(() => { this.connections.delete(done); });
    });
  }

  /**
   * Bridge a Host Switcher proxied `/__dreammate/proxy/<id>/api/remote.mux` socket
   * through the exact same slimming, WS deflate compression, and heartbeat policy
   * as the local mux, forwarding upstream to the local DSH carrier (where the
   * switcher performs auth and shell-owned stream isolation).
   */
  handleProxyUpgrade(req, socket, head, upstreamTarget) {
    this.server.handleUpgrade(req, socket, head, (websocket) => {
      const alive = () => { this.missedHeartbeats.set(websocket, 0); };
      alive();
      this.startHeartbeat();

      let resolveDone;
      const done = new Promise((resolve) => { resolveDone = resolve; });
      this.connections.add(done);
      void done.then(() => { this.connections.delete(done); });

      const streams = new Map();
      const pending = [];
      const headers = {};
      for (const key of ['host', 'origin', 'referer', 'cookie']) {
        if (req.headers[key] !== undefined) headers[key] = req.headers[key];
      }
      const upstreamUrl = `ws://${formatAuthority(upstreamTarget.host, upstreamTarget.port)}${req.url ?? '/'}`;
      const upstream = new this.WebSocket(upstreamUrl, {
        perMessageDeflate: false,
        headers,
      });

      const sendDownstream = (text) => {
        if (websocket.readyState !== this.WebSocket.OPEN) return 0;
        const byteLength = Buffer.byteLength(text, 'utf8');
        websocket.send(text, {
          compress: this.compression && text.length >= COMPRESS_THRESHOLD_BYTES,
        }, () => {});
        return byteLength;
      };

      const forwardClient = (data, isBinary) => {
        alive();
        if (upstream.readyState !== this.WebSocket.OPEN) {
          if (upstream.readyState === this.WebSocket.CONNECTING) {
            pending.push([data, isBinary]);
          }
          return;
        }
        if (isBinary) {
          upstream.send(data, { binary: true });
          return;
        }
        const text = rawToText(data);
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          upstream.send(text);
          return;
        }
        if (message?.type === 'open' && typeof message.streamId === 'string' && typeof message.endpoint === 'string') {
          streams.set(message.streamId, { endpoint: message.endpoint, preservedTaskCalls: new Set() });
          if (message.endpoint === 'session/follow') {
            message = { ...message, payload: rewriteFollowOpenPayload(message.payload, this.slimConfig) };
          }
          upstream.send(JSON.stringify(message));
          return;
        }
        upstream.send(text);
      };

      upstream.on('open', () => {
        while (pending.length) {
          const [data, isBinary] = pending.shift();
          forwardClient(data, isBinary);
        }
      });

      upstream.on('message', (data, isBinary) => {
        if (websocket.readyState !== this.WebSocket.OPEN) return;
        if (isBinary) {
          websocket.send(data, { binary: true });
          return;
        }
        const text = rawToText(data);
        let message;
        try {
          message = JSON.parse(text);
        } catch {
          sendDownstream(text);
          return;
        }
        const stream = typeof message?.streamId === 'string' ? streams.get(message.streamId) : undefined;
        let outText = text;
        if (message?.type === 'item' && stream) {
          const nextValue = transformMuxFrame(stream.endpoint, message.value, this.slimConfig, stream.preservedTaskCalls);
          if (nextValue !== message.value) {
            message = { ...message, value: nextValue };
            outText = JSON.stringify(message);
          }
          const sentBytes = sendDownstream(outText);
          if (this.logStats && stream.endpoint === 'session/follow' && message.value && typeof message.value === 'object' && message.value.type === 'snapshot') {
            const count = Array.isArray(message.value.records) ? message.value.records.length : 0;
            const msg = `[yima-shared-loopback] ${req.url} session/follow snapshot (${count} records): ${(sentBytes / 1024).toFixed(1)} KB on wire`;
            if (this.logger?.info) this.logger.info(msg);
            else console.log(msg);
          }
          return;
        }
        if ((message?.type === 'end' || message?.type === 'error') && typeof message.streamId === 'string') {
          streams.delete(message.streamId);
        }
        sendDownstream(outText);
      });

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        resolveDone();
      };

      websocket.on('pong', alive);
      websocket.on('message', forwardClient);
      websocket.on('close', () => {
        if (upstream.readyState === this.WebSocket.OPEN || upstream.readyState === this.WebSocket.CONNECTING) {
          upstream.terminate();
        }
        finish();
      });
      websocket.on('error', () => {
        if (upstream.readyState === this.WebSocket.OPEN || upstream.readyState === this.WebSocket.CONNECTING) {
          upstream.terminate();
        }
        finish();
      });
      upstream.on('close', (code, reason) => {
        if (websocket.readyState === this.WebSocket.OPEN || websocket.readyState === this.WebSocket.CONNECTING) {
          const forwardCode = safeCloseCode(code);
          if (forwardCode !== undefined) websocket.close(forwardCode, reason?.toString('utf8') ?? '');
          else websocket.close(1000);
        }
        finish();
      });
      upstream.on('error', (error) => {
        this.logger?.warn?.('[yima-shared-loopback] proxied mux upstream error:', error);
        if (websocket.readyState === this.WebSocket.OPEN || websocket.readyState === this.WebSocket.CONNECTING) {
          websocket.close(1011, 'upstream mux unavailable');
        }
        finish();
      });
    });
  }

  async close() {
    if (this.heartbeatTimer !== undefined) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const socket of this.server.clients) {
      socket.terminate();
    }
    await new Promise((resolve, reject) => {
      this.server.close((error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    await Promise.all(this.connections);
  }

  startHeartbeat() {
    if (this.heartbeatTimer !== undefined) return;
    this.heartbeatTimer = setInterval(() => {
      for (const socket of this.server.clients) {
        if (socket.readyState !== this.WebSocket.OPEN) continue;
        const missed = this.missedHeartbeats.get(socket) ?? 0;
        if (missed >= this.maxMissedHeartbeats) {
          setImmediate(() => {
            if ((this.missedHeartbeats.get(socket) ?? 0) >= this.maxMissedHeartbeats) {
              socket.terminate();
            }
          });
          continue;
        }
        this.missedHeartbeats.set(socket, missed + 1);
        socket.ping();
      }
    }, this.heartbeatIntervalMs);
    this.heartbeatTimer.unref?.();
  }
}

class SlimMuxConnection {
  constructor(deps) {
    this.WebSocket = deps.WebSocket;
    this.socket = deps.socket;
    this.peer = deps.peer;
    this.wireStream = deps.wireStream;
    this.slimConfig = deps.slimConfig;
    this.streamInboxBytes = deps.streamInboxBytes;
    this.compression = deps.compression;
    this.logStats = deps.logStats;
    this.logger = deps.logger;
    this.alive = deps.alive;
    this.streams = new Map();
    this.preservedTaskCalls = new Set();
    this.writes = Promise.resolve();
  }

  async run() {
    const closed = new Promise((resolve) => {
      this.socket.once('close', () => resolve());
    });
    this.socket.on('pong', this.alive);
    this.socket.on('error', () => {});
    this.socket.on('message', (data, isBinary) => {
      this.alive();
      if (isBinary) {
        this.socket.close(1003, 'Remote stream requires text frames');
        return;
      }
      try {
        this.receive(rawToText(data));
      } catch (error) {
        const reason = error instanceof Error ? error.message.slice(0, 120) : 'protocol error';
        this.socket.close(1008, reason);
      }
    });

    await closed;
    const cancelReason = new Error('Remote stream socket closed');
    for (const active of this.streams.values()) {
      active.stop(cancelReason);
    }
    await Promise.allSettled([...this.streams.values()].map((s) => s.done));
  }

  receive(text) {
    const msg = parseClientMessage(text);
    switch (msg.type) {
      case 'open':
        this.openStream(msg);
        return;
      case 'item':
        this.streams.get(msg.streamId)?.inbox.push(msg.value, Buffer.byteLength(text, 'utf8'));
        return;
      case 'end':
        this.streams.get(msg.streamId)?.inbox.end();
        return;
      case 'cancel':
        this.streams.get(msg.streamId)?.stop(new Error('Remote stream cancelled'));
        return;
    }
  }

  openStream(msg) {
    if (this.streams.has(msg.streamId)) {
      throw new Error(`duplicate Remote stream id ${JSON.stringify(msg.streamId)}`);
    }
    const abort = new AbortController();
    const inbox = new UplinkInbox(this.streamInboxBytes, msg.endpoint, (err) => { abort.abort(err); });
    const active = {
      abort,
      inbox,
      stop: (reason) => {
        abort.abort(reason);
        inbox.fail(reason);
      },
      done: Promise.resolve(),
    };
    this.streams.set(msg.streamId, active);
    const done = this.pump(msg.streamId, msg.endpoint, msg.payload, active);
    active.done = done;
    const remove = () => { this.streams.delete(msg.streamId); };
    void done.then(remove, remove);
  }

  async pump(streamId, endpoint, rawPayload, active) {
    const payload = endpoint === 'session/follow'
      ? rewriteFollowOpenPayload(rawPayload, this.slimConfig)
      : rawPayload;

    let outcome;
    try {
      const source = await this.wireStream.open(
        endpoint,
        payload,
        active.inbox,
        this.peer,
        active.abort.signal,
      );
      for await (const rawValue of source) {
        const value = this.transformFrame(endpoint, rawValue);
        const sentBytes = await this.send({ type: 'item', streamId, value });
        if (this.logStats && endpoint === 'session/follow' && value && typeof value === 'object' && value.type === 'snapshot') {
          const count = Array.isArray(value.records) ? value.records.length : 0;
          const msg = `[yima-shared-loopback] session/follow snapshot (${count} records): ${(sentBytes / 1024).toFixed(1)} KB on wire`;
          if (this.logger?.info) this.logger.info(msg);
          else console.log(msg);
        }
      }
      outcome = { failed: false };
    } catch (error) {
      outcome = { failed: true, error };
    }

    active.inbox.fail(new Error('Remote stream ended'));
    if (active.abort.signal.aborted) {
      const reason = active.abort.signal.reason;
      if (reason instanceof UplinkProtocolError) {
        await this.sendFailure(streamId, reason.wireFailure);
      }
      return;
    }
    if (outcome.failed) {
      await this.sendFailure(streamId, this.wireStream.failure(outcome.error));
      return;
    }
    try {
      await this.send({ type: 'end', streamId });
    } catch (error) {
      await this.sendFailure(streamId, this.wireStream.failure(error));
    }
  }

  transformFrame(endpoint, value) {
    return transformMuxFrame(endpoint, value, this.slimConfig, this.preservedTaskCalls);
  }

  async sendFailure(streamId, failure) {
    if (this.socket.readyState !== this.WebSocket.OPEN) return;
    try {
      await this.send({ type: 'error', streamId, error: failure });
    } catch {
      this.socket.close(1011, 'Remote stream failure could not be delivered');
    }
  }

  send(message) {
    let text;
    try {
      text = JSON.stringify(message);
    } catch (cause) {
      return Promise.reject(new Error('yima-shared-loopback: stream item is not JSON serializable', { cause }));
    }
    const byteLength = Buffer.byteLength(text, 'utf8');
    const delivery = this.writes.then(() => new Promise((resolve, reject) => {
      if (this.socket.readyState !== this.WebSocket.OPEN) {
        reject(new Error('yima-shared-loopback: Remote stream socket is closed'));
        return;
      }
      let queued = false;
      this.socket.send(text, {
        compress: this.compression && text.length >= COMPRESS_THRESHOLD_BYTES,
      }, (error) => {
        if (error) {
          reject(error);
          return;
        }
        if (queued) this.alive();
        resolve(byteLength);
      });
      queued = this.socket.bufferedAmount > 0;
    }));
    this.writes = delivery.catch(() => undefined);
    return delivery;
  }
}

function formatAuthority(host, port) {
  return host.includes(':') ? `[${host}]:${port}` : `${host}:${port}`;
}

function readPathname(url) {
  try {
    return new URL(url ?? '/', 'http://127.0.0.1').pathname;
  } catch {
    return '';
  }
}

function readUpstreamTarget(carrier) {
  const addr = carrier?.server?.address?.();
  if (addr && typeof addr === 'object' && Number.isInteger(addr.port) && addr.port > 0) {
    let host = typeof addr.address === 'string' && addr.address.length > 0
      ? addr.address
      : (carrier?.host ?? '127.0.0.1');
    if (host === '0.0.0.0') host = '127.0.0.1';
    else if (host === '::') host = '::1';
    return { host, port: addr.port };
  }
  if (Number.isInteger(carrier?.port) && carrier.port > 0) {
    return { host: carrier?.host ?? '127.0.0.1', port: carrier.port };
  }
  return undefined;
}

function readAcceptEncoding(req) {
  return String(req.headers['accept-encoding'] ?? '').toLowerCase();
}

function acceptsEncoding(req, encoding) {
  return new RegExp(`\\b${encoding}\\b`).test(readAcceptEncoding(req));
}

function negotiateEncoding(req, slimConfig) {
  const mode = slimConfig.httpCompression;
  if (mode === 'none') return 'identity';
  if (mode !== 'gzip' && acceptsEncoding(req, 'br')) return 'br';
  if (mode !== 'brotli' && acceptsEncoding(req, 'gzip')) return 'gzip';
  return 'identity';
}

function appendVary(headers, token) {
  const existing = headers['vary'];
  if (!existing) {
    headers['vary'] = token;
    return;
  }
  const parts = String(existing).split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.some((p) => p.toLowerCase() === token.toLowerCase())) {
    parts.push(token);
    headers['vary'] = parts.join(', ');
  }
}

/**
 * Encode one payload off the event loop (libuv thread pool). The DSH web server
 * only knows gzip, so a brotli-capable client is served a brotli body from here;
 * gzip stays the fallback and identity is the last resort.
 */
async function encodePayload(payload, req, slimConfig, compressionLevel) {
  const target = negotiateEncoding(req, slimConfig);
  if (target !== 'identity' && payload.length >= COMPRESS_THRESHOLD_BYTES) {
    if (target === 'br') {
      return {
        buffer: await brotliCompressAsync(payload, {
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: slimConfig.brotliQuality,
          },
        }),
        encoding: 'br',
      };
    }
    if (target === 'gzip') {
      return {
        buffer: await gzipAsync(payload, { level: compressionLevel }),
        encoding: 'gzip',
      };
    }
  }
  return { buffer: payload, encoding: undefined };
}

/**
 * Bounded in-memory cache for encoded responses. It absorbs the reconnect
 * storm (the client re-pulls the command table for every session key on every
 * reconnect) and keeps the immutable client bundles off the wire twice.
 */
class SlimResponseCache {
  constructor({ maxBytes = MAX_ASSET_CACHE_BYTES, maxEntries = 256 } = {}) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
    this.bytes = 0;
    this.entries = new Map();
  }

  get(key) {
    const entry = this.entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= Date.now()) {
      this.delete(key);
      return undefined;
    }
    // Refresh recency so the hot key survives the eviction sweep.
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key, value, ttlMs) {
    if (ttlMs <= 0) return;
    const previous = this.entries.get(key);
    if (previous !== undefined) this.bytes -= previous.buffer.length;
    this.entries.set(key, { ...value, expiresAt: Date.now() + ttlMs });
    this.bytes += value.buffer.length;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.delete(oldest.value);
    }
  }

  delete(key) {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.bytes -= entry.buffer.length;
    this.entries.delete(key);
  }
}

function requestCacheKey(req, body, encoding, targetScope = '') {
  const hash = createHash('sha1');
  hash.update(String(req.method ?? 'GET'));
  hash.update('\n');
  hash.update(String(req.url ?? '/'));
  hash.update('\n');
  hash.update(encoding);
  if (targetScope) {
    hash.update('\n');
    hash.update(targetScope);
  }
  if (body !== undefined) {
    hash.update('\n');
    hash.update(body);
  }
  return hash.digest('hex');
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_CACHED_REQUEST_BYTES) {
        reject(new Error('yima-shared-loopback: request body exceeds the cacheable size'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => { resolve(Buffer.concat(chunks)); });
    req.on('error', reject);
  });
}

function writeProxyError(res, status, message) {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(message);
  } else {
    res.destroy();
  }
}

/**
 * Proxy one JSON route: fetch it from the upstream, apply the route's
 * transform, then encode the result off the event loop for the client.
 */
async function proxySlimHttp(req, res, {
  upstreamTarget, connection, slimConfig, compressionLevel, logger, logStats, route, cache, hostSwitcherCookieName,
}) {
  const transform = SLIM_TRANSFORMS[route.transform];
  const cacheTtlMs = route.cacheTtlMs ? slimConfig[route.cacheTtlMs] : 0;
  const targetEncoding = negotiateEncoding(req, slimConfig);
  const targetScope = readHostSwitcherTarget(req, hostSwitcherCookieName);
  let requestBody;
  if (cacheTtlMs > 0) {
    // Never serve cached RPC data to an unauthenticated or untrusted-Host caller.
    if (typeof connection?.admit === 'function') {
      const admission = connection.admit(req);
      if ('rejection' in admission) {
        writeProxyError(res, admission.rejection, admission.rejection === 401 ? 'unauthorized' : 'forbidden');
        return;
      }
    }
    try {
      requestBody = await readRequestBody(req);
    } catch (error) {
      logger?.warn?.('[yima-shared-loopback] request body read failed:', error);
      writeProxyError(res, 502, 'bad gateway');
      return;
    }
  }

  const cacheKey = cacheTtlMs > 0
    ? requestCacheKey(req, requestBody.toString('utf8'), targetEncoding, targetScope)
    : undefined;
  const cached = cacheKey === undefined ? undefined : cache.get(cacheKey);
  if (cached !== undefined) {
    const headers = { ...cached.headers, 'content-length': String(cached.buffer.length) };
    res.writeHead(cached.status, headers);
    res.end(cached.buffer);
    return;
  }

  const headers = { ...req.headers };
  headers['accept-encoding'] = 'identity';
  delete headers['connection'];
  if (requestBody !== undefined) {
    headers['content-length'] = String(requestBody.length);
  }

  const upstreamReq = httpRequest({
    hostname: upstreamTarget.host,
    port: upstreamTarget.port,
    path: req.url,
    method: req.method,
    headers,
    // Dedicated loopback socket avoids 5s keep-alive half-close ECONNRESET races
    // against DSH's own http.Server and leaves zero lingering self-loopback FDs.
    agent: false,
    timeout: DEFAULT_UPSTREAM_TIMEOUT_MS,
  }, (upstreamRes) => {
    const chunks = [];
    upstreamRes.on('data', (chunk) => chunks.push(chunk));
    upstreamRes.on('error', (error) => {
      logger?.warn?.('[yima-shared-loopback] upstream response error:', error);
      writeProxyError(res, 502, 'bad gateway');
    });
    upstreamRes.on('end', () => {
      void (async () => {
        if (res.destroyed || res.writableEnded) return;
        const rawBuf = Buffer.concat(chunks);
        const statusCode = upstreamRes.statusCode ?? 200;
        const outHeaders = { ...upstreamRes.headers };
        delete outHeaders['transfer-encoding'];

        const contentType = String(outHeaders['content-type'] ?? '');
        if (statusCode !== 200 || !contentType.includes('application/json')) {
          outHeaders['content-length'] = String(rawBuf.length);
          res.writeHead(statusCode, outHeaders);
          res.end(rawBuf);
          return;
        }

        try {
          const encoding = String(outHeaders['content-encoding'] ?? '').toLowerCase();
          const plainBuf = encoding === 'gzip'
            ? await gunzipAsync(rawBuf)
            : encoding === 'br'
              ? await brotliDecompressAsync(rawBuf)
              : rawBuf;
          const parsed = JSON.parse(plainBuf.toString('utf8'));
          const { body, changed } = transform(parsed, slimConfig);
          const outJsonBuf = changed ? Buffer.from(JSON.stringify(body), 'utf8') : plainBuf;

          if (changed && logStats) {
            const pct = plainBuf.length > 0
              ? (((plainBuf.length - outJsonBuf.length) / plainBuf.length) * 100).toFixed(1)
              : '0.0';
            const msg = `[yima-shared-loopback] ${req.url}: ${(plainBuf.length / 1024).toFixed(1)} KB -> ${(outJsonBuf.length / 1024).toFixed(1)} KB (${pct}% saved)`;
            if (logger?.info) logger.info(msg);
            else console.log(msg);
          }

          const { buffer: wireBuf, encoding: wireEncoding } = await encodePayload(outJsonBuf, req, slimConfig, compressionLevel);
          if (res.destroyed || res.writableEnded) return;
          if (wireEncoding === undefined) delete outHeaders['content-encoding'];
          else outHeaders['content-encoding'] = wireEncoding;
          appendVary(outHeaders, 'Accept-Encoding');
          outHeaders['content-length'] = String(wireBuf.length);
          res.writeHead(statusCode, outHeaders);
          res.end(wireBuf);

          if (cacheKey !== undefined && statusCode === 200) {
            cache.set(cacheKey, { buffer: wireBuf, headers: outHeaders, status: statusCode }, cacheTtlMs);
          }
        } catch (error) {
          logger?.warn?.('[yima-shared-loopback] failed to slim proxied response, passing through:', error);
          if (res.destroyed || res.writableEnded) return;
          outHeaders['content-length'] = String(rawBuf.length);
          res.writeHead(statusCode, outHeaders);
          res.end(rawBuf);
        }
      })();
    });
  });

  const onClientClose = () => {
    if (!res.writableEnded) upstreamReq.destroy();
  };
  res.once('close', onClientClose);
  upstreamReq.once('close', () => { res.off('close', onClientClose); });

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy(new Error('upstream request timed out'));
  });
  upstreamReq.on('error', (error) => {
    if (res.destroyed || res.writableEnded) return;
    logger?.warn?.('[yima-shared-loopback] upstream proxy error:', error);
    const status = error?.message === 'upstream request timed out' ? 504 : 502;
    writeProxyError(res, status, status === 504 ? 'gateway timeout' : 'bad gateway');
  });

  if (requestBody !== undefined) upstreamReq.end(requestBody);
  else req.pipe(upstreamReq);
}

/**
 * Proxy one static client payload (JS/CSS bundle). These are revisioned or
 * ETag-stamped, so the proxy re-encodes them with brotli off the event loop and
 * keeps the encoded body in memory while honoring ETag 304 and `no-store`.
 */
async function proxyCompressedAsset(req, res, {
  upstreamTarget, slimConfig, logger, logStats, cache, hostSwitcherCookieName,
}) {
  const targetEncoding = negotiateEncoding(req, slimConfig);
  const targetScope = readHostSwitcherTarget(req, hostSwitcherCookieName);
  const cacheKey = `asset:${targetScope}:${targetEncoding}:${req.url}`;
  const cached = cache.get(cacheKey);
  if (cached !== undefined) {
    const ifNoneMatch = req.headers['if-none-match'];
    if (ifNoneMatch && cached.headers.etag && ifNoneMatch === cached.headers.etag) {
      const headers = { etag: cached.headers.etag, vary: cached.headers.vary ?? 'Accept-Encoding' };
      if (cached.headers['cache-control']) headers['cache-control'] = cached.headers['cache-control'];
      res.writeHead(304, headers);
      res.end();
      return;
    }
    const headers = { ...cached.headers, 'content-length': String(cached.buffer.length) };
    res.writeHead(cached.status, headers);
    res.end(cached.buffer);
    return;
  }

  const headers = { ...req.headers };
  headers['accept-encoding'] = 'identity';
  delete headers['connection'];

  const upstreamReq = httpRequest({
    hostname: upstreamTarget.host,
    port: upstreamTarget.port,
    path: req.url,
    method: 'GET',
    headers,
    agent: false,
    timeout: DEFAULT_UPSTREAM_TIMEOUT_MS,
  }, (upstreamRes) => {
    const chunks = [];
    upstreamRes.on('data', (chunk) => chunks.push(chunk));
    upstreamRes.on('error', (error) => {
      logger?.warn?.('[yima-shared-loopback] upstream asset response error:', error);
      writeProxyError(res, 502, 'bad gateway');
    });
    upstreamRes.on('end', () => {
      void (async () => {
        if (res.destroyed || res.writableEnded) return;
        const rawBuf = Buffer.concat(chunks);
        const statusCode = upstreamRes.statusCode ?? 200;
        const outHeaders = { ...upstreamRes.headers };
        delete outHeaders['transfer-encoding'];

        if (statusCode !== 200) {
          outHeaders['content-length'] = String(rawBuf.length);
          res.writeHead(statusCode, outHeaders);
          res.end(rawBuf);
          return;
        }

        try {
          const encoding = String(outHeaders['content-encoding'] ?? '').toLowerCase();
          const plainBuf = encoding === 'gzip'
            ? await gunzipAsync(rawBuf)
            : encoding === 'br'
              ? await brotliDecompressAsync(rawBuf)
              : rawBuf;
          const { buffer: wireBuf, encoding: wireEncoding } = await encodePayload(plainBuf, req, slimConfig, 6);
          if (res.destroyed || res.writableEnded) return;
          if (wireEncoding === undefined) delete outHeaders['content-encoding'];
          else outHeaders['content-encoding'] = wireEncoding;
          appendVary(outHeaders, 'Accept-Encoding');
          outHeaders['content-length'] = String(wireBuf.length);
          res.writeHead(statusCode, outHeaders);
          res.end(wireBuf);

          if (logStats && wireEncoding !== undefined) {
            const pct = plainBuf.length > 0
              ? (((plainBuf.length - wireBuf.length) / plainBuf.length) * 100).toFixed(1)
              : '0.0';
            const msg = `[yima-shared-loopback] ${req.url}: ${(plainBuf.length / 1024).toFixed(1)} KB -> ${(wireBuf.length / 1024).toFixed(1)} KB (${pct}% saved)`;
            if (logger?.info) logger.info(msg);
            else console.log(msg);
          }

          const cacheControl = String(outHeaders['cache-control'] ?? '').toLowerCase();
          if (!cacheControl.includes('no-store') && !cacheControl.includes('private')) {
            cache.set(cacheKey, { buffer: wireBuf, headers: outHeaders, status: statusCode }, slimConfig.assetCacheTtlMs);
          }
        } catch (error) {
          logger?.warn?.('[yima-shared-loopback] failed to compress asset, passing through:', error);
          if (res.destroyed || res.writableEnded) return;
          outHeaders['content-length'] = String(rawBuf.length);
          res.writeHead(statusCode, outHeaders);
          res.end(rawBuf);
        }
      })();
    });
  });

  const onClientClose = () => {
    if (!res.writableEnded) upstreamReq.destroy();
  };
  res.once('close', onClientClose);
  upstreamReq.once('close', () => { res.off('close', onClientClose); });

  upstreamReq.on('timeout', () => {
    upstreamReq.destroy(new Error('upstream asset request timed out'));
  });
  upstreamReq.on('error', (error) => {
    if (res.destroyed || res.writableEnded) return;
    logger?.warn?.('[yima-shared-loopback] upstream asset proxy error:', error);
    const status = error?.message === 'upstream asset request timed out' ? 504 : 502;
    writeProxyError(res, status, status === 504 ? 'gateway timeout' : 'bad gateway');
  });

  upstreamReq.end();
}

export function apply(ctx, config = {}) {
  const host = config.host ?? '127.0.0.1';
  const port = config.port;
  if (host !== '127.0.0.1' && host !== '::1') {
    throw new Error('yima-shared-loopback: host must be a loopback address');
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('yima-shared-loopback: a valid port is required');
  }
  const connection = ctx.connection;
  const carrier = ctx.webServer;
  const upstream = carrier?.server;
  if (carrier?.protocol !== 'http:' || typeof upstream?.emit !== 'function' ||
      typeof connection?.admit !== 'function') {
    throw new Error('yima-shared-loopback: installed DSH carrier API has changed');
  }

  const slimConfig = resolveSlimConfig(config.slim);
  const heartbeatIntervalMs = Number.isSafeInteger(config.websocketHeartbeatIntervalMs) && config.websocketHeartbeatIntervalMs >= 1000
    ? config.websocketHeartbeatIntervalMs
    : DEFAULT_HEARTBEAT_INTERVAL_MS;
  const compressionLevel = Number.isSafeInteger(config.compressionLevel) && config.compressionLevel >= 1 && config.compressionLevel <= 9
    ? config.compressionLevel
    : DEFAULT_COMPRESSION_LEVEL;
  const logStats = config.logStats !== false;
  const hostSwitcherCookieName = typeof config.hostSwitcherCookieName === 'string' && config.hostSwitcherCookieName.trim()
    ? config.hostSwitcherCookieName.trim()
    : DEFAULT_HOST_SWITCHER_COOKIE;
  const gateway = ctx.typertGateway;

  return ctx.effect(async () => {
    let mux = undefined;
    if (slimConfig.enabled) {
      if (typeof connection.admit === 'function') {
        const hasWireStream = typeof gateway?.wireStream?.open === 'function'
          && typeof gateway?.wireStream?.failure === 'function';
        const wsMod = await loadWsModule();
        if (wsMod) {
          mux = new SlimRemoteMuxServer({
            WebSocket: wsMod.WebSocket,
            WebSocketServer: wsMod.WebSocketServer,
            wireStream: hasWireStream ? gateway.wireStream : undefined,
            slimConfig,
            options: {
              heartbeatIntervalMs,
              compression: config.websocketCompression !== 'none',
              compressionLevel,
              logStats,
            },
            logger: ctx.logger,
          });
          if (!hasWireStream) {
            ctx.logger?.warn?.('[yima-shared-loopback] typertGateway.wireStream unavailable; local /api/remote.mux slimming disabled');
          }
        } else {
          ctx.logger?.warn?.('[yima-shared-loopback] ws package unavailable; /api/remote.mux slimming disabled');
        }
      } else {
        ctx.logger?.warn?.('[yima-shared-loopback] connection.admit unavailable; /api/remote.mux slimming disabled');
      }
    }

    const authority = formatAuthority(host, port);
    const sockets = new Set();
    const responseCache = new SlimResponseCache();

    // Raise Node's default 5s keepAliveTimeout on the shared upstream DSH HTTP server
    // too so Electron desktop fetch() and loopback callers do not hit 5s EOF races.
    const bumpedUpstreamKeepAlive = typeof upstream.keepAliveTimeout === 'number'
      && upstream.keepAliveTimeout > 0
      && upstream.keepAliveTimeout < DEFAULT_SERVER_KEEP_ALIVE_TIMEOUT_MS;
    const prevUpstreamKeepAlive = upstream.keepAliveTimeout;
    const prevUpstreamHeadersTimeout = upstream.headersTimeout;
    if (bumpedUpstreamKeepAlive) {
      upstream.keepAliveTimeout = DEFAULT_SERVER_KEEP_ALIVE_TIMEOUT_MS;
      if (typeof upstream.headersTimeout === 'number' && upstream.headersTimeout < DEFAULT_SERVER_HEADERS_TIMEOUT_MS) {
        upstream.headersTimeout = DEFAULT_SERVER_HEADERS_TIMEOUT_MS;
      }
    }

    const server = createServer((req, res) => {
      const pathname = readPathname(req.url);
      if (slimConfig.enabled) {
        const route = matchSlimHttpRoute(pathname);
        if (route !== undefined && route.methods.includes(req.method)) {
          const upstreamTarget = readUpstreamTarget(carrier);
          if (upstreamTarget !== undefined) {
            void proxySlimHttp(req, res, {
              upstreamTarget,
              connection,
              slimConfig,
              compressionLevel,
              logger: ctx.logger,
              logStats,
              route,
              cache: responseCache,
              hostSwitcherCookieName,
            });
            return;
          }
        }
        if (slimConfig.compressAssets
            && req.method === 'GET'
            && negotiateEncoding(req, slimConfig) === 'br'
            && COMPRESSIBLE_ASSET_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
          const upstreamTarget = readUpstreamTarget(carrier);
          if (upstreamTarget !== undefined) {
            void proxyCompressedAsset(req, res, {
              upstreamTarget,
              slimConfig,
              logger: ctx.logger,
              logStats,
              cache: responseCache,
              hostSwitcherCookieName,
            });
            return;
          }
        }
      }
      upstream.emit('request', req, res);
    });
    server.keepAliveTimeout = DEFAULT_SERVER_KEEP_ALIVE_TIMEOUT_MS;
    server.headersTimeout = DEFAULT_SERVER_HEADERS_TIMEOUT_MS;
    server.requestTimeout = 0;

    server.on('connection', (socket) => {
      sockets.add(socket);
      socket.once('close', () => sockets.delete(socket));
    });

    server.on('upgrade', (req, socket, head) => {
      const pathname = readPathname(req.url);
      const isLocalMux = pathname === REMOTE_STREAM_MUX_PATH && Boolean(mux?.wireStream);
      const isProxiedMux = !isLocalMux && Boolean(mux) && isProxiedRemoteMuxPath(pathname);
      if (!isLocalMux && !isProxiedMux) {
        upstream.emit('upgrade', req, socket, head);
        return;
      }

      const upstreamTarget = isProxiedMux ? readUpstreamTarget(carrier) : undefined;
      if (isProxiedMux && upstreamTarget === undefined) {
        upstream.emit('upgrade', req, socket, head);
        return;
      }

      const admission = connection.admit(req);
      if ('rejection' in admission) {
        rejectUpgrade(socket, admission.rejection);
        return;
      }

      if (socket.destroyed || admission.peer.signal?.aborted) {
        socket.destroy();
        return;
      }

      try {
        if (isLocalMux) mux.handleUpgrade(req, socket, head, admission.peer);
        else mux.handleProxyUpgrade(req, socket, head, upstreamTarget);
      } catch (error) {
        socket.destroy();
        ctx.logger?.warn?.('[yima-shared-loopback] mux upgrade failed:', error);
      }
    });

    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        server.once('error', onError);
        server.listen(port, host, () => {
          server.off('error', onError);
          resolve();
        });
      });
    } catch (error) {
      if (bumpedUpstreamKeepAlive) {
        upstream.keepAliveTimeout = prevUpstreamKeepAlive;
        upstream.headersTimeout = prevUpstreamHeadersTimeout;
      }
      if (mux) await mux.close().catch(() => undefined);
      throw error;
    }
    server.on('error', (error) => ctx.logger?.warn?.(error));
    const trustedHosts = Array.isArray(connection.trustedHosts) ? connection.trustedHosts : undefined;
    const added = trustedHosts !== undefined && !trustedHosts.includes(authority);
    if (added) trustedHosts.push(authority);
    const modeLabel = mux
      ? `slim mux active (maxMessages=${slimConfig.maxMessages}, minTurns=${slimConfig.minTurns}, wsLevel=${compressionLevel}, heartbeat=${heartbeatIntervalMs}ms)`
      : 'transparent passthrough';
    console.log(`dsh web shared: http://${authority}/ (${modeLabel})`);

    return async () => {
      if (bumpedUpstreamKeepAlive) {
        upstream.keepAliveTimeout = prevUpstreamKeepAlive;
        upstream.headersTimeout = prevUpstreamHeadersTimeout;
      }
      if (added) {
        const index = trustedHosts.indexOf(authority);
        if (index !== -1) trustedHosts.splice(index, 1);
      }
      if (mux) await mux.close();
      await new Promise((resolve) => {
        server.close(resolve);
        for (const socket of sockets) socket.destroy();
      });
    };
  }, 'yima-shared-loopback: fixed loopback entry');
}
