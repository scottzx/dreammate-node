import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { isIP } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { SkillSourceError, type SkillReadResult, type SkillSourceManager } from './manager.js';

export const SKILL_COPY_MARKER = '.dreammate-skill-copy.json';
export const SKILL_COPY_OWNER = '@1agents/skill-manager';

const DEFAULT_NODE_AGENT_PORT = 36908;
const MAX_PACKAGE_FILES = 2_000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;
const DEFAULT_CONCURRENCY = 4;

export interface CopySkillOptions {
  skillId: string;
  revision: string;
  cwd: string;
  node?: string;
  name?: string;
  overwrite?: boolean;
  /** Local SkillSourceManager used when copying from the current node without HTTP. */
  manager?: SkillSourceManager;
  /** Loopback DreamMate Node URL used to resolve remote node names (defaults to http://127.0.0.1:36908). */
  agentUrl?: string;
  pageTimeoutMs?: number;
  totalTimeoutMs?: number;
}

export interface CopySkillResult {
  status: 'copied' | 'updated' | 'up_to_date';
  id: string;
  source_id: string;
  name: string;
  directory_name: string;
  revision: string;
  node: string;
  origin_gateway?: string;
  cwd: string;
  target_dir: string;
  entry: string;
  file_count: number;
  total_bytes: number;
  files: string[];
  marker_file: string;
  execution: {
    performed: false;
    note: string;
  };
}

export class SkillCopyError extends SkillSourceError {
  constructor(
    status: number,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(status, message);
    this.name = 'SkillCopyError';
  }
}

interface ResourceEntry {
  path: string;
  bytes: number;
}

interface FetchedFile {
  path: string;
  buffer: Buffer;
}

interface CopyMarker {
  owner: string;
  version: number;
  skill_id: string;
  source_id: string;
  skill_name: string;
  node: string;
  origin_gateway?: string;
  revision: string;
  local_sha256: string;
  copied_at: string;
}

interface NetworkNodeRecord {
  node_id?: unknown;
  name?: unknown;
  dnsName?: unknown;
  ipv4?: unknown;
  is_self?: unknown;
}

function comparePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

export function isValidSkillResourcePath(resource: string): boolean {
  return Boolean(resource) && resource.length <= 1024
    && !resource.startsWith('/') && !resource.includes('\\') && !resource.includes('\0')
    && !/^[A-Za-z]:/.test(resource)
    && resource.split('/').every(part => Boolean(part) && part !== '.' && part !== '..' && !part.startsWith('.'));
}

export function isValidSkillDirectoryName(name: string): boolean {
  return Boolean(name) && name.length <= 128 && name.trim() === name
    && name !== '.' && name !== '..' && !name.startsWith('.')
    && !/[\\/\0:*?"<>|]/.test(name);
}

export function deriveSkillDirectoryName(skillName: string, skillId: string): string {
  const trimmed = skillName.trim();
  if (isValidSkillDirectoryName(trimmed)) return trimmed;
  const sanitized = trimmed
    .replace(/[\\/:*?"<>|\s\0]+/g, '-')
    .replace(/^\.+/, '')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 128);
  if (isValidSkillDirectoryName(sanitized)) return sanitized;
  return `skill-${createHash('sha256').update(skillId).digest('hex').slice(0, 12)}`;
}

export function resolveCopyWorkspaceCwd(rawCwd?: string): string {
  if (rawCwd === undefined) return path.resolve(process.cwd());
  if (typeof rawCwd !== 'string' || !rawCwd.trim() || rawCwd.length > 4096 || rawCwd.includes('\0')) {
    throw new SkillCopyError(400, 'INVALID_CWD', 'cwd 必须是有效的非空目录路径（绝对路径或 ~/ 开头）');
  }
  const value = rawCwd.trim();
  if (value.startsWith('~') && value !== '~' && !value.startsWith('~/')) {
    throw new SkillCopyError(400, 'INVALID_CWD', 'cwd 只支持 ~ 或 ~/ 形式的用户目录');
  }
  const expanded = value === '~' ? os.homedir()
    : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2))
    : value;
  if (!path.isAbsolute(expanded)) {
    throw new SkillCopyError(400, 'INVALID_CWD', 'cwd 必须是绝对路径或 ~/ 开头');
  }
  const resolved = path.resolve(expanded);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(resolved);
  } catch {
    throw new SkillCopyError(400, 'INVALID_CWD', `工作目录不存在或不可访问: ${resolved}`);
  }
  if (!stat.isDirectory()) {
    throw new SkillCopyError(400, 'INVALID_CWD', `工作目录不是文件夹: ${resolved}`);
  }
  return resolved;
}

