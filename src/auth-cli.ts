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
import { LONG_LIVED_TOKEN_MAX_TTL_SEC, isRecord, isValidTokenFormat, sha256Hex, type TokenRecord, type TokenScope } from './auth-types.js';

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

// --- 词法级 TOML 扫描（零外部依赖） ------------------------------------------------
// 行级正则会被多行字符串里的伪 [section]、行尾注释等边界骗过。这里用最小的词法
// 扫描器跟踪：多行 basic/literal 字符串（"""...""" / '''...'''）、单行字符串与转义、
// 行尾注释、括号深度。只有真正的结构行才参与 [section] / key = value 的定位与编辑。

type TomlMultilineDelimiter = '"""' | "'''";

interface TomlAssignmentInfo {
  lineIndex: number;
  indent: string;
  rawKey: string;
  key: string;
  equalsIndex: number;
  valueStart: number;
  valueEnd: number;
  commentStart: number;
}

interface TomlLineRecord {
  kind: 'blank' | 'comment' | 'section' | 'array-section' | 'assignment' | 'other' | 'continuation';
  path?: string[];
  assignment?: TomlAssignmentInfo;
  arrayTable?: boolean;
}

interface TomlSection {
  path: string[];
  arrayTable: boolean;
  headerIndex: number;
  end: number;
}

interface TomlAnalysis {
  lines: string[];
  records: TomlLineRecord[];
  sections: TomlSection[];
  errors: string[];
}

function findTomlMultilineClose(line: string, from: number, delimiter: TomlMultilineDelimiter): number {
  if (delimiter === "'''") {
    const index = line.indexOf("'''", from);
    return index < 0 ? -1 : index + 3;
  }
  for (let index = from; index < line.length; index += 1) {
    if (line[index] === '\\') { index += 1; continue; }
    if (line.startsWith('"""', index)) return index + 3;
  }
  return -1;
}

function skipTomlBasicString(line: string, start: number): number {
  let index = start + 1;
  while (index < line.length) {
    const ch = line[index]!;
    if (ch === '\\') { index += 2; continue; }
    if (ch === '"') return index + 1;
    index += 1;
  }
  return line.length;
}

function skipTomlLiteralString(line: string, start: number): number {
  const index = line.indexOf("'", start + 1);
  return index < 0 ? line.length : index + 1;
}

function parseTomlKeyPath(raw: string): string[] | undefined {
  const parts: string[] = [];
  let index = 0;
  while (index < raw.length) {
    while (index < raw.length && (raw[index] === ' ' || raw[index] === '\t')) index += 1;
    if (index >= raw.length) return undefined;
    const ch = raw[index]!;
    if (ch === '"' || ch === "'") {
      if (ch === '"') {
        const end = skipTomlBasicString(raw, index);
        if (end > raw.length || end === index + 1 || raw[end - 1] !== '"') return undefined;
        try { parts.push(JSON.parse(raw.slice(index, end)) as string); }
        catch { parts.push(raw.slice(index + 1, end - 1)); }
        index = end;
      } else {
        const end = skipTomlLiteralString(raw, index);
        if (end === index + 1 || raw[end - 1] !== "'") return undefined;
        parts.push(raw.slice(index + 1, end - 1));
        index = end;
      }
    } else {
      let end = index;
      while (end < raw.length && raw[end] !== '.' && raw[end] !== ' ' && raw[end] !== '\t') end += 1;
      if (end === index) return undefined;
      parts.push(raw.slice(index, end));
      index = end;
    }
    while (index < raw.length && (raw[index] === ' ' || raw[index] === '\t')) index += 1;
    if (index < raw.length) {
      if (raw[index] !== '.') return undefined;
      index += 1;
    }
  }
  return parts.length > 0 ? parts : undefined;
}

