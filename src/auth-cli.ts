/**
 * `dreammate-node auth` — Phase B-1 鉴权与 Token 控制面 CLI（契约 v1.0 §4 / §5.1 / §5.4 / §8.1）。
 *
 * 所有控制面调用只连本机 loopback 的 `:36910`，自动读取本机 dmi_ 根凭据：
 *   DREAMMATE_ISSUER_TOKEN（优先）→ <authDir>/issuer.token（默认 ~/.1agents/auth/issuer.token）。
 * 支持 `--issuer-token-file` / `--auth-dir` / `--agent` 覆盖。stdout 输出结构化 JSON，
 * 退出码 0 成功、1 失败、2 参数错误。任何查询接口都不打印 Token 明文；只有
 * create-client / rotate 的当次成功响应按契约展示一次。
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { cliError } from './cli-process.js';
import { defaultAuthDir, writeFileAtomic } from './auth-store.js';
import { isRecord, isValidTokenFormat, sha256Hex, type TokenRecord, type TokenScope } from './auth-types.js';

export const AUTH_USAGE = `dreammate-node auth — Phase B-1 鉴权 Token 控制面 CLI（本机 :36910）

  status                         当前鉴权模式、活跃 Token 计数与未持证旧请求汇总
  mode <audit|strict>            切换灰度审计 / 严格强制模式（audit 可秒级回滚）
  create-client <clientId> [--external] [--profile trusted-full|restricted]
      [--label TEXT] [--denied-services a,b] [--denied-methods a:m]
      [--allowed-services a,b] [--allowed-methods a:m] [--allowed-nodes a,b]
      [--read-only true|false]   一键签发专属 dmc_（明文仅本次输出一次）
  sync-clients [--dry-run] [--rotate] [--clients codex,claude,antigravity,pi]
      [--home DIR] [--mcp-url URL]
                                 探测并幂等写入本机客户端 MCP 配置（每个客户端独立 dmc_）
  list [--type client|session|task] [--client ID] [--session ID] [--job ID] [--all]
                                 查询 Token 列表（绝不输出明文）
  scope <jti> [--profile trusted-full|restricted] [--read-only true|false]
      [--allowed-services ...] [--denied-services ...] [--allowed-methods ...]
      [--denied-methods ...] [--allowed-nodes ...]
                                 原地热更新 Scope（PATCH /auth/tokens/:jti/scope）
  rotate <jti> [--grace-sec N]   轮换指定 Token，明文仅本次显示一次
  revoke <jti> [--reason TEXT]   秒级吊销指定 Token
  audit [--trace ID] [--session ID] [--job ID] [--limit N] [--since TS]
                                 只读查询鉴权审计事件

公共参数：
  --agent URL                  控制面地址，默认 http://127.0.0.1:36910（仅接受 loopback）
  --auth-dir DIR               认证根目录，默认 ~/.1agents/auth
  --issuer-token-file PATH     显式指定 dmi_ 根凭据文件（默认 <authDir>/issuer.token）
  --timeout-ms N               1–3600000，默认 30000
  --help                       打印本帮助

dmi_ 根凭据优先读 DREAMMATE_ISSUER_TOKEN，否则读 <authDir>/issuer.token。
stdout 输出结构化 JSON；退出码 0 成功、1 失败、2 参数错误。`;

/** 参数校验失败：统一退出码 2（区别于控制面/网络失败的 1）。 */
class AuthCliArgumentError extends Error {}

const AUTH_OPTIONS = {
  agent: { type: 'string' },
  'timeout-ms': { type: 'string' },
  'auth-dir': { type: 'string' },
  'issuer-token-file': { type: 'string' },
  help: { type: 'boolean', short: 'h' },
  external: { type: 'boolean' },
  profile: { type: 'string' },
  label: { type: 'string' },
  'denied-services': { type: 'string' },
  'denied-methods': { type: 'string' },
  'allowed-services': { type: 'string' },
  'allowed-methods': { type: 'string' },
  'allowed-nodes': { type: 'string' },
  'read-only': { type: 'string' },
  'dry-run': { type: 'boolean' },
  rotate: { type: 'boolean' },
  clients: { type: 'string' },
  home: { type: 'string' },
  'mcp-url': { type: 'string' },
  type: { type: 'string' },
  client: { type: 'string' },
  session: { type: 'string' },
  job: { type: 'string' },
  all: { type: 'boolean' },
  trace: { type: 'string' },
  limit: { type: 'string' },
  since: { type: 'string' },
  'grace-sec': { type: 'string' },
  reason: { type: 'string' },
} as const;

type AuthValues = Record<string, string | boolean | undefined>;

const COMMON_OPTIONS = ['agent', 'timeout-ms', 'auth-dir', 'issuer-token-file', 'help'];

const COMMAND_OPTIONS: Readonly<Record<string, readonly string[]>> = {
  status: [],
  mode: [],
  'create-client': ['external', 'profile', 'label', 'denied-services', 'denied-methods', 'allowed-services', 'allowed-methods', 'allowed-nodes', 'read-only'],
  'sync-clients': ['dry-run', 'rotate', 'clients', 'home', 'mcp-url'],
  list: ['type', 'client', 'session', 'job', 'all'],
  scope: ['profile', 'read-only', 'allowed-services', 'denied-services', 'allowed-methods', 'denied-methods', 'allowed-nodes'],
  rotate: ['grace-sec'],
  revoke: ['reason'],
  audit: ['trace', 'session', 'job', 'limit', 'since'],
};