function lstatOrUndefined(target: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(target);
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') return undefined;
    throw error;
  }
}

function computeFilesDigest(files: readonly FetchedFile[]): string {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => comparePaths(a.path, b.path));
  for (const file of sorted) {
    hash.update(`${file.path}\0${file.buffer.length}\0`).update(file.buffer);
  }
  return hash.digest('hex');
}

function hashLocalSkillDirectory(directory: string): { digest: string; files: string[]; totalBytes: number } | undefined {
  const files: FetchedFile[] = [];
  let totalBytes = 0;
  const walk = (current: string, relative: string): boolean => {
    const entries = fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => comparePaths(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (entry.isSymbolicLink()) return false;
      const full = path.join(current, entry.name);
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!walk(full, rel)) return false;
      } else if (entry.isFile()) {
        const buffer = fs.readFileSync(full);
        if (buffer.length > MAX_FILE_BYTES) return false;
        totalBytes += buffer.length;
        if (totalBytes > MAX_PACKAGE_BYTES || files.length >= MAX_PACKAGE_FILES) return false;
        files.push({ path: rel, buffer });
      } else {
        return false;
      }
    }
    return true;
  };
  if (!walk(directory, '')) return undefined;
  return {
    digest: computeFilesDigest(files),
    files: files.map(f => f.path).sort(comparePaths),
    totalBytes,
  };
}

function readMarker(directory: string): CopyMarker | undefined {
  const markerPath = path.join(directory, SKILL_COPY_MARKER);
  const stat = lstatOrUndefined(markerPath);
  if (!stat || !stat.isFile() || stat.isSymbolicLink()) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Partial<CopyMarker>;
    if (parsed && parsed.owner === SKILL_COPY_OWNER && parsed.version === 1
      && typeof parsed.skill_id === 'string' && typeof parsed.revision === 'string'
      && typeof parsed.local_sha256 === 'string') {
      return parsed as CopyMarker;
    }
  } catch { /* Corrupted marker is treated as unmanaged. */ }
  return undefined;
}

function decodeResourceContent(content: string, encoding: string): Buffer {
  if (encoding === 'utf8') return Buffer.from(content, 'utf8');
  if (encoding === 'base64') return Buffer.from(content, 'base64');
  throw new SkillCopyError(502, 'INVALID_SKILL_RESPONSE', `技能接口返回了不支持的编码: ${encoding}`);
}