function parseTomlSectionHeaderAt(line: string, at: number): { path: string[]; arrayTable: boolean } | undefined {
  if (line[at] !== '[') return undefined;
  const arrayTable = line[at + 1] === '[';
  const closing = arrayTable ? ']]' : ']';
  let quote: string | undefined;
  let end = -1;
  for (let index = at + (arrayTable ? 2 : 1); index < line.length; index += 1) {
    const ch = line[index]!;
    if (quote) {
      if (quote === '"' && ch === '\\') { index += 1; continue; }
      if (ch === quote) quote = undefined;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (line.startsWith(closing, index)) { end = index; break; }
  }
  if (end < 0) return undefined;
  const inner = line.slice(at + (arrayTable ? 2 : 1), end).trim();
  const tail = line.slice(end + closing.length).trim();
  if (tail !== '' && !tail.startsWith('#')) return undefined;
  if (!inner) return undefined;
  const path = parseTomlKeyPath(inner);
  if (!path) return undefined;
  return { path, arrayTable };
}

function findTomlAssignmentEquals(line: string, start: number): number {
  let index = start;
  let nested = 0;
  while (index < line.length) {
    const ch = line[index]!;
    if (ch === '#') return -1;
    if (ch === '"') {
      if (line.startsWith('"""', index)) return -1;
      index = skipTomlBasicString(line, index);
      continue;
    }
    if (ch === "'") {
      if (line.startsWith("'''", index)) return -1;
      index = skipTomlLiteralString(line, index);
      continue;
    }
    if (ch === '{' || ch === '[') nested += 1;
    else if (ch === '}' || ch === ']') nested -= 1;
    else if (ch === '=' && nested === 0) return index;
    index += 1;
  }
  return -1;
}

function findTomlCommentStart(line: string, from: number): number {
  let index = from;
  while (index < line.length) {
    const ch = line[index]!;
    if (ch === '#') return index;
    if (ch === '"') {
      if (line.startsWith('"""', index)) return -1;
      index = skipTomlBasicString(line, index);
      continue;
    }
    if (ch === "'") {
      if (line.startsWith("'''", index)) return -1;
      index = skipTomlLiteralString(line, index);
      continue;
    }
    index += 1;
  }
  return -1;
}

function analyzeToml(text: string): TomlAnalysis {
  const lines = text.split('\n');
  const records: TomlLineRecord[] = [];
  const sectionHeaders: Array<{ path: string[]; headerIndex: number; arrayTable?: boolean }> = [];
  const errors: string[] = [];
  let multi: TomlMultilineDelimiter | undefined;
  const brackets: string[] = [];
  let currentLine = 0;

  const scanTail = (line: string, start: number): void => {
    let index = start;
    while (index < line.length) {
      const ch = line[index]!;
      if (ch === '#') return;
      if (ch === '"') {
        if (line.startsWith('"""', index)) {
          const close = findTomlMultilineClose(line, index + 3, '"""');
          if (close < 0) { multi = '"""'; return; }
          index = close;
          continue;
        }
        const end = skipTomlBasicString(line, index);
        if (end === line.length && line[end - 1] !== '"') errors.push(`第 ${currentLine + 1} 行 TOML 字符串未闭合`);
        index = end;
        continue;
      }
      if (ch === "'") {
        if (line.startsWith("'''", index)) {
          const close = findTomlMultilineClose(line, index + 3, "'''");
          if (close < 0) { multi = "'''"; return; }
          index = close;
          continue;
        }
        const end = skipTomlLiteralString(line, index);
        if (end === line.length && line[end - 1] !== "'") errors.push(`第 ${currentLine + 1} 行 TOML 字符串未闭合`);
        index = end;
        continue;
      }
      if (ch === '{' || ch === '[') {
        brackets.push(ch);
      } else if (ch === '}' || ch === ']') {
        const expected = ch === '}' ? '{' : '[';
        const open = brackets.pop();
        if (open !== expected) {
          errors.push(`第 ${currentLine + 1} 行 TOML 括号不配对或类型错配`);
          return;
        }
      }
      index += 1;
    }
  };

  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    currentLine = lineIndex;
    const line = lines[lineIndex]!;

    if (multi !== undefined) {
      const close = findTomlMultilineClose(line, 0, multi);
      if (close < 0) { records.push({ kind: 'continuation' }); continue; }
      multi = undefined;
      records.push({ kind: 'continuation' });
      scanTail(line, close);
      continue;
    }

    if (brackets.length > 0) {
      records.push({ kind: 'continuation' });
      scanTail(line, 0);
      continue;
    }

    const indent = /^[ \t]*/.exec(line)![0];
    const start = indent.length;
    if (line.slice(start).trim() === '') { records.push({ kind: 'blank' }); continue; }
    if (line[start] === '#') { records.push({ kind: 'comment' }); continue; }

    if (line[start] === '[') {
      const header = parseTomlSectionHeaderAt(line, start);
      if (header) {
        records.push({ kind: header.arrayTable ? 'array-section' : 'section', path: header.path, arrayTable: header.arrayTable });
        sectionHeaders.push({ path: header.path, headerIndex: lineIndex, arrayTable: header.arrayTable });
        continue;
      }
      errors.push(`第 ${lineIndex + 1} 行 TOML 表头无法解析`);
      records.push({ kind: 'other' });
      continue;
    }

    const equals = findTomlAssignmentEquals(line, start);
    if (equals >= 0) {
      const rawKey = line.slice(start, equals).trim();
      const keyParts = parseTomlKeyPath(rawKey);
      if (keyParts) {
        let valueStart = equals + 1;
        while (valueStart < line.length && (line[valueStart] === ' ' || line[valueStart] === '\t')) valueStart += 1;
        const commentStart = findTomlCommentStart(line, valueStart);
        let valueEnd = commentStart < 0 ? line.length : commentStart;
        while (valueEnd > valueStart && (line[valueEnd - 1] === ' ' || line[valueEnd - 1] === '\t')) valueEnd -= 1;
        records.push({
          kind: 'assignment',
          assignment: {
            lineIndex,
            indent,
            rawKey,
            key: keyParts.map(part => part.toLowerCase()).join('.'),
            equalsIndex: equals,
            valueStart,
            valueEnd,
            commentStart,
          },
        });
        scanTail(line, valueStart);
        continue;
      }
    }

    errors.push(`第 ${lineIndex + 1} 行 TOML 结构无法解析`);
    records.push({ kind: 'other' });
    scanTail(line, start);
  }

  if (multi !== undefined) errors.push('TOML 多行字符串未闭合');
  if (brackets.length > 0) errors.push('TOML 括号未闭合');

  const sections: TomlSection[] = sectionHeaders.map((header, index) => ({
    path: header.path,
    arrayTable: header.arrayTable === true,
    headerIndex: header.headerIndex,
    end: index + 1 < sectionHeaders.length ? sectionHeaders[index + 1]!.headerIndex : lines.length,
  }));
  return { lines, records, sections, errors };
}

function samePath(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((part, index) => part === right[index]);
}