const COMMAND_POSITIONALS: Readonly<Record<string, number>> = {
  status: 1,
  mode: 2,
  'create-client': 2,
  'sync-clients': 1,
  list: 1,
  scope: 2,
  rotate: 2,
  revoke: 2,
  audit: 1,
};

export interface AuthControlContext {
  agent: string;
  authDir: string;
  issuerToken: string;
  timeoutMs: number;
}

/** 只接受无凭据、无查询串、无路径的 loopback URL（控制面永远只听回环）。 */
export function normalizeAuthControlUrl(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new AuthCliArgumentError('--agent 必须是有效的 loopback HTTP(S) URL'); }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = host === 'localhost' || host === '::1' || (isIP(host) === 4 && host.startsWith('127.'));
  if (!['http:', 'https:'].includes(url.protocol) || !loopback || url.username || url.password
    || url.search || url.hash || !['', '/'].includes(url.pathname)) {
    throw new AuthCliArgumentError('鉴权控制面仅支持无凭据、查询串和路径的 loopback --agent URL');
  }
  return url.origin;
}

export interface IssuerTokenLookup {
  issuerTokenFile?: string;
  authDir?: string;
  env?: NodeJS.ProcessEnv;
}

/** 本机 dmi_ 根凭据：DREAMMATE_ISSUER_TOKEN 优先，否则读 <authDir>/issuer.token。 */
export function resolveIssuerToken(lookup: IssuerTokenLookup = {}): string | undefined {
  const env = lookup.env ?? process.env;
  // 显式 --issuer-token-file 是调用方的明确覆盖，优先于环境变量。
  if (lookup.issuerTokenFile !== undefined) {
    try {
      const value = fs.readFileSync(lookup.issuerTokenFile, 'utf8').trim();
      if (value) return value;
    } catch { /* fall through to env/default */ }
  }
  const fromEnv = env.DREAMMATE_ISSUER_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const authDir = lookup.authDir ?? env.DREAMMATE_AUTH_DIR?.trim() ?? defaultAuthDir();
  const file = path.join(authDir, 'issuer.token');
  try {
    const value = fs.readFileSync(file, 'utf8').trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

async function controlFetch(context: AuthControlContext, method: string, pathname: string, body?: unknown): Promise<unknown> {
  const headers: Record<string, string> = { authorization: `Bearer ${context.issuerToken}` };
  if (body !== undefined) headers['content-type'] = 'application/json';
  let response: Response;
  try {
    response = await fetch(`${context.agent}${pathname}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(context.timeoutMs),
      redirect: 'error',
    });
  } catch (error) {
    throw new Error(`无法连接本机鉴权控制面 ${context.agent}: ${error instanceof Error ? error.message : String(error)}`);
  }
  let payload: unknown;
  try { payload = await response.json(); } catch { payload = undefined; }
  if (!response.ok) {
    const record = isRecord(payload) ? payload : {};
    const code = typeof record.error_code === 'string' ? record.error_code : `HTTP_${response.status}`;
    const message = typeof record.error === 'string' ? record.error : `鉴权控制面返回 HTTP ${response.status}`;
    throw new Error(`${code}: ${message}`);
  }
  return payload;
}

function splitCsv(raw: string | undefined): string[] {
  if (raw === undefined) return [];
  return [...new Set(raw.split(',').map(item => item.trim()).filter(Boolean))];
}

function parseBooleanFlag(raw: string | undefined, flag: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new AuthCliArgumentError(`--${flag} 只能是 true 或 false`);
}

function parseProfile(raw: string | undefined): TokenScope['profile'] | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'trusted-full' && raw !== 'restricted') throw new AuthCliArgumentError('--profile 只能是 trusted-full 或 restricted');
  return raw;
}

function parseIntegerOption(raw: string | undefined, flag: string, min: number, max: number): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw)) throw new AuthCliArgumentError(`--${flag} 必须是 ${min}–${max} 之间的整数`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new AuthCliArgumentError(`--${flag} 必须是 ${min}–${max} 之间的整数`);
  return value;
}

function scopeFlagsPatch(values: AuthValues): Partial<TokenScope> {
  const patch: Partial<TokenScope> = {};
  const profile = parseProfile(values.profile as string | undefined);
  if (profile !== undefined) patch.profile = profile;
  const readOnly = parseBooleanFlag(values['read-only'] as string | undefined, 'read-only');
  if (readOnly !== undefined) patch.readOnly = readOnly;
  if (values['allowed-services'] !== undefined) patch.allowedServices = splitCsv(values['allowed-services'] as string);
  if (values['denied-services'] !== undefined) patch.deniedServices = splitCsv(values['denied-services'] as string);
  if (values['allowed-methods'] !== undefined) patch.allowedMethods = splitCsv(values['allowed-methods'] as string);
  if (values['denied-methods'] !== undefined) patch.deniedMethods = splitCsv(values['denied-methods'] as string);
  if (values['allowed-nodes'] !== undefined) patch.allowedNodes = splitCsv(values['allowed-nodes'] as string);
  return patch;
}

function isExpiredRecord(record: TokenRecord, nowMs = Date.now()): boolean {
  return record.expires_at !== null && Date.parse(record.expires_at) <= nowMs;
}

function isActiveRecord(record: TokenRecord, nowMs = Date.now()): boolean {
  return !record.revoked_at && !isExpiredRecord(record, nowMs);
}

function buildStatusSummary(modeBody: unknown, tokensBody: unknown): Record<string, unknown> {
  const modeRecord = isRecord(modeBody) ? modeBody : {};
  const tokensRecord = isRecord(tokensBody) ? tokensBody : {};
  const items = Array.isArray(tokensRecord.items) ? tokensRecord.items as TokenRecord[] : [];
  const nowMs = Date.now();
  const active = items.filter(record => isActiveRecord(record, nowMs));
  const counts = { client: 0, session: 0, task: 0, total: active.length };
  for (const record of active) {
    if (record.tokenType === 'client') counts.client += 1;
    else if (record.tokenType === 'session') counts.session += 1;
    else if (record.tokenType === 'task') counts.task += 1;
  }
  return {
    mode: typeof modeRecord.mode === 'string' ? modeRecord.mode : 'audit',
    legacyUnauthSummary: Array.isArray(modeRecord.legacyUnauthSummary) ? modeRecord.legacyUnauthSummary : [],
    counts,
    revoked: items.length - active.length,
    tokens: active,
  };
}

// ---------------------------------------------------------------------------
// sync-clients：本机独立客户端一键铺齐（codex / claude / antigravity / pi）
// ---------------------------------------------------------------------------

export type SyncClientName = 'codex' | 'claude' | 'antigravity' | 'pi';

export interface SyncClientSpec {
  name: SyncClientName;
  clientId: string;
  relativePath: readonly string[];
  json: boolean;
  forceHttpType?: boolean;
}

export const SYNC_CLIENT_SPECS: readonly SyncClientSpec[] = [
  { name: 'codex', clientId: 'codex-cli', relativePath: ['.codex', 'config.toml'], json: false },
  { name: 'claude', clientId: 'claude-code', relativePath: ['.claude.json'], json: true, forceHttpType: true },
  { name: 'antigravity', clientId: 'antigravity', relativePath: ['.gemini', 'config', 'mcp_config.json'], json: true },
  { name: 'pi', clientId: 'pi-standalone', relativePath: ['.pi', 'agent', 'mcp.json'], json: true },
];

export const DEFAULT_MCP_URL = 'http://127.0.0.1:36908/mcp';

export function syncClientConfigPath(home: string, name: SyncClientName): string {
  const spec = SYNC_CLIENT_SPECS.find(item => item.name === name)!;
  return path.join(home, ...spec.relativePath);
}

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function findTopLevelEquals(text: string): number {
  let quote: string | undefined;
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (quote) {
      if (ch === '\\') { index += 1; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '{' || ch === '[') { depth += 1; continue; }
    if (ch === '}' || ch === ']') { depth -= 1; continue; }
    if (ch === '=' && depth === 0) return index;
  }
  return -1;
}

function splitTopLevelCommas(text: string): string[] {
  const parts: string[] = [];
  let quote: string | undefined;
  let depth = 0;
  let buffer = '';
  for (let index = 0; index < text.length; index += 1) {
    const ch = text[index]!;
    if (quote) {
      buffer += ch;
      if (ch === '\\') { buffer += text[index + 1] ?? ''; index += 1; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; buffer += ch; continue; }
    if (ch === '{' || ch === '[') depth += 1;
    if (ch === '}' || ch === ']') depth -= 1;
    if (ch === ',' && depth === 0) { parts.push(buffer); buffer = ''; continue; }
    buffer += ch;
  }
  if (buffer.trim()) parts.push(buffer);
  return parts;
}

function normalizeTomlAssignmentKey(raw: string): string {
  return raw.split('.').map(part => part.trim().replace(/^["']|["']$/g, '')).join('.').toLowerCase();
}

function parseTomlAssignment(line: string): { key: string; indent: string; equals: number } | undefined {
  const indentMatch = /^\s*/.exec(line);
  const indent = indentMatch ? indentMatch[0] : '';
  const body = line.slice(indent.length);
  if (!body || body.startsWith('#')) return undefined;
  const equals = findTopLevelEquals(body);
  if (equals < 0) return undefined;
  return { key: normalizeTomlAssignmentKey(body.slice(0, equals)), indent, equals };
}

function parseTomlSectionHeader(line: string): string[] | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[')) return undefined;
  const match = /^\[\[?\s*(.+?)\s*\]\]?\s*(?:#.*)?$/.exec(trimmed);
  if (!match) return undefined;
  const raw = match[1]!;
  const parts: string[] = [];
  let buffer = '';
  let quote: string | undefined;
  for (let index = 0; index < raw.length; index += 1) {
    const ch = raw[index]!;
    if (quote) { if (ch === quote) quote = undefined; else buffer += ch; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '.') { parts.push(buffer.trim()); buffer = ''; continue; }
    buffer += ch;
  }
  parts.push(buffer.trim());
  return parts;
}

interface TomlSection {
  path: string[];
  headerIndex: number;
  end: number;
}

function tomlSections(lines: string[]): TomlSection[] {
  const headers: Array<{ path: string[]; index: number }> = [];
  lines.forEach((line, index) => {
    const pathParts = parseTomlSectionHeader(line);
    if (pathParts) headers.push({ path: pathParts, index });
  });
  return headers.map((header, index) => ({
    path: header.path,
    headerIndex: header.index,
    end: index + 1 < headers.length ? headers[index + 1]!.index : lines.length,
  }));
}

function samePath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

function findKeyLine(lines: string[], from: number, to: number, key: string): number {
  for (let index = from; index < to; index += 1) {
    const parsed = parseTomlAssignment(lines[index]!);
    if (parsed && parsed.key === key) return index;
  }
  return -1;
}

function updateInlineHttpHeaders(inner: string, authorization: string): string {
  const entries = splitTopLevelCommas(inner).map(part => part.trim()).filter(Boolean);
  let found = false;
  const next: string[] = [];
  for (const entry of entries) {
    const equals = findTopLevelEquals(entry);
    if (equals < 0) { next.push(entry); continue; }
    const rawKey = entry.slice(0, equals).trim();
    const key = rawKey.replace(/^["']|["']$/g, '').toLowerCase();
    if (key === 'authorization') {
      next.push(`${rawKey} = ${tomlString(authorization)}`);
      found = true;
    } else next.push(entry);
  }
  if (!found) next.push(`Authorization = ${tomlString(authorization)}`);
  return `{ ${next.join(', ')} }`;
}

/**
 * 把 `[mcp_servers.dreammate-node]` 的 `http_headers.Authorization` 写成给定 Bearer 值。
 * 支持 inline table / 子表 / 点号键三种常见 TOML 结构，并尽量保留原文件其他内容与注释。
 */
export function upsertCodexDreammateConfig(text: string, url: string, token: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.length === 0 ? [] : normalized.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  const authorization = `Bearer ${token}`;

  const locateMain = (): TomlSection | undefined =>
    tomlSections(lines).find(section => samePath(section.path, ['mcp_servers', 'dreammate-node']));

  let main = locateMain();
  if (!main) {
    if (lines.length && lines[lines.length - 1]!.trim() !== '') lines.push('');
    lines.push('[mcp_servers.dreammate-node]', `url = ${tomlString(url)}`, `http_headers = { Authorization = ${tomlString(authorization)} }`);
    return `${lines.join('\n')}\n`;
  }

  // 1) url：保留原行重写值；没有就插在节标题后。
  const urlLine = findKeyLine(lines, main.headerIndex + 1, main.end, 'url');
  if (urlLine === -1) lines.splice(main.headerIndex + 1, 0, `url = ${tomlString(url)}`);
  else lines[urlLine] = `${parseTomlAssignment(lines[urlLine]!)!.indent}url = ${tomlString(url)}`;

  main = locateMain()!;
  const sections = tomlSections(lines);
  const sub = sections.find(section => samePath(section.path, ['mcp_servers', 'dreammate-node', 'http_headers']));

  if (sub) {
    const authorizationLine = findKeyLine(lines, sub.headerIndex + 1, sub.end, 'authorization');
    if (authorizationLine === -1) lines.splice(sub.headerIndex + 1, 0, `Authorization = ${tomlString(authorization)}`);
    else lines[authorizationLine] = `${parseTomlAssignment(lines[authorizationLine]!)!.indent}Authorization = ${tomlString(authorization)}`;
    return `${lines.join('\n')}\n`;
  }

  const inlineLine = findKeyLine(lines, main.headerIndex + 1, main.end, 'http_headers');
  if (inlineLine !== -1) {
    const assignment = parseTomlAssignment(lines[inlineLine]!)!;
    const firstLineBody = lines[inlineLine]!.slice(assignment.indent.length);
    const remainder = firstLineBody.slice(assignment.equals + 1).trim();
    if (remainder.startsWith('{')) {
      // 可能是单行或多行 inline table：收集到花括号配平为止。
      let depth = 0;
      let lastLine = inlineLine;
      let collected = '';
      for (let index = inlineLine; index < main.end; index += 1) {
        const chunk = index === inlineLine ? lines[index]!.slice(assignment.indent.length + assignment.equals + 1) : lines[index]!;
        collected += collected ? `\n${chunk}` : chunk;
        for (const ch of chunk) {
          if (ch === '{') depth += 1;
          else if (ch === '}') depth -= 1;
        }
        lastLine = index;
        if (depth === 0) break;
      }
      const trimmed = collected.trim();
      if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
        const next = `${assignment.indent}http_headers = ${updateInlineHttpHeaders(trimmed.slice(1, -1), authorization)}`;
        lines.splice(inlineLine, lastLine - inlineLine + 1, next);
        return `${lines.join('\n')}\n`;
      }
    }
  }

  // 点号键：http_headers.Authorization = "..."
  const dottedAuthorization = findKeyLine(lines, main.headerIndex + 1, main.end, 'http_headers.authorization');
  if (dottedAuthorization !== -1) {
    lines[dottedAuthorization] = `${parseTomlAssignment(lines[dottedAuthorization]!)!.indent}http_headers.Authorization = ${tomlString(authorization)}`;
    return `${lines.join('\n')}\n`;
  }
  for (let index = main.headerIndex + 1; index < main.end; index += 1) {
    const parsed = parseTomlAssignment(lines[index]!);
    if (parsed && parsed.key.startsWith('http_headers.')) {
      lines.splice(index + 1, 0, `${parsed.indent}http_headers.Authorization = ${tomlString(authorization)}`);
      return `${lines.join('\n')}\n`;
    }
  }

  // 没有 http_headers：插入到本节最后一行有效内容之后。
  let insertAt = main.end;
  while (insertAt - 1 > main.headerIndex && lines[insertAt - 1]!.trim() === '') insertAt -= 1;
  lines.splice(insertAt, 0, `http_headers = { Authorization = ${tomlString(authorization)} }`);
  return `${lines.join('\n')}\n`;
}

/** 更新 JSON 客户端配置的 mcpServers["dreammate-node"]（保留其他条目与其他字段）。 */
export function upsertJsonDreammateNode(
  originalText: string | undefined,
  options: { url: string; token: string; type?: string },
): string {
  let root: Record<string, unknown> = {};
  if (originalText !== undefined && originalText.trim()) {
    let parsed: unknown;
    try { parsed = JSON.parse(originalText); } catch { throw new Error('客户端配置不是有效 JSON'); }
    if (!isRecord(parsed)) throw new Error('客户端配置根必须是 JSON 对象');
    root = parsed;
  }
  const servers = isRecord(root.mcpServers) ? { ...root.mcpServers } : {};
  const previous = isRecord(servers['dreammate-node']) ? servers['dreammate-node'] as Record<string, unknown> : {};
  const entry: Record<string, unknown> = { ...previous };
  if (options.type !== undefined) entry.type = options.type;
  entry.url = options.url;
  const headers = isRecord(entry.headers) ? { ...entry.headers } : {};
  headers.Authorization = `Bearer ${options.token}`;
  entry.headers = headers;
  servers['dreammate-node'] = entry;
  root.mcpServers = servers;
  return `${JSON.stringify(root, null, 2)}\n`;
}

export interface SyncClientOutcome {
  client: SyncClientName;
  clientId: string;
  configPath: string;
  detected: boolean;
  action: 'updated' | 'created' | 'unchanged' | 'would-update' | 'would-create' | 'error';
  changed: boolean;
  tokenAction: 'reused' | 'issued' | 'rotated' | 'would-reuse' | 'would-issue' | 'would-rotate' | 'none';
  jti?: string;
  tokenHint?: string;
  backupPath?: string;
  error?: string;
}

export interface SyncClientsResult {
  ok: boolean;
  dryRun: boolean;
  home: string;
  mcpUrl: string;
  authDir: string;
  changed: number;
  clients: SyncClientOutcome[];
}

function readLocalClientToken(authDir: string, clientId: string): string | undefined {
  try {
    const value = fs.readFileSync(path.join(authDir, 'clients', `${clientId}.token`), 'utf8').trim();
    return value || undefined;
  } catch { return undefined; }
}

function writeConfigWithBackup(configPath: string, content: string): { backupPath?: string } {
  const backupPath = `${configPath}.bak`;
  let backupCreated = false;
  if (fs.existsSync(configPath)) {
    fs.copyFileSync(configPath, backupPath);
    try { fs.chmodSync(backupPath, 0o600); } catch { /* ignore */ }
    backupCreated = true;
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const temporary = `${configPath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temporary, content, { mode: 0o600 });
    fs.renameSync(temporary, configPath);
  } catch (error) {
    try { fs.rmSync(temporary, { force: true }); } catch { /* ignore */ }
    throw error;
  }
  return backupCreated ? { backupPath } : {};
}

async function syncOneClient(
  context: AuthControlContext,
  spec: SyncClientSpec,
  configPath: string,
  detected: boolean,
  mcpUrl: string,
  options: { dryRun: boolean; rotate: boolean },
): Promise<SyncClientOutcome> {
  const original = detected ? fs.readFileSync(configPath, 'utf8') : undefined;
  const localToken = readLocalClientToken(context.authDir, spec.clientId);
  const listed = await controlFetch(context, 'GET',
    `/auth/tokens?tokenType=client&clientId=${encodeURIComponent(spec.clientId)}&includeRevoked=true`) as { items?: TokenRecord[] };
  const items = Array.isArray(listed?.items) ? listed.items : [];
  const nowMs = Date.now();
  const active = items.filter(record => isActiveRecord(record, nowMs));
  const matched = localToken ? active.find(record => record.token_hash === sha256Hex(localToken)) : undefined;

  let token: string | undefined;
  let tokenAction: SyncClientOutcome['tokenAction'];
  let jti: string | undefined;
  let tokenHint: string | undefined;

  if (options.dryRun) {
    if (matched && !options.rotate) { tokenAction = 'would-reuse'; jti = matched.jti; tokenHint = matched.token_hint; }
    else if (active.length > 0) { tokenAction = 'would-rotate'; jti = (matched ?? active[0])!.jti; tokenHint = (matched ?? active[0])!.token_hint; }
    else tokenAction = 'would-issue';
    return {
      client: spec.name, clientId: spec.clientId, configPath, detected,
      action: detected ? 'would-update' : 'would-create', changed: false, tokenAction,
      ...(jti ? { jti } : {}), ...(tokenHint ? { tokenHint } : {}),
    };
  }

  if (options.rotate && active.length > 0) {
    const target = matched ?? active[0]!;
    const rotated = await controlFetch(context, 'POST', `/auth/tokens/${encodeURIComponent(target.jti)}/rotate`, {}) as { token: string; jti: string; token_hint: string; rotated_at: string };
    token = rotated.token; jti = rotated.jti; tokenHint = rotated.token_hint; tokenAction = 'rotated';
  } else if (!options.rotate && matched) {
    token = localToken; jti = matched.jti; tokenHint = matched.token_hint; tokenAction = 'reused';
  } else if (active.length > 0) {
    // 有活跃记录但本地没有可用明文副本（或显式 --rotate）：轮换同 jti 取回新明文。
    const target = active[0]!;
    const rotated = await controlFetch(context, 'POST', `/auth/tokens/${encodeURIComponent(target.jti)}/rotate`, {}) as { token: string; jti: string; token_hint: string; rotated_at: string };
    token = rotated.token; jti = rotated.jti; tokenHint = rotated.token_hint; tokenAction = 'rotated';
  } else {
    const issued = await controlFetch(context, 'POST', '/auth/tokens', {
      tokenType: 'client',
      claims: { clientId: spec.clientId, clientKind: 'local-ide', issuer: 'local-cli' },
      scope: { profile: 'trusted-full' },
      label: `sync-clients:${spec.name}`,
    }) as { token: string; jti: string; token_hint: string };
    token = issued.token; jti = issued.jti; tokenHint = issued.token_hint; tokenAction = 'issued';
  }

  if (!token) throw new Error('控制面未返回 Token');
  if (tokenAction !== 'reused') writeFileAtomic(path.join(context.authDir, 'clients', `${spec.clientId}.token`), `${token}\n`, 0o600);

  const nextText = spec.json
    ? upsertJsonDreammateNode(original, { url: mcpUrl, token, ...(spec.forceHttpType ? { type: 'http' } : {}) })
    : upsertCodexDreammateConfig(original ?? '', mcpUrl, token);

  if (original === nextText) {
    return { client: spec.name, clientId: spec.clientId, configPath, detected, action: 'unchanged', changed: false, tokenAction, ...(jti ? { jti } : {}), ...(tokenHint ? { tokenHint } : {}) };
  }
  const backup = writeConfigWithBackup(configPath, nextText);
  return {
    client: spec.name, clientId: spec.clientId, configPath, detected,
    action: detected ? 'updated' : 'created', changed: true, tokenAction,
    ...(jti ? { jti } : {}), ...(tokenHint ? { tokenHint } : {}), ...backup,
  };
}

export async function syncClients(context: AuthControlContext, input: {
  home?: string; mcpUrl?: string; clients?: readonly SyncClientName[]; dryRun?: boolean; rotate?: boolean;
} = {}): Promise<SyncClientsResult> {
  const home = input.home ?? os.homedir();
  const mcpUrl = input.mcpUrl ?? DEFAULT_MCP_URL;
  const dryRun = input.dryRun === true;
  const rotate = input.rotate === true;
  const requested = input.clients;
  const outcomes: SyncClientOutcome[] = [];
  for (const spec of SYNC_CLIENT_SPECS) {
    if (requested && !requested.includes(spec.name)) continue;
    const configPath = path.join(home, ...spec.relativePath);
    const detected = fs.existsSync(configPath);
    if (!requested && !detected) continue;
    try {
      outcomes.push(await syncOneClient(context, spec, configPath, detected, mcpUrl, { dryRun, rotate }));
    } catch (error) {
      outcomes.push({
        client: spec.name, clientId: spec.clientId, configPath, detected,
        action: 'error', changed: false, tokenAction: 'none',
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  const changed = outcomes.filter(outcome => outcome.changed).length;
  return { ok: outcomes.every(outcome => !outcome.error), dryRun, home, mcpUrl, authDir: context.authDir, changed, clients: outcomes };
}

// ---------------------------------------------------------------------------
// stdio MCP / 一次性 CLI 自动取证（契约 §5.4）
// ---------------------------------------------------------------------------

export interface AutoAuthTokenOptions {
  authToken?: string;
  authDir?: string;
  controlUrl?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

/**
 * stdio / 一次性 CLI 自动取证：options.authToken → DREAMMATE_MCP_TOKEN →
 * <authDir>/clients/cli.token；缺失且本机有 dmi_ 时，向 :36910 静默申请一枚
 * clientId=local-cli / profile=trusted-full 的 dmc_ 并 0600 落盘缓存。
 * 任何失败都返回 undefined（audit 模式静默降级，不中断）。
 */
export async function resolveAutoAuthToken(options: AutoAuthTokenOptions = {}): Promise<string | undefined> {
  const env = options.env ?? process.env;
  const explicit = options.authToken?.trim();
  if (explicit) return explicit;
  const fromEnv = env.DREAMMATE_MCP_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  const authDir = options.authDir ?? env.DREAMMATE_AUTH_DIR?.trim() ?? defaultAuthDir();
  const tokenFile = path.join(authDir, 'clients', 'cli.token');
  try {
    const cached = fs.readFileSync(tokenFile, 'utf8').trim();
    if (cached) return cached;
  } catch { /* no cache */ }

  const issuerToken = env.DREAMMATE_ISSUER_TOKEN?.trim() || (() => {
    try { return fs.readFileSync(path.join(authDir, 'issuer.token'), 'utf8').trim() || undefined; } catch { return undefined; }
  })();
  if (!issuerToken) return undefined;

  const controlUrl = (options.controlUrl ?? 'http://127.0.0.1:36910').replace(/\/+$/, '');
  try {
    const response = await fetch(`${controlUrl}/auth/tokens`, {
      method: 'POST',
      headers: { authorization: `Bearer ${issuerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({
        tokenType: 'client',
        claims: { clientId: 'local-cli', clientKind: 'local-cli', issuer: 'local-cli' },
        scope: { profile: 'trusted-full' },
        label: 'local-cli',
      }),
      signal: AbortSignal.timeout(options.timeoutMs ?? 3000),
      redirect: 'error',
    });
    if (!response.ok) return undefined;
    const body = await response.json() as { token?: unknown };
    if (typeof body.token !== 'string' || !isValidTokenFormat(body.token)) return undefined;
    writeFileAtomic(tokenFile, `${body.token}\n`, 0o600);
    return body.token;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// 参数解析与命令执行
// ---------------------------------------------------------------------------

function valuesToContext(values: AuthValues): AuthControlContext {
  const timeoutMs = parseIntegerOption(values['timeout-ms'] as string | undefined, 'timeout-ms', 1, 3_600_000) ?? 30_000;
  const agent = normalizeAuthControlUrl((values.agent as string | undefined) ?? process.env.DREAMMATE_AUTH_URL?.trim() ?? 'http://127.0.0.1:36910');
  const authDir = (values['auth-dir'] as string | undefined) ?? process.env.DREAMMATE_AUTH_DIR?.trim() ?? defaultAuthDir();
  const issuerToken = resolveIssuerToken({
    authDir,
    issuerTokenFile: values['issuer-token-file'] as string | undefined,
    env: process.env,
  });
  if (!issuerToken) {
    throw new Error('未找到 dmi_ 根凭据：请设置 DREAMMATE_ISSUER_TOKEN，或使用 --issuer-token-file / --auth-dir 指定 issuer.token');
  }
  return { agent, authDir, issuerToken, timeoutMs };
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

async function executeAuthCommand(command: string, values: AuthValues, positionals: string[]): Promise<number> {
  const context = valuesToContext(values);

  if (command === 'status') {
    const modeBody = await controlFetch(context, 'GET', '/auth/mode');
    const tokensBody = await controlFetch(context, 'GET', '/auth/tokens?includeRevoked=true');
    printJson(buildStatusSummary(modeBody, tokensBody));
    return 0;
  }

  if (command === 'mode') {
    const mode = positionals[1];
    if (mode !== 'audit' && mode !== 'strict') throw new AuthCliArgumentError('auth mode 只接受 audit 或 strict');
    printJson(await controlFetch(context, 'PATCH', '/auth/mode', { mode }));
    return 0;
  }

  if (command === 'create-client') {
    const clientId = positionals[1]!;
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(clientId)) throw new AuthCliArgumentError('clientId 必须是 1–128 位的字母数字/._- 标识');
    const patch = scopeFlagsPatch(values);
    const scope: TokenScope = { profile: patch.profile ?? 'trusted-full' };
    for (const field of ['allowedMcpTools', 'deniedMcpTools', 'readOnly', 'allowedNodes', 'allowedServices', 'deniedServices', 'allowedMethods', 'deniedMethods'] as const) {
      if (patch[field] !== undefined) (scope as unknown as Record<string, unknown>)[field] = patch[field];
    }
    const claims = {
      clientId,
      clientKind: values.external === true ? 'external' : 'local-cli',
      issuer: 'local-cli',
    };
    const body: Record<string, unknown> = { tokenType: 'client', claims, scope };
    if (values.label !== undefined) body.label = values.label;
    printJson(await controlFetch(context, 'POST', '/auth/tokens', body));
    return 0;
  }

  if (command === 'sync-clients') {
    let clients: SyncClientName[] | undefined;
    if (values.clients !== undefined) {
      const requested = splitCsv(values.clients as string);
      for (const name of requested) {
        if (!SYNC_CLIENT_SPECS.some(spec => spec.name === name)) throw new AuthCliArgumentError(`未知客户端: ${name}（可选 codex,claude,antigravity,pi）`);
      }
      clients = requested as SyncClientName[];
    }
    const mcpUrl = (values['mcp-url'] as string | undefined) ?? DEFAULT_MCP_URL;
    try { const parsed = new URL(mcpUrl); if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error(); }
    catch { throw new AuthCliArgumentError('--mcp-url 必须是有效的 http(s) URL'); }
    const summary = await syncClients(context, {
      home: (values.home as string | undefined) ?? os.homedir(),
      mcpUrl,
      clients,
      dryRun: values['dry-run'] === true,
      rotate: values.rotate === true,
    });
    printJson(summary);
    return summary.ok ? 0 : 1;
  }

  if (command === 'list') {
    const query = new URLSearchParams();
    if (values.type !== undefined) {
      if (!['client', 'session', 'task'].includes(values.type as string)) throw new AuthCliArgumentError('--type 只能是 client、session 或 task');
      query.set('tokenType', values.type as string);
    }
    if (values.client !== undefined) query.set('clientId', values.client as string);
    if (values.session !== undefined) query.set('sessionId', values.session as string);
    if (values.job !== undefined) query.set('jobId', values.job as string);
    if (values.all === true) query.set('includeRevoked', 'true');
    const suffix = query.toString() ? `?${query.toString()}` : '';
    printJson(await controlFetch(context, 'GET', `/auth/tokens${suffix}`));
    return 0;
  }

  if (command === 'scope') {
    const jti = positionals[1]!;
    const patch = scopeFlagsPatch(values);
    if (Object.keys(patch).length === 0) {
      throw new AuthCliArgumentError('auth scope 至少需要一项 Scope 参数（--profile / --read-only / --allowed-* / --denied-*）');
    }
    const current = await controlFetch(context, 'GET', `/auth/tokens/${encodeURIComponent(jti)}`) as TokenRecord;
    const nextScope: TokenScope = { ...(current.scope ?? { profile: 'trusted-full' }), ...patch };
    printJson(await controlFetch(context, 'PATCH', `/auth/tokens/${encodeURIComponent(jti)}/scope`, { scope: nextScope }));
    return 0;
  }

  if (command === 'rotate') {
    const jti = positionals[1]!;
    const graceSec = parseIntegerOption(values['grace-sec'] as string | undefined, 'grace-sec', 0, 86_400);
    const body = graceSec === undefined ? {} : { graceSec };
    printJson(await controlFetch(context, 'POST', `/auth/tokens/${encodeURIComponent(jti)}/rotate`, body));
    return 0;
  }

  if (command === 'revoke') {
    const jti = positionals[1]!;
    const body = values.reason === undefined ? {} : { reason: values.reason };
    printJson(await controlFetch(context, 'DELETE', `/auth/tokens/${encodeURIComponent(jti)}`, body));
    return 0;
  }

  if (command === 'audit') {
    const query = new URLSearchParams();
    if (values.trace !== undefined) query.set('traceId', values.trace as string);
    if (values.session !== undefined) query.set('sessionId', values.session as string);
    if (values.job !== undefined) query.set('jobId', values.job as string);
    if (values.since !== undefined) query.set('since', values.since as string);
    if (values.limit !== undefined) {
      const limit = parseIntegerOption(values.limit as string, 'limit', 1, 1000);
      query.set('limit', String(limit));
    }
    const suffix = query.toString() ? `?${query.toString()}` : '';
    printJson(await controlFetch(context, 'GET', `/auth/audit${suffix}`));
    return 0;
  }

  throw new Error(`未知 auth 子命令: ${command}`);
}

/** `dreammate-node auth <subcommand> ...`；argv 可带或不带前导 `auth`。 */
export async function runAuthCli(argv: string[]): Promise<number> {
  let command: string;
  let values: AuthValues;
  let positionals: string[];
  try {
    const args = argv[0] === 'auth' ? argv.slice(1) : argv;
    let parsed: ReturnType<typeof parseArgs>;
    try {
      parsed = parseArgs({ args, allowPositionals: true, strict: true, options: AUTH_OPTIONS });
    } catch (error) {
      throw new Error(`auth 命令参数无效: ${error instanceof Error ? error.message : String(error)}`);
    }
    values = parsed.values as AuthValues;
    positionals = parsed.positionals;
    if (values.help === true || positionals.length === 0 || positionals[0] === 'help') {
      console.log(AUTH_USAGE);
      return 0;
    }
    command = positionals[0]!;
    if (!Object.hasOwn(COMMAND_OPTIONS, command)) {
      throw new Error('auth 子命令必须是 status、mode、create-client、sync-clients、list、scope、rotate、revoke 或 audit');
    }
    const allowed = new Set([...COMMON_OPTIONS, ...COMMAND_OPTIONS[command]!]);
    for (const key of Object.keys(values)) {
      if (!allowed.has(key)) throw new Error(`auth ${command} 不支持 --${key}`);
    }
    const expected = COMMAND_POSITIONALS[command]!;
    if (positionals.length !== expected) throw new Error(`auth ${command} 的位置参数数量无效（需要 ${expected - 1} 个）`);
  } catch (error) {
    cliError(error instanceof Error ? error.message : String(error), 'INVALID_ARGUMENT');
    return 2;
  }

  try {
    return await executeAuthCommand(command, values, positionals);
  } catch (error) {
    if (error instanceof AuthCliArgumentError) {
      cliError(error.message, 'INVALID_ARGUMENT');
      return 2;
    }
    cliError(error instanceof Error ? error.message : String(error), 'AUTH_ERROR');
    return 1;
  }
}