async function fetchJsonWithTimeout(url: URL, timeoutMs: number, outerSignal?: AbortSignal): Promise<{ status: number; ok: boolean; data: Record<string, unknown> }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const signal = outerSignal ? AbortSignal.any([controller.signal, outerSignal]) : controller.signal;
  try {
    const res = await fetch(url, { signal, redirect: 'error' });
    let data: Record<string, unknown> = {};
    try {
      data = await res.json() as Record<string, unknown>;
    } catch {
      data = { error: `技能接口返回了非 JSON 响应 (HTTP ${res.status})` };
    }
    return { status: res.status, ok: res.ok, data };
  } catch (error) {
    if (controller.signal.aborted) {
      throw new SkillCopyError(504, 'COPY_TIMEOUT', `读取远端技能超时（${timeoutMs} ms）`);
    }
    if (outerSignal?.aborted) {
      throw new SkillCopyError(409, 'COPY_ABORTED', '复制技能已中止');
    }
    throw new SkillCopyError(502, 'SKILL_FETCH_FAILED', `无法连接技能网关: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    clearTimeout(timer);
  }
}

async function resolveSkillTarget(
  node: string | undefined,
  manager: SkillSourceManager | undefined,
  agentUrl: string | undefined,
): Promise<{ mode: 'local'; nodeLabel: string } | { mode: 'remote'; gatewayUrl: string; nodeLabel: string }> {
  const localAgent = (agentUrl ?? process.env.DREAMMATE_AGENT_URL ?? `http://127.0.0.1:${DEFAULT_NODE_AGENT_PORT}`).replace(/\/+$/, '');
  if (!node || node === 'localhost' || node === '127.0.0.1') {
    if (manager) return { mode: 'local', nodeLabel: node || 'local' };
    return { mode: 'remote', gatewayUrl: localAgent, nodeLabel: node || 'local' };
  }
  if (node === 'all' || node === '@client') {
    throw new SkillCopyError(400, 'INVALID_ARGUMENT', '复制技能必须指定单个节点，不能使用 all 或 @client');
  }
  if (/^https?:\/\//.test(node)) {
    let parsed: URL;
    try { parsed = new URL(node); } catch {
      throw new SkillCopyError(400, 'INVALID_ARGUMENT', `节点地址无效: ${node}`);
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new SkillCopyError(400, 'INVALID_ARGUMENT', '节点网关 URL 不能包含凭据、查询串或锚点');
    }
    return { mode: 'remote', gatewayUrl: parsed.toString().replace(/\/+$/, ''), nodeLabel: node };
  }
  if (isIP(node)) {
    const host = isIP(node) === 6 ? `[${node}]` : node;
    return { mode: 'remote', gatewayUrl: `http://${host}:${DEFAULT_NODE_AGENT_PORT}`, nodeLabel: node };
  }
  if (node.includes(':')) {
    let parsed: URL;
    try { parsed = new URL(`http://${node}`); } catch {
      throw new SkillCopyError(400, 'INVALID_ARGUMENT', `节点地址无效: ${node}`);
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      throw new SkillCopyError(400, 'INVALID_ARGUMENT', `节点地址无效: ${node}`);
    }
    return { mode: 'remote', gatewayUrl: parsed.origin, nodeLabel: node };
  }

  // Resolve node name or alias through the local DreamMate Node gateway.
  const wanted = node.toLowerCase().replace(/\.$/, '');
  let nodes: NetworkNodeRecord[] = [];
  try {
    const res = await fetch(`${localAgent}/nodes`, { signal: AbortSignal.timeout(3000), redirect: 'error' });
    if (res.ok) {
      const data = await res.json() as { nodes?: unknown };
      if (Array.isArray(data.nodes)) nodes = data.nodes as NetworkNodeRecord[];
    } else {
      await res.body?.cancel();
    }
  } catch { /* Fallback to direct hostname when local /nodes is unavailable. */ }

  const matches = nodes.filter(entry => entry && [entry.node_id, entry.name, entry.dnsName, entry.ipv4]
    .some(alias => typeof alias === 'string' && alias.toLowerCase().replace(/\.$/, '') === wanted));
  if (matches.length > 1) {
    throw new SkillCopyError(409, 'AMBIGUOUS_NODE', `节点名称不唯一: ${node}，请指定 IP 或完整 URL`);
  }
  const matched = matches[0];
  if (matched) {
    if (matched.is_self === true) {
      if (manager) return { mode: 'local', nodeLabel: node };
      return { mode: 'remote', gatewayUrl: localAgent, nodeLabel: node };
    }
    const host = (typeof matched.ipv4 === 'string' && matched.ipv4)
      || (typeof matched.dnsName === 'string' && matched.dnsName)
      || (typeof matched.name === 'string' && matched.name);
    if (host) {
      const formatted = isIP(host) === 6 ? `[${host}]` : host;
      return { mode: 'remote', gatewayUrl: `http://${formatted}:${DEFAULT_NODE_AGENT_PORT}`, nodeLabel: node };
    }
  }
  return { mode: 'remote', gatewayUrl: `http://${node}:${DEFAULT_NODE_AGENT_PORT}`, nodeLabel: node };
}

async function readRemoteSkillFile(
  gatewayUrl: string,
  skillId: string,
  revision: string,
  resource: string | undefined,
  timeoutMs: number,
  outerSignal?: AbortSignal,
): Promise<SkillReadResult> {
  const url = new URL(`${gatewayUrl}/skills/${encodeURIComponent(skillId)}`);
  url.searchParams.set('revision', revision);
  if (resource !== undefined) url.searchParams.set('resource', resource);
  const response = await fetchJsonWithTimeout(url, timeoutMs, outerSignal);
  if (!response.ok) {
    throw new SkillCopyError(
      response.status,
      response.status === 409 ? 'SKILL_REVISION_CHANGED' : 'SKILL_FETCH_FAILED',
      typeof response.data.error === 'string' ? response.data.error : `读取远端技能失败: HTTP ${response.status}`,
      {
        ...response.data,
        http_status: response.status,
        ...(response.status === 409 ? { next_action: '重新检索技能并使用新 revision 复制' } : {}),
      },
    );
  }
  const data = response.data;
  if (data.id !== skillId || data.revision !== revision
    || typeof data.name !== 'string' || !data.name.trim()
    || typeof data.resource !== 'string' || !isValidSkillResourcePath(data.resource)
    || typeof data.content !== 'string'
    || (data.encoding !== 'utf8' && data.encoding !== 'base64')
    || !Array.isArray(data.resources)) {
    throw new SkillCopyError(502, 'INVALID_SKILL_RESPONSE', '远端技能接口返回了无效内容或不同版本');
  }
  return data as unknown as SkillReadResult;
}

async function readLocalSkillFile(
  manager: SkillSourceManager,
  skillId: string,
  revision: string,
  resource: string | undefined,
): Promise<SkillReadResult> {
  try {
    return await manager.read(skillId, revision, resource);
  } catch (error) {
    if (error instanceof SkillSourceError && error.status === 409) {
      throw new SkillCopyError(409, 'SKILL_REVISION_CHANGED', error.message, {
        http_status: 409,
        next_action: '重新检索技能并使用新 revision 复制',
      });
    }
    throw error;
  }
}

function validateResourcesList(raw: unknown, entryPath: string, entryBytes: number): ResourceEntry[] {
  if (!Array.isArray(raw)) {
    throw new SkillCopyError(502, 'INVALID_SKILL_RESPONSE', '技能接口未返回有效的 resources 清单');
  }
  const seen = new Set<string>();
  const entries: ResourceEntry[] = [];
  let totalBytes = 0;
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new SkillCopyError(502, 'INVALID_SKILL_RESPONSE', '技能 resources 项格式无效');
    }
    const record = item as { path?: unknown; bytes?: unknown };
    if (typeof record.path !== 'string' || !isValidSkillResourcePath(record.path)
      || typeof record.bytes !== 'number' || !Number.isSafeInteger(record.bytes) || record.bytes < 0) {
      throw new SkillCopyError(502, 'INVALID_SKILL_RESPONSE', '技能 resources 包含非法路径或大小');
    }
    if (seen.has(record.path)) {
      throw new SkillCopyError(502, 'INVALID_SKILL_RESPONSE', `技能 resources 包含重复路径: ${record.path}`);
    }
    if (record.bytes > MAX_FILE_BYTES) {
      throw new SkillCopyError(413, 'SKILL_TOO_LARGE', `技能文件超过大小限制: ${record.path}`);
    }
    seen.add(record.path);
    totalBytes += record.bytes;
    if (entries.length >= MAX_PACKAGE_FILES || totalBytes > MAX_PACKAGE_BYTES) {
      throw new SkillCopyError(413, 'SKILL_TOO_LARGE', '技能包文件数量或总大小超过限制');
    }
    entries.push({ path: record.path, bytes: record.bytes });
  }
  if (!seen.has(entryPath)) {
    if (entries.length >= MAX_PACKAGE_FILES || totalBytes + entryBytes > MAX_PACKAGE_BYTES) {
      throw new SkillCopyError(413, 'SKILL_TOO_LARGE', '技能包文件数量或总大小超过限制');
    }
    entries.push({ path: entryPath, bytes: entryBytes });
  }
  return entries.sort((a, b) => comparePaths(a.path, b.path));
}