function tomlAssignmentsInRange(analysis: TomlAnalysis, from: number, to: number): TomlAssignmentInfo[] {
  const result: TomlAssignmentInfo[] = [];
  for (let index = from; index < to; index += 1) {
    const record = analysis.records[index];
    if (record?.kind === 'assignment' && record.assignment) result.push(record.assignment);
  }
  return result;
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

/** 校验并重写 inline table 内部；authorization 为 undefined 时仅检查嵌套表的键唯一性。 */
function updateInlineHttpHeaders(inner: string, authorization: string | undefined): string {
  const parts = splitTopLevelCommas(inner);
  if (parts.some(part => !part.trim())) throw new Error('Codex TOML inline table 存在空条目或多余逗号');
  const entries = parts.map(part => part.trim());
  if (entries.length === 0) {
    if (authorization === undefined) return '';
    return `Authorization = ${tomlString(authorization)}`;
  }
  const keys = new Set<string>();
  let found = false;
  const next: string[] = [];
  for (const entry of entries) {
    const equals = findTopLevelEquals(entry);
    if (equals < 0) throw new Error('Codex TOML inline table 条目缺少键和等号');
    const rawKey = entry.slice(0, equals).trim();
    const keyParts = parseTomlKeyPath(rawKey);
    if (!keyParts) throw new Error('Codex TOML inline table 键无法解析');
    const key = keyParts.join('.').toLowerCase();
    if (keys.has(key)) throw new Error(`Codex TOML inline table 存在重复键: ${keyParts.join('.')}`);
    keys.add(key);
    if (key === 'authorization' && authorization !== undefined) {
      next.push(`${rawKey} = ${tomlString(authorization)}`);
      found = true;
    } else {
      const value = entry.slice(equals + 1).trim();
      if (value.startsWith('{')) {
        if (value[value.length - 1] !== '}' || findTomlInlineTableEnd(value, 0) !== value.length) {
          throw new Error('Codex TOML 嵌套 inline table 之后存在无法安全解析的内容');
        }
        const nested = updateInlineHttpHeaders(value.slice(1, -1), undefined);
        next.push(`${rawKey} = {${nested ? ` ${nested} ` : ''}}`);
      } else next.push(entry);
    }
  }
  if (!found && authorization !== undefined) next.push(`Authorization = ${tomlString(authorization)}`);
  return next.join(', ');
}

/** 从 `{` 开始找到配平的 `}` 之后的位置（跨行、跳过字符串与注释）。 */
function findTomlInlineTableEnd(text: string, start: number): number {
  let depth = 0;
  let index = start;
  while (index < text.length) {
    const ch = text[index]!;
    if (ch === '#') {
      const newline = text.indexOf('\n', index);
      index = newline < 0 ? text.length : newline + 1;
      continue;
    }
    if (ch === '"') {
      if (text.startsWith('"""', index)) {
        const close = findTomlMultilineClose(text, index + 3, '"""');
        if (close < 0) throw new Error('Codex TOML inline table 内字符串未闭合');
        index = close;
        continue;
      }
      index = skipTomlBasicString(text, index);
      continue;
    }
    if (ch === "'") {
      if (text.startsWith("'''", index)) {
        const close = findTomlMultilineClose(text, index + 3, "'''");
        if (close < 0) throw new Error('Codex TOML inline table 内字符串未闭合');
        index = close;
        continue;
      }
      index = skipTomlLiteralString(text, index);
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return index + 1;
      if (depth < 0) break;
    }
    index += 1;
  }
  throw new Error('Codex TOML http_headers inline table 花括号不配对');
}

function replaceInlineHttpHeadersTable(text: string, assignment: TomlAssignmentInfo, authorization: string, lineEndOffset: number): string {
  const start = lineEndOffset + assignment.valueStart;
  if (text[start] !== '{') throw new Error('Codex TOML http_headers 不是 inline table，无法安全替换');
  const end = findTomlInlineTableEnd(text, start);
  const lineEnd = text.indexOf('\n', lineEndOffset);
  const tail = text.slice(end, lineEnd < 0 ? text.length : lineEnd).trim();
  if (tail !== '' && !tail.startsWith('#')) throw new Error('Codex TOML http_headers inline table 之后存在无法安全解析的内容');
  const inner = text.slice(start + 1, end - 1);
  return `${text.slice(0, start)}{ ${updateInlineHttpHeaders(inner, authorization)} }${text.slice(end)}`;
}

/**
 * 只有落在 mcp_servers / mcp_servers.dreammate-node 子树里的数组表才会改变目标配置的
 * 结构语义（TOML 不允许同名表在表与数组表之间混用），必须 fail-closed 拒绝写入。
 * 其他数组表（如 [[skills.config]]）与目标无关，原样保留即可。
 */
function conflictsWithDreammateArrayTable(path: readonly string[]): boolean {
  if (path[0] !== 'mcp_servers') return false;
  if (path.length === 1) return true;
  return path[1] === 'dreammate-node';
}

/** 写入前自检：确认目标 section 的 http_headers 只有一种合法形态且 Authorization 已就位。 */
function assertSafeCodexConfig(nextText: string, authorization: string): void {
  const analysis = analyzeToml(nextText);
  if (analysis.errors.length > 0) throw new Error(`Codex TOML 写入自检失败: ${analysis.errors.join('; ')}`);
  const conflictingArrayTable = analysis.records.find(record =>
    record.arrayTable === true && conflictsWithDreammateArrayTable(record.path ?? []));
  if (conflictingArrayTable) {
    throw new Error(`Codex TOML 写入自检失败: 数组表 [[${conflictingArrayTable.path!.join('.')}]] 与 mcp_servers 冲突，拒绝破坏数组表语义`);
  }
  const mains = analysis.sections.filter(section => !section.arrayTable && samePath(section.path, ['mcp_servers', 'dreammate-node']));
  if (mains.length !== 1) throw new Error('Codex TOML 写入自检失败: 目标 section 数量异常');
  const main = mains[0]!;
  const assignments = tomlAssignmentsInRange(analysis, main.headerIndex + 1, main.end);
  if (assignments.filter(item => item.key === 'url').length > 1) {
    throw new Error('Codex TOML 写入自检失败: 目标 section 存在重复的 url 键');
  }
  const plain = assignments.filter(item => item.key === 'http_headers');
  const dotted = assignments.filter(item => item.key.startsWith('http_headers.'));
  const subs = analysis.sections.filter(section => !section.arrayTable && samePath(section.path, ['mcp_servers', 'dreammate-node', 'http_headers']));
  if (plain.length + subs.length + (dotted.length > 0 ? 1 : 0) !== 1) {
    throw new Error('Codex TOML 写入自检失败: http_headers 定义缺失或重复');
  }
  if (dotted.filter(item => item.key === 'http_headers.authorization').length > 1) {
    throw new Error('Codex TOML 写入自检失败: 存在重复的 http_headers.Authorization 键');
  }
  if (plain.length === 1) {
    const block = analysis.lines.slice(main.headerIndex + 1, main.end).join('\n');
    const inline = /(?:^|\n)[ \t]*http_headers[ \t]*=[ \t]*/g;
    const match = inline.exec(block);
    if (!match) throw new Error('Codex TOML 写入自检失败: 无法定位 http_headers inline table');
    const start = match.index + match[0].length;
    if (block[start] !== '{') throw new Error('Codex TOML 写入自检失败: http_headers 不是 inline table');
    const end = findTomlInlineTableEnd(block, start);
    const inner = block.slice(start + 1, end - 1);
    const parsed = splitTopLevelCommas(inner).map(part => part.trim());
    const keys = new Set<string>();
    for (const item of parsed) {
      if (!item) throw new Error('Codex TOML 写入自检失败: inline table 含空条目');
      const eq = findTopLevelEquals(item);
      const path = eq > 0 ? parseTomlKeyPath(item.slice(0, eq).trim()) : undefined;
      if (!path) throw new Error('Codex TOML 写入自检失败: inline table 键不合法');
      const key = path.join('.').toLowerCase();
      if (keys.has(key)) throw new Error(`Codex TOML 写入自检失败: inline table 重复键 ${path.join('.')}`);
      keys.add(key);
      const value = item.slice(eq + 1).trim();
      if (value.startsWith('{')) {
        if (value[value.length - 1] !== '}' || findTomlInlineTableEnd(value, 0) !== value.length) {
          throw new Error('Codex TOML 写入自检失败: 嵌套 inline table 结构非法');
        }
        updateInlineHttpHeaders(value.slice(1, -1), undefined);
      }
    }
  }
  const blockLines = [...analysis.lines.slice(main.headerIndex, main.end)];
  for (const sub of subs) blockLines.push(...analysis.lines.slice(sub.headerIndex, sub.end));
  const block = blockLines.join('\n');
  if (!block.includes(tomlString(authorization))) {
    throw new Error('Codex TOML 写入自检失败: Authorization 未写入');
  }
}

/** 在无换行结尾的文本末尾插入新行时，先补 '\n'，避免新行与上一行粘连。 */
function insertionNewline(text: string, position: number): string {
  return position >= text.length && text.length > 0 && !text.endsWith('\n') ? '\n' : '';
}

/**
 * 把 `[mcp_servers.dreammate-node]` 的 `http_headers.Authorization` 写成给定 Bearer 值。
 * 支持 inline table / 子表 / 点号键三种常见 TOML 结构；词法级扫描避免误改多行字符串里的
 * 伪 section；保留行尾注释与同行其他 header；无法安全解析时 fail-closed 抛错。
 */
export function upsertCodexDreammateConfig(text: string, url: string, token: string): string {
  const normalized = text.replace(/\r\n/g, '\n');
  const authorization = `Bearer ${token}`;
  const initial = analyzeToml(normalized);
  if (initial.errors.length > 0) throw new Error(`Codex TOML 解析失败: ${initial.errors.join('; ')}`);
  const conflictingArrayTable = initial.records.find(record =>
    record.arrayTable === true && conflictsWithDreammateArrayTable(record.path ?? []));
  if (conflictingArrayTable) {
    throw new Error(`Codex TOML 含与 mcp_servers 冲突的数组表 [[${conflictingArrayTable.path!.join('.')}]]，无法安全改写，拒绝写入`);
  }

  const mainSections = initial.sections.filter(section => !section.arrayTable && samePath(section.path, ['mcp_servers', 'dreammate-node']));
  if (mainSections.length > 1) throw new Error('Codex TOML 存在多个 [mcp_servers.dreammate-node] 节，无法安全定位');
  if (mainSections.length === 0) {
    let prefix = normalized;
    if (prefix.length > 0 && !prefix.endsWith('\n')) prefix += '\n';
    if (prefix.length > 0 && !prefix.endsWith('\n\n')) prefix += '\n';
    const nextText = `${prefix}[mcp_servers.dreammate-node]\nurl = ${tomlString(url)}\nhttp_headers = { Authorization = ${tomlString(authorization)} }\n`;
    assertSafeCodexConfig(nextText, authorization);
    return nextText;
  }

  const lines = initial.lines;

  // 1) url：保留原行重写值；没有就插在节标题后。
  let analysis = analyzeToml(lines.join('\n'));
  let main = analysis.sections.filter(section => !section.arrayTable && samePath(section.path, ['mcp_servers', 'dreammate-node']))[0]!;
  let assignments = tomlAssignmentsInRange(analysis, main.headerIndex + 1, main.end);
  const urlAssignment = assignments.find(item => item.key === 'url');
  if (urlAssignment) {
    const line = lines[urlAssignment.lineIndex]!;
    lines[urlAssignment.lineIndex] = line.slice(0, urlAssignment.valueStart) + tomlString(url) + line.slice(urlAssignment.valueEnd);
  }
  else lines.splice(main.headerIndex + 1, 0, `url = ${tomlString(url)}`);

  analysis = analyzeToml(lines.join('\n'));
  main = analysis.sections.filter(section => !section.arrayTable && samePath(section.path, ['mcp_servers', 'dreammate-node']))[0]!;
  assignments = tomlAssignmentsInRange(analysis, main.headerIndex + 1, main.end);
  const subs = analysis.sections.filter(section => !section.arrayTable && samePath(section.path, ['mcp_servers', 'dreammate-node', 'http_headers']));
  const inlineAssignments = assignments.filter(item => item.key === 'http_headers');
  const dottedAssignments = assignments.filter(item => item.key.startsWith('http_headers.'));

  if (assignments.filter(item => item.key === 'url').length > 1) {
    throw new Error('Codex TOML 存在重复的 url 键，拒绝写入');
  }
  if (inlineAssignments.length > 1) throw new Error('Codex TOML 存在重复的 http_headers 键，拒绝写入');
  if (subs.length > 1) throw new Error('Codex TOML 存在多个 [mcp_servers.dreammate-node.http_headers] 子表，拒绝写入');
  const forms = (inlineAssignments.length > 0 ? 1 : 0) + (subs.length > 0 ? 1 : 0) + (dottedAssignments.length > 0 ? 1 : 0);
  if (forms > 1) throw new Error('Codex TOML 的 http_headers 存在冲突定义（inline/子表/点号键并存），拒绝写入');
  if (dottedAssignments.filter(item => item.key === 'http_headers.authorization').length > 1) {
    throw new Error('Codex TOML 存在重复的 http_headers.Authorization 键，拒绝写入');
  }

  let nextText: string | undefined;
  const initialText = lines.join('\n');
  const offsets = new Map<number, number>();
  let offset = 0;
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    offsets.set(lineIndex, offset);
    offset += lines[lineIndex]!.length + 1;
  }
  if (subs.length === 1) {
    const sub = subs[0]!;
    const subAssignments = tomlAssignmentsInRange(analysis, sub.headerIndex + 1, sub.end);
    const authAssignments = subAssignments.filter(item => item.key === 'authorization');
    if (authAssignments.length > 1) throw new Error('Codex TOML 子表存在重复的 Authorization 键，拒绝写入');
    if (authAssignments.length === 1) {
      const auth = authAssignments[0]!;
      const start = offsets.get(auth.lineIndex)!;
      nextText = `${initialText.slice(0, start + auth.valueStart)}${tomlString(authorization)}${initialText.slice(start + auth.valueEnd)}`;
    } else {
      const insertAt = offsets.get(sub.headerIndex + 1) ?? initialText.length;
      nextText = `${initialText.slice(0, insertAt)}${insertionNewline(initialText, insertAt)}Authorization = ${tomlString(authorization)}\n${initialText.slice(insertAt)}`;
    }
  } else if (inlineAssignments.length === 1) {
    const inline = inlineAssignments[0]!;
    nextText = replaceInlineHttpHeadersTable(initialText, inline, authorization, offsets.get(inline.lineIndex)!);
  } else if (dottedAssignments.length > 0) {
    const authAssignment = dottedAssignments.find(item => item.key === 'http_headers.authorization');
    if (authAssignment) {
      const start = offsets.get(authAssignment.lineIndex)!;
      nextText = `${initialText.slice(0, start + authAssignment.valueStart)}${tomlString(authorization)}${initialText.slice(start + authAssignment.valueEnd)}`;
    } else {
      const last = dottedAssignments.reduce((left, right) => right.lineIndex > left.lineIndex ? right : left);
      const insertAt = offsets.get(last.lineIndex + 1) ?? initialText.length;
      nextText = `${initialText.slice(0, insertAt)}${insertionNewline(initialText, insertAt)}${last.indent}http_headers.Authorization = ${tomlString(authorization)}\n${initialText.slice(insertAt)}`;
    }
  } else {
    // 没有 http_headers：插入到本节最后一行有效内容之后。
    let insertAt = main.end;
    while (insertAt - 1 > main.headerIndex && lines[insertAt - 1]!.trim() === '') insertAt -= 1;
    const pos = offsets.get(insertAt) ?? initialText.length;
    nextText = `${initialText.slice(0, pos)}${insertionNewline(initialText, pos)}http_headers = { Authorization = ${tomlString(authorization)} }\n${initialText.slice(pos)}`;
  }

  if (nextText === undefined) nextText = lines.join('\n');
  assertSafeCodexConfig(nextText, authorization);
  return nextText;
}