/**
 * Copy a complete versioned skill package into `<cwd>/.agents/skills/<name>/`.
 * Uses the local SkillSourceManager when copying from the current node, or fetches
 * from a remote DreamMate Node gateway when `node` points to another device.
 */
export async function copySkillToWorkspace(options: CopySkillOptions): Promise<CopySkillResult> {
  const {
    skillId,
    revision,
    overwrite = false,
    pageTimeoutMs = 10_000,
    totalTimeoutMs = 60_000,
  } = options;

  if (typeof skillId !== 'string' || !skillId.trim() || skillId.length > 256 || skillId.includes('\0')) {
    throw new SkillCopyError(400, 'INVALID_ARGUMENT', 'skill_id 必须是有效的非空技能 ID（最多 256 字符）');
  }
  if (typeof revision !== 'string' || !/^[a-fA-F0-9]{64}$/.test(revision)) {
    throw new SkillCopyError(400, 'INVALID_ARGUMENT', 'revision 必须是 64 位十六进制 SHA256');
  }
  const normalizedRevision = revision.toLowerCase();
  if (options.name !== undefined && (typeof options.name !== 'string' || !isValidSkillDirectoryName(options.name))) {
    throw new SkillCopyError(400, 'INVALID_ARGUMENT', 'name 必须是合法的单层目录名（不能以 . 开头或包含路径分隔符）');
  }
  if (options.node !== undefined && (typeof options.node !== 'string' || !options.node.trim() || options.node.length > 512 || options.node.includes('\0'))) {
    throw new SkillCopyError(400, 'INVALID_ARGUMENT', 'node 必须是非空节点名称、IP 或网关 URL');
  }
  const resolvedCwd = resolveCopyWorkspaceCwd(options.cwd);
  const target = await resolveSkillTarget(options.node?.trim(), options.manager, options.agentUrl);

  const deadline = performance.now() + totalTimeoutMs;
  const remainingTimeout = () => {
    const left = Math.ceil(deadline - performance.now());
    if (left <= 0) throw new SkillCopyError(504, 'COPY_TIMEOUT', '复制技能超时，未写入目标目录');
    return Math.min(pageTimeoutMs, left);
  };

  const readOne = (resource?: string, signal?: AbortSignal) =>
    target.mode === 'local'
      ? readLocalSkillFile(options.manager!, skillId, normalizedRevision, resource)
      : readRemoteSkillFile(target.gatewayUrl, skillId, normalizedRevision, resource, remainingTimeout(), signal);

  // 1. Read main entry and resource manifest at exact revision.
  const entryPayload = await readOne(undefined);
  if (!isValidSkillResourcePath(entryPayload.resource)) {
    throw new SkillCopyError(502, 'INVALID_SKILL_RESPONSE', '技能入口路径无效');
  }
  const entryBuffer = decodeResourceContent(entryPayload.content, entryPayload.encoding);
  if (entryBuffer.length > MAX_FILE_BYTES) {
    throw new SkillCopyError(413, 'SKILL_TOO_LARGE', `技能主指南超过大小限制: ${entryPayload.resource}`);
  }
  const resourceEntries = validateResourcesList(entryPayload.resources, entryPayload.resource, entryBuffer.length);
  const sourceId = typeof entryPayload.source_id === 'string' ? entryPayload.source_id : '';
  const skillName = entryPayload.name.trim();
  const directoryName = options.name ?? deriveSkillDirectoryName(skillName, skillId);
  const skillsRoot = path.join(resolvedCwd, '.agents', 'skills');
  const destination = path.join(skillsRoot, directoryName);
  const originGateway = target.mode === 'remote' ? target.gatewayUrl : undefined;

  // 2. Check existing destination before downloading remaining resources.
  const existing = lstatOrUndefined(destination);
  let targetAction: 'copied' | 'updated' = 'copied';
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isDirectory()) {
      throw new SkillCopyError(409, 'SKILL_TARGET_CONFLICT', `保留已有非普通目录或符号链接: ${destination}`, { target_dir: destination });
    }
    const marker = readMarker(destination);
    if (marker && marker.skill_id === skillId) {
      const local = hashLocalSkillDirectory(destination);
      const unmodified = Boolean(local && local.digest === marker.local_sha256);
      if (unmodified && marker.revision === normalizedRevision && !overwrite) {
        return {
          status: 'up_to_date',
          id: skillId,
          source_id: sourceId,
          name: skillName,
          directory_name: directoryName,
          revision: normalizedRevision,
          node: target.nodeLabel,
          ...(originGateway ? { origin_gateway: originGateway } : {}),
          cwd: resolvedCwd,
          target_dir: destination,
          entry: entryPayload.resource,
          file_count: local!.files.length,
          total_bytes: local!.totalBytes,
          files: local!.files,
          marker_file: SKILL_COPY_MARKER,
          execution: { performed: false, note: '本地副本已是相同 revision 且未被修改，未重复复制，未执行任何脚本' },
        };
      }
      if (!unmodified && !overwrite) {
        throw new SkillCopyError(
          409,
          'SKILL_TARGET_MODIFIED',
          `目标目录已被本地修改，未覆盖: ${destination}；如需强制替换请传入 overwrite: true 或换用其他 name`,
          { target_dir: destination },
        );
      }
      targetAction = 'updated';
    } else if (!overwrite) {
      throw new SkillCopyError(
        409,
        'SKILL_TARGET_EXISTS',
        `目标目录已存在且非当前技能的受管副本，未覆盖: ${destination}；如需强制替换请传入 overwrite: true 或换用其他 name`,
        { target_dir: destination },
      );
    } else {
      targetAction = 'updated';
    }
  }

  // 3. Read all remaining package resources pinned to the same revision.
  const fetched = new Map<string, Buffer>([[entryPayload.resource, entryBuffer]]);
  let totalBytes = entryBuffer.length;
  const remaining = resourceEntries.filter(item => item.path !== entryPayload.resource);

  if (remaining.length > 0) {
    const controller = new AbortController();
    let cursor = 0;
    const workers = Array.from({ length: Math.min(DEFAULT_CONCURRENCY, remaining.length) }, async () => {
      while (true) {
        const index = cursor++;
        if (index >= remaining.length) return;
        const item = remaining[index]!;
        const payload = await readOne(item.path, controller.signal);
        if (payload.resource !== item.path) {
          throw new SkillCopyError(502, 'INVALID_SKILL_RESPONSE', `资源响应路径不一致: ${item.path}`);
        }
        const buffer = decodeResourceContent(payload.content, payload.encoding);
        if (buffer.length > MAX_FILE_BYTES) {
          throw new SkillCopyError(413, 'SKILL_TOO_LARGE', `技能资源超过大小限制: ${item.path}`);
        }
        totalBytes += buffer.length;
        if (totalBytes > MAX_PACKAGE_BYTES) {
          throw new SkillCopyError(413, 'SKILL_TOO_LARGE', '技能包总大小超过 32 MiB 限制');
        }
        fetched.set(item.path, buffer);
      }
    });
    try {
      await Promise.all(workers);
    } catch (error) {
      controller.abort();
      await Promise.allSettled(workers);
      throw error;
    }
  }

  const orderedFiles: FetchedFile[] = [...fetched.entries()]
    .map(([filePath, buffer]) => ({ path: filePath, buffer }))
    .sort((a, b) => comparePaths(a.path, b.path));
  const localSha256 = computeFilesDigest(orderedFiles);

  // 4. Write atomically into a staging directory under <cwd>/.agents/skills, then swap.
  fs.mkdirSync(skillsRoot, { recursive: true });
  const rootStat = fs.statSync(skillsRoot);
  if (!rootStat.isDirectory()) {
    throw new SkillCopyError(409, 'SKILL_TARGET_CONFLICT', `技能根目录不是文件夹: ${skillsRoot}`);
  }
  const realSkillsRoot = fs.realpathSync(skillsRoot);
  const staging = path.join(realSkillsRoot, `.dreammate-copy-${randomUUID()}.tmp`);

  try {
    fs.mkdirSync(staging, { mode: 0o755 });
    for (const file of orderedFiles) {
      const targetFile = path.resolve(staging, ...file.path.split('/'));
      if (!inside(staging, targetFile)) {
        throw new SkillCopyError(502, 'INVALID_SKILL_RESPONSE', `技能资源路径越界: ${file.path}`);
      }
      fs.mkdirSync(path.dirname(targetFile), { recursive: true });
      fs.writeFileSync(targetFile, file.buffer, { flag: 'wx', mode: 0o644 });
    }
    const marker: CopyMarker = {
      owner: SKILL_COPY_OWNER,
      version: 1,
      skill_id: skillId,
      source_id: sourceId,
      skill_name: skillName,
      node: target.nodeLabel,
      ...(originGateway ? { origin_gateway: originGateway } : {}),
      revision: normalizedRevision,
      local_sha256: localSha256,
      copied_at: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(staging, SKILL_COPY_MARKER), `${JSON.stringify(marker, null, 2)}\n`, { flag: 'wx', mode: 0o644 });

    const finalDestination = path.join(realSkillsRoot, directoryName);
    const currentStat = lstatOrUndefined(finalDestination);
    if (currentStat) {
      if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
        throw new SkillCopyError(409, 'SKILL_TARGET_CONFLICT', `保留已有非普通目录或符号链接: ${destination}`, { target_dir: destination });
      }
      const backup = path.join(realSkillsRoot, `.dreammate-backup-${randomUUID()}.tmp`);
      fs.renameSync(finalDestination, backup);
      try {
        fs.renameSync(staging, finalDestination);
      } catch (error) {
        try { fs.renameSync(backup, finalDestination); } catch { /* Best-effort rollback. */ }
        throw error;
      }
      fs.rmSync(backup, { recursive: true, force: true });
    } else {
      fs.renameSync(staging, finalDestination);
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }

  return {
    status: targetAction,
    id: skillId,
    source_id: sourceId,
    name: skillName,
    directory_name: directoryName,
    revision: normalizedRevision,
    node: target.nodeLabel,
    ...(originGateway ? { origin_gateway: originGateway } : {}),
    cwd: resolvedCwd,
    target_dir: destination,
    entry: entryPayload.resource,
    file_count: orderedFiles.length,
    total_bytes: totalBytes,
    files: orderedFiles.map(file => file.path),
    marker_file: SKILL_COPY_MARKER,
    execution: { performed: false, note: '仅复制技能文件到本地目录，未执行任何脚本' },
  };
}