// --- S4：JSON 配置精准文本范围写回（保留无关字段与大整数字面量） ---------------------

function skipJsonWhitespace(text: string, index: number): number {
  let cursor = index;
  while (cursor < text.length && (text[cursor] === ' ' || text[cursor] === '\t' || text[cursor] === '\n' || text[cursor] === '\r')) cursor += 1;
  return cursor;
}

/** text[index] 是 `"`，返回闭合引号之后的位置。 */
function skipJsonString(text: string, index: number): number {
  let cursor = index + 1;
  while (cursor < text.length) {
    const ch = text[cursor]!;
    if (ch === '\\') { cursor += 2; continue; }
    if (ch === '"') return cursor + 1;
    cursor += 1;
  }
  throw new Error('JSON 字符串未闭合');
}

interface JsonMemberSpan {
  key: string;
  keyStart: number;
  valueStart: number;
  valueEnd: number;
}

interface JsonObjectScan {
  members: JsonMemberSpan[];
  closeIndex: number;
}

/** 扫描一个 JSON object（text[openIndex] === '{'），返回顶层成员与闭合 `}` 的下标。 */
function scanJsonObject(text: string, openIndex: number): JsonObjectScan {
  if (text[openIndex] !== '{') throw new Error('JSON object 起点不是 {');
  const members: JsonMemberSpan[] = [];
  let index = openIndex + 1;
  while (true) {
    index = skipJsonWhitespace(text, index);
    if (text[index] === '}') return { members, closeIndex: index };
    if (text[index] !== '"') throw new Error('JSON object 属性名必须是字符串');
    const keyStart = index;
    const keyEnd = skipJsonString(text, index);
    let key: string;
    try { key = JSON.parse(text.slice(keyStart, keyEnd)) as string; } catch { throw new Error('JSON object 属性名无法解析'); }
    index = skipJsonWhitespace(text, keyEnd);
    if (text[index] !== ':') throw new Error('JSON object 属性名后缺少冒号');
    index = skipJsonWhitespace(text, index + 1);
    const valueStart = index;
    index = skipJsonValue(text, index);
    members.push({ key, keyStart, valueStart, valueEnd: index });
    index = skipJsonWhitespace(text, index);
    if (text[index] === ',') { index += 1; continue; }
    if (text[index] === '}') return { members, closeIndex: index };
    throw new Error('JSON object 成员分隔符异常');
  }
}

function skipJsonValue(text: string, index: number): number {
  const ch = text[index];
  if (ch === '"') return skipJsonString(text, index);
  if (ch === '{') return scanJsonObject(text, index).closeIndex + 1;
  if (ch === '[') {
    let cursor = index + 1;
    while (true) {
      cursor = skipJsonWhitespace(text, cursor);
      if (text[cursor] === ']') return cursor + 1;
      cursor = skipJsonValue(text, cursor);
      cursor = skipJsonWhitespace(text, cursor);
      if (text[cursor] === ',') { cursor += 1; continue; }
      if (text[cursor] === ']') return cursor + 1;
      throw new Error('JSON array 分隔符异常');
    }
  }
  let cursor = index;
  while (cursor < text.length && ![' ', '\t', '\n', '\r', ',', '}', ']'].includes(text[cursor]!)) cursor += 1;
  if (cursor === index) throw new Error('JSON 值缺失');
  return cursor;
}

function findJsonMember(scan: JsonObjectScan, key: string): JsonMemberSpan | undefined {
  const hits = scan.members.filter(member => member.key === key);
  if (hits.length > 1) throw new Error(`JSON 存在重复键 ${key}，无法安全定位`);
  return hits[0];
}

/** 在 object 闭合 `}` 前插入一个成员（保持原文本其余字节不变）。 */
function insertJsonMember(text: string, openIndex: number, closeIndex: number, key: string, valueText: string): string {
  const beforeClose = text.slice(openIndex + 1, closeIndex);
  if (beforeClose.trim() === '') {
    return `${text.slice(0, openIndex + 1)}\n  ${JSON.stringify(key)}: ${valueText}\n${text.slice(closeIndex)}`;
  }
  let insertAt = closeIndex;
  while (insertAt > openIndex + 1 && /\s/.test(text[insertAt - 1]!)) insertAt -= 1;
  return `${text.slice(0, insertAt)},\n  ${JSON.stringify(key)}: ${valueText}${text.slice(insertAt)}`;
}

/** 更新 JSON 客户端配置的 mcpServers["dreammate-node"]（保留其他条目与无关字段的原始字节）。 */
export function upsertJsonDreammateNode(
  originalText: string | undefined,
  options: { url: string; token: string; type?: string },
): string {
  const base = originalText ?? '';
  let root: Record<string, unknown> = {};
  if (base.trim()) {
    let parsed: unknown;
    try { parsed = JSON.parse(base); } catch { throw new Error('客户端配置不是有效 JSON'); }
    if (!isRecord(parsed)) throw new Error('客户端配置根必须是 JSON 对象');
    root = parsed as Record<string, unknown>;
  }

  const serversValue = root.mcpServers;
  if (serversValue !== undefined && !isRecord(serversValue)) throw new Error('mcpServers 必须是 JSON 对象');
  const servers = isRecord(serversValue) ? serversValue : {};
  const previous = isRecord(servers['dreammate-node']) ? servers['dreammate-node'] as Record<string, unknown> : {};
  const entry: Record<string, unknown> = { ...previous };
  if (options.type !== undefined) entry.type = options.type;
  entry.url = options.url;
  const headers = isRecord(entry.headers) ? { ...entry.headers } : {};
  headers.Authorization = `Bearer ${options.token}`;
  entry.headers = headers;

  if (!base.trim()) {
    return `${JSON.stringify({ mcpServers: { 'dreammate-node': entry } }, null, 2)}\n`;
  }

  const rootStart = skipJsonWhitespace(base, 0);
  if (base[rootStart] !== '{') throw new Error('客户端配置根必须是 JSON 对象');
  const rootScan = scanJsonObject(base, rootStart);
  const entryJson = JSON.stringify(entry);

  // 已有条目同样原地编辑，不能把该条目内的 bigint 等字段经 JSON.parse 舍入后再写回。
  if (base.slice(skipJsonWhitespace(base, rootScan.closeIndex + 1)).trim() !== '') {
    throw new Error('客户端配置文件包含多余内容');
  }
  const serversMember = findJsonMember(rootScan, 'mcpServers');
  if (!serversMember) {
    if (base.trim() === '{}') return `${JSON.stringify({ mcpServers: { 'dreammate-node': entry } }, null, 2)}\n`;
    const serversText = JSON.stringify({ 'dreammate-node': entry });
    const nextText = insertJsonMember(base, rootStart, rootScan.closeIndex, 'mcpServers', serversText);
    return finishJsonWrite(nextText, options);
  }
  if (base[serversMember.valueStart] !== '{') throw new Error('mcpServers 必须是 JSON 对象');
  const serversScan = scanJsonObject(base, serversMember.valueStart);
  const entryMember = findJsonMember(serversScan, 'dreammate-node');
  if (!entryMember) {
    // insertJsonMember 插入 valueText 原样；这里 valueText 必须是条目对象本身。
    const nextText = insertJsonMember(base, serversMember.valueStart, serversScan.closeIndex, 'dreammate-node', entryJson);
    return finishJsonWrite(nextText, options);
  }
  const entryText = base.slice(entryMember.valueStart, entryMember.valueEnd);
  if (entryText !== 'null' && !isRecord(JSON.parse(entryText))) {
    throw new Error('dreammate-node 条目必须是 JSON 对象或 null');
  }
  if (entryText === 'null') {
    return finishJsonWrite(`${base.slice(0, entryMember.valueStart)}${entryJson}${base.slice(entryMember.valueEnd)}`, options);
  }
  const entryScan = scanJsonObject(base, entryMember.valueStart);
  const authorization = `Bearer ${options.token}`;
  type JsonPatch = { key: string; valueStart: number; valueEnd: number; replacement: string };
  const patches: JsonPatch[] = [];
  // 精准替换既有成员的值：只动该值所在字节，绝不整体重序列化目标条目（保住其内的大整数字面量）。
  if (options.type !== undefined) {
    const typeMember = findJsonMember(entryScan, 'type');
    if (typeMember) {
      patches.push({ key: 'type', valueStart: typeMember.valueStart, valueEnd: typeMember.valueEnd, replacement: JSON.stringify(options.type) });
    }
  }
  const urlMember = findJsonMember(entryScan, 'url');
  if (urlMember) {
    patches.push({ key: 'url', valueStart: urlMember.valueStart, valueEnd: urlMember.valueEnd, replacement: JSON.stringify(options.url) });
  }
  const headersMember = findJsonMember(entryScan, 'headers');
  if (headersMember) {
    if (base[headersMember.valueStart] !== '{') throw new Error('dreammate-node.headers 必须是 JSON 对象');
    const headersScan = scanJsonObject(base, headersMember.valueStart);
    const authMember = findJsonMember(headersScan, 'Authorization');
    if (authMember) {
      patches.push({ key: 'headers.Authorization', valueStart: authMember.valueStart, valueEnd: authMember.valueEnd, replacement: JSON.stringify(authorization) });
    } else {
      const existingHeadersText = base.slice(headersMember.valueStart, headersMember.valueEnd);
      const existingHeaders = JSON.parse(existingHeadersText) as Record<string, unknown>;
      const headersText = JSON.stringify({ ...existingHeaders, Authorization: authorization });
      patches.push({ key: 'headers', valueStart: headersMember.valueStart, valueEnd: headersMember.valueEnd, replacement: headersText });
    }
  }
  // 区间均基于原始文本，倒序应用避免偏移。
  patches.sort((left, right) => right.valueStart - left.valueStart);
  let nextText = base;
  for (const patch of patches) {
    nextText = `${nextText.slice(0, patch.valueStart)}${patch.replacement}${nextText.slice(patch.valueEnd)}`;
  }
  const insertions: string[] = [];
  if (!headersMember) insertions.push(`${JSON.stringify('headers')}: ${JSON.stringify({ Authorization: authorization })}`);
  if (!urlMember) insertions.push(`${JSON.stringify('url')}: ${JSON.stringify(options.url)}`);
  if (options.type !== undefined && !findJsonMember(entryScan, 'type')) insertions.push(`${JSON.stringify('type')}: ${JSON.stringify(options.type)}`);
  // 补插必须基于最新文本重新扫描条目闭合位置（既有 patches 可能改变长度与位置）。
  if (insertions.length > 0) {
    const rootNow = scanJsonObject(nextText, skipJsonWhitespace(nextText, 0));
    const serversNow = findJsonMember(rootNow, 'mcpServers');
    const serversObjNow = scanJsonObject(nextText, serversNow!.valueStart);
    const entryNow = findJsonMember(serversObjNow, 'dreammate-node');
    const entryObjNow = scanJsonObject(nextText, entryNow!.valueStart);
    nextText = insertJsonMembers(nextText, entryNow!.valueStart, entryObjNow.closeIndex, insertions);
  }
  return finishJsonWrite(nextText, options);
}

/** 在对象闭合 `}` 前追加成员（只改目标对象，不动原对象之外与内部的无关字节）。 */
function insertJsonMembers(text: string, openIndex: number, closeIndex: number, members: readonly string[]): string {
  if (members.length === 0) return text;
  const beforeClose = text.slice(openIndex + 1, closeIndex);
  if (beforeClose.trim() === '') {
    const body = members.join(', ');
    return `${text.slice(0, openIndex + 1)} ${body} ${text.slice(closeIndex)}`;
  }
  // 在已有成员后追加：成员前插入逗号，留出原闭合前的空白。绝不能在 `}` 与已有成员之间加逗号。
  const leading = /^\s*/.exec(beforeClose)![0];
  const body = beforeClose.trimEnd();
  return `${text.slice(0, openIndex + 1)}${leading}${body}, ${members.join(', ')}${leading}${text.slice(closeIndex)}`;
}

function finishJsonWrite(nextText: string, options: { url: string; token: string; type?: string }): string {
  // 写入前 JSON.parse 二次验真；同时确认目标对象没有扫描器未发现的重复键。
  let reparsed: unknown;
  try { reparsed = JSON.parse(nextText); } catch { throw new Error('JSON 写回自检失败: 结果不是合法 JSON'); }
  if (!isRecord(reparsed) || !isRecord(reparsed.mcpServers) || !isRecord(reparsed.mcpServers['dreammate-node'])) {
    throw new Error('JSON 写回自检失败: mcpServers["dreammate-node"] 缺失');
  }
  const root = scanJsonObject(nextText, skipJsonWhitespace(nextText, 0));
  const servers = findJsonMember(root, 'mcpServers');
  if (!servers || nextText[servers.valueStart] !== '{') throw new Error('JSON 写回自检失败: mcpServers 缺失');
  const entry = findJsonMember(scanJsonObject(nextText, servers.valueStart), 'dreammate-node');
  if (!entry || nextText[entry.valueStart] !== '{') throw new Error('JSON 写回自检失败: dreammate-node 缺失');
  const entryScan = scanJsonObject(nextText, entry.valueStart);
  const headers = findJsonMember(entryScan, 'headers');
  if (!headers || nextText[headers.valueStart] !== '{') throw new Error('JSON 写回自检失败: headers 缺失');
  findJsonMember(scanJsonObject(nextText, headers.valueStart), 'Authorization');
  const check = reparsed.mcpServers['dreammate-node'] as Record<string, unknown>;
  if (check.url !== options.url || !isRecord(check.headers) || check.headers.Authorization !== `Bearer ${options.token}`) {
    throw new Error('JSON 写回自检失败: dreammate-node 条目内容不符');
  }
  if (options.type !== undefined && check.type !== options.type) {
    throw new Error('JSON 写回自检失败: dreammate-node.type 内容不符');
  }
  return nextText;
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

function localClientTokenPath(authDir: string, clientId: string): string {
  return path.join(authDir, 'clients', `${clientId}.token`);
}

function readLocalClientToken(authDir: string, clientId: string): string | undefined {
  try {
    const value = fs.readFileSync(localClientTokenPath(authDir, clientId), 'utf8').trim();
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

interface SyncClientTarget {
  spec: SyncClientSpec;
  configPath: string;
  detected: boolean;
}

interface SyncClientPreflight extends SyncClientTarget {
  original?: string;
}

const SYNC_PREFLIGHT_TOKEN = 'dmc_preflight_placeholder_0000000000000000000000';

function buildClientConfigText(spec: SyncClientSpec, original: string | undefined, mcpUrl: string, token: string): string {
  return spec.json
    ? upsertJsonDreammateNode(original, { url: mcpUrl, token, ...(spec.forceHttpType ? { type: 'http' } : {}) })
    : upsertCodexDreammateConfig(original ?? '', mcpUrl, token);
}

/** 预检可写性：已存在文件本身可写，且最近的已存在父目录可写（原子写要在这里建临时文件）。 */
function ensureSyncTargetWritable(configPath: string): void {
  if (fs.existsSync(configPath)) {
    fs.accessSync(configPath, fs.constants.R_OK | fs.constants.W_OK);
  }
  let directory = path.dirname(configPath);
  while (!fs.existsSync(directory)) {
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  fs.accessSync(directory, fs.constants.W_OK);
}

/**
 * 阶段 1 预检：只读配置文件 + 纯函数试改写（占位 token），不写任何文件、不调用 :36910。
 * 任一目标失败都必须在签发/轮换任何 Token 之前中止。
 */
function preflightSyncTarget(target: SyncClientTarget, mcpUrl: string): SyncClientPreflight {
  const original = target.detected ? fs.readFileSync(target.configPath, 'utf8') : undefined;
  // 语法合法 + 可安全定位更新点：占位 token 走一遍同一纯函数（抛错即预检失败）。
  buildClientConfigText(target.spec, original, mcpUrl, SYNC_PREFLIGHT_TOKEN);
  ensureSyncTargetWritable(target.configPath);
  return { ...target, original };
}

async function revokeTokenBestEffort(context: AuthControlContext, jti: string, reason: string): Promise<void> {
  try {
    await controlFetch(context, 'DELETE', `/auth/tokens/${encodeURIComponent(jti)}`, { reason });
  } catch { /* 清理失败不掩盖原始错误 */ }
}

/**
 * `--rotate`（或本地无明文但已有活跃记录）时的安全轮换：
 *   1) 先向 :36910 签发一枚全新 dmc_（复制旧记录的 claims/scope）；
 *   2) 先原子写本地 0600 token 文件，再写 .bak + 原子写新配置；
 *   3) 只有新配置原子落盘成功后才吊销旧 dmc_；
 * 若写配置失败：吊销刚签的新 Token，旧 Token 完好无损（绝不断供）。
 */
async function replaceActiveClientToken(
  context: AuthControlContext,
  target: SyncClientPreflight,
  mcpUrl: string,
  oldRecord: TokenRecord,
  requestedRotation: boolean,
  localToken: string | undefined,
): Promise<SyncClientOutcome> {
  const { spec, configPath, detected, original } = target;

  const claims: Record<string, unknown> = { ...oldRecord.claims };
  delete claims.jti;
  delete claims.tokenType;
  const body: Record<string, unknown> = { tokenType: 'client', claims, scope: oldRecord.scope };
  if (oldRecord.label !== undefined && oldRecord.label !== null) body.label = oldRecord.label;
  if (oldRecord.expires_at !== null && oldRecord.expires_at !== undefined) {
    const createdMs = Date.parse(oldRecord.created_at);
    const expiresMs = Date.parse(oldRecord.expires_at);
    if (!Number.isFinite(createdMs) || !Number.isFinite(expiresMs) || expiresMs <= createdMs) {
      throw new Error('旧 Token 的 created_at / expires_at 不合法，拒绝将限时 Token 改签或改为永不过期');
    }
    // 限时记录按剩余 TTL 续用，不超过原生命周期和控制面上限；不静默变为永不过期。
    const nowMs = Date.now();
    if (expiresMs <= nowMs) throw new Error('旧 Token 已过期，拒绝将限时 Token 改签或改为永不过期');
    const remainingSec = Math.floor((expiresMs - nowMs) / 1000);
    // 不足一分钟的限时凭据沿用剩余秒数（至少 1 秒），绝不回到完整生命周期造成提权。
    body.ttlSec = Math.min(LONG_LIVED_TOKEN_MAX_TTL_SEC,
      expiresMs - nowMs < 60_000 ? Math.max(1, remainingSec) : Math.max(60, remainingSec));
  }
  const issued = await controlFetch(context, 'POST', '/auth/tokens', body) as { token: string; jti: string; token_hint: string; expires_at?: string | null };
  if (!issued || typeof issued.token !== 'string' || !issued.token) throw new Error('控制面未返回 Token');
  if (oldRecord.expires_at !== null && oldRecord.expires_at !== undefined && issued.expires_at === null) {
    await revokeTokenBestEffort(context, issued.jti, 'sync-clients: 限时 Token 未保留有效期，回滚新 Token');
    throw new Error('控制面签发的替换 Token 缺少有效期，已吊销新 Token（旧 Token 保持有效）');
  }

  const tokenFile = localClientTokenPath(context.authDir, spec.clientId);
  const restoreLocal = (): void => {
    if (localToken === undefined) fs.rmSync(tokenFile, { force: true });
    else writeFileAtomic(tokenFile, `${localToken}\n`, 0o600);
  };

  let nextText: string;
  try {
    nextText = buildClientConfigText(spec, original, mcpUrl, issued.token);
  } catch (error) {
    if (localToken !== undefined) writeFileAtomic(tokenFile, `${localToken}\n`, 0o600);
    await revokeTokenBestEffort(context, issued.jti, 'sync-clients: 新配置生成失败，回滚新 Token');
    throw error;
  }

  try {
    writeFileAtomic(tokenFile, `${issued.token}\n`, 0o600);
  } catch (error) {
    await revokeTokenBestEffort(context, issued.jti, 'sync-clients: 写本地 Token 失败，回滚新 Token');
    throw new Error(`写本地 Token 失败，已吊销新 Token（旧配置与旧 Token 保持有效）: ${error instanceof Error ? error.message : String(error)}`);
  }

  let backup: { backupPath?: string } = {};
  try {
    backup = writeConfigWithBackup(configPath, nextText);
  } catch (error) {
    let restoreError: unknown;
    try { restoreLocal(); } catch (restoreFailure) { restoreError = restoreFailure; }
    await revokeTokenBestEffort(context, issued.jti, restoreError === undefined
      ? 'sync-clients: 写配置失败，回滚新 Token'
      : 'sync-clients: 写配置失败且旧 Token 未落盘，回收孤立新 Token');
    if (restoreError !== undefined) {
      throw new Error(`新配置未写入，本地 Token 未能恢复为旧值，已吊销新 Token（旧 Token 仍有效）: 配置失败=${error instanceof Error ? error.message : String(error)}; 恢复失败=${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
    }
    throw new Error(`写配置失败，已回滚本地 Token 并吊销新 Token（旧 Token 保持有效）: ${error instanceof Error ? error.message : String(error)}`);
  }

  try {
    await controlFetch(context, 'DELETE', `/auth/tokens/${encodeURIComponent(oldRecord.jti)}`, {
      reason: 'sync-clients: rotate 新配置已原子落盘，吊销旧 Token',
    });
  } catch (error) {
    return {
      client: spec.name, clientId: spec.clientId, configPath, detected,
      action: detected ? 'updated' : 'created', changed: true, tokenAction: requestedRotation ? 'rotated' : 'issued',
      jti: issued.jti, tokenHint: issued.token_hint, ...backup,
      error: `新配置已生效但旧 Token 吊销失败: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  return {
    client: spec.name, clientId: spec.clientId, configPath, detected,
    action: detected ? 'updated' : 'created', changed: true, tokenAction: requestedRotation ? 'rotated' : 'issued',
    jti: issued.jti, tokenHint: issued.token_hint, ...backup,
  };
}

async function syncOneClient(
  context: AuthControlContext,
  target: SyncClientPreflight,
  mcpUrl: string,
  options: { dryRun: boolean; rotate: boolean },
): Promise<SyncClientOutcome> {
  const { spec, configPath, detected, original } = target;
  const localToken = readLocalClientToken(context.authDir, spec.clientId);
  const listed = await controlFetch(context, 'GET',
    `/auth/tokens?tokenType=client&clientId=${encodeURIComponent(spec.clientId)}&includeRevoked=true`) as { items?: TokenRecord[] };
  const items = Array.isArray(listed?.items) ? listed.items : [];
  const nowMs = Date.now();
  const active = items.filter(record => isActiveRecord(record, nowMs));
  const matched = localToken ? active.find(record => record.token_hash === sha256Hex(localToken)) : undefined;

  if (options.dryRun) {
    let tokenAction: SyncClientOutcome['tokenAction'];
    let jti: string | undefined;
    let tokenHint: string | undefined;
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
    return replaceActiveClientToken(context, target, mcpUrl, matched ?? active[0]!, true, localToken);
  }

  if (!options.rotate && matched) {
    const token = localToken!;
    const nextText = buildClientConfigText(spec, original, mcpUrl, token);
    if (original === nextText) {
      return {
        client: spec.name, clientId: spec.clientId, configPath, detected,
        action: 'unchanged', changed: false, tokenAction: 'reused',
        jti: matched.jti, tokenHint: matched.token_hint,
      };
    }
    const backup = writeConfigWithBackup(configPath, nextText);
    return {
      client: spec.name, clientId: spec.clientId, configPath, detected,
      action: detected ? 'updated' : 'created', changed: true, tokenAction: 'reused',
      jti: matched.jti, tokenHint: matched.token_hint, ...backup,
    };
  }

  if (active.length > 0) {
    // 有活跃记录但本地没有可用明文副本：走同样的安全轮换（先签新、写配置、后吊销旧）。
    return replaceActiveClientToken(context, target, mcpUrl, matched ?? active[0]!, options.rotate, localToken);
  }

  // 新建客户端：签发新 dmc_ → 写 0600 本地 Token → 写 .bak + 原子写新配置。
  // 写配置失败时恢复本地旧值，再 DELETE 刚签出的孤儿 Token（不能留下已落盘但已被吊销的新 Token）。
  const issued = await controlFetch(context, 'POST', '/auth/tokens', {
    tokenType: 'client',
    claims: { clientId: spec.clientId, clientKind: 'local-ide', issuer: 'local-cli' },
    scope: { profile: 'trusted-full' },
    label: `sync-clients:${spec.name}`,
  }) as { token: string; jti: string; token_hint: string };
  if (!issued || typeof issued.token !== 'string' || !issued.token) throw new Error('控制面未返回 Token');

  const nextText = buildClientConfigText(spec, original, mcpUrl, issued.token);
  const tokenFile = localClientTokenPath(context.authDir, spec.clientId);
  const restoreLocal = (): void => {
    if (localToken === undefined) fs.rmSync(tokenFile, { force: true });
    else writeFileAtomic(tokenFile, `${localToken}\n`, 0o600);
  };
  try {
    writeFileAtomic(tokenFile, `${issued.token}\n`, 0o600);
  } catch (error) {
    await revokeTokenBestEffort(context, issued.jti, 'sync-clients: 写本地 Token 失败，自动清理孤儿 Token');
    throw new Error(`写本地 Token 失败，客户端配置未修改，已吊销刚签发的 Token: ${error instanceof Error ? error.message : String(error)}`);
  }
  let backup: { backupPath?: string } = {};
  try {
    backup = writeConfigWithBackup(configPath, nextText);
  } catch (error) {
    let restoreError: unknown;
    try { restoreLocal(); } catch (restoreFailure) { restoreError = restoreFailure; }
    await revokeTokenBestEffort(context, issued.jti, restoreError === undefined
      ? 'sync-clients: 写配置失败，恢复旧本地 Token 并自动回收孤儿 Token'
      : 'sync-clients: 写配置失败且旧本地 Token 未恢复成功，回收孤立新 Token');
    if (restoreError !== undefined) {
      throw new Error(`写配置失败，本地 Token 未能恢复为旧值，已吊销新 Token: 配置失败=${error instanceof Error ? error.message : String(error)}; 恢复失败=${restoreError instanceof Error ? restoreError.message : String(restoreError)}`);
    }
    throw new Error(`写配置失败，已恢复旧本地 Token 并吊销刚签发的 Token: ${error instanceof Error ? error.message : String(error)}`);
  }
  return {
    client: spec.name, clientId: spec.clientId, configPath, detected,
    action: detected ? 'updated' : 'created', changed: true, tokenAction: 'issued',
    jti: issued.jti, tokenHint: issued.token_hint, ...backup,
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

  const targets: SyncClientTarget[] = [];
  for (const spec of SYNC_CLIENT_SPECS) {
    if (requested && !requested.includes(spec.name)) continue;
    const configPath = path.join(home, ...spec.relativePath);
    const detected = fs.existsSync(configPath);
    if (!requested && !detected) continue;
    targets.push({ spec, configPath, detected });
  }

  // ---- 阶段 1：预检（零副作用）--------------------------------------------------
  // 任何目标配置读不了 / 语法不合法 / 无法安全定位更新点 → 立即中止：不签发也不轮换任何 Token。
  const preflights: SyncClientPreflight[] = [];
  const preflightErrors = new Map<string, string>();
  for (const target of targets) {
    try { preflights.push(preflightSyncTarget(target, mcpUrl)); }
    catch (error) { preflightErrors.set(target.spec.name, error instanceof Error ? error.message : String(error)); }
  }
  if (preflightErrors.size > 0) {
    for (const target of targets) {
      outcomes.push({
        client: target.spec.name, clientId: target.spec.clientId, configPath: target.configPath, detected: target.detected,
        action: 'error', changed: false, tokenAction: 'none',
        error: preflightErrors.get(target.spec.name) ?? '预检未通过，已中止（未签发或轮换任何 Token）',
      });
    }
    return { ok: false, dryRun, home, mcpUrl, authDir: context.authDir, changed: 0, clients: outcomes };
  }

  // ---- 阶段 2：提交 ------------------------------------------------------------
  for (const target of preflights) {
    try {
      outcomes.push(await syncOneClient(context, target, mcpUrl, { dryRun, rotate }));
    } catch (error) {
      outcomes.push({
        client: target.spec.name, clientId: target.spec.clientId, configPath: target.configPath, detected: target.detected,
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
