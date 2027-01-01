import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { discoverSkillDirectories, PROJECT_SKILL_ROOTS, type SkillDiscoveryOptions, type SkillDirectoryDiscovery } from './discovery.js';
import { hashLocalSkillDirectory, isValidSkillDirectoryName, readCopyMarker } from './package-files.js';

export class SkillSourceError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'SkillSourceError';
  }
}

export interface SkillSourceManagerOptions {
  storagePath?: string | false;
  autoDiscover?: boolean;
  discovery?: SkillDiscoveryOptions;
  discoveryIntervalMs?: number;
}

export type SkillSourceOrigin = 'manual' | 'shared' | 'session-reader';
export type SkillSourceScope = 'user' | 'system' | 'project';
/** Phase B-1 §3.5 三级可见域：project（项目私有）/ shared（用户共享）/ global（内建系统）。 */
export type SkillVisibilityScope = 'project' | 'shared' | 'global';

export interface SkillDiscoveryResult {
  added: number;
  existing: number;
  excluded: number;
  removed: number;
  source_count: number;
  directory_count: number;
  workspace_count: number;
  project_status: SkillDirectoryDiscovery['project_status'];
  diagnostics: SkillCatalog['diagnostics'];
}

export interface SkillSummary {
  id: string;
  source_id: string;
  name: string;
  description: string;
  revision: string;
  compatibility?: string;
  scope?: SkillSourceScope;
  /** Phase B-1 §3.5 由 source 归属推导的规范三级可见域。 */
  visibilityScope?: SkillVisibilityScope;
  /** 仅 project 级 Skill 输出：经 realpath 规范化的项目根绝对路径。 */
  project_root?: string;
  /** SKILL.md frontmatter 的 tags（已清洗：trim、去重、1..64 字符、最多 16 个）。 */
  tags?: string[];
  origin?: SkillSourceOrigin;
  entry?: string;
  directory_name?: string;
  files_count?: number;
  total_bytes?: number;
  project_id?: string;
}

export interface SkillResolveRequirement {
  name?: string;
  skill_id?: string;
  revision?: string;
  source_id?: string;
}

export interface SkillResolveInput {
  requirements: SkillResolveRequirement[];
  project_id?: string;
  policy?: 'pinned' | 'prefer_project';
}

export interface SkillResolvedAlternative {
  id: string;
  source_id: string;
  name: string;
  revision: string;
  scope?: SkillSourceScope;
  origin?: SkillSourceOrigin;
  project_id?: string;
}

export interface SkillResolvedSkill extends SkillSummary {
  directory_name: string;
  reason: 'exact_id' | 'revision_pin' | 'project_precedence' | 'manual_precedence' | 'scope_precedence' | 'deterministic';
  alternatives: SkillResolvedAlternative[];
}

export interface SkillUnresolvedRequirement {
  requirement: SkillResolveRequirement;
  reason: 'not_found' | 'ambiguous' | 'revision_mismatch';
  candidates: SkillResolvedAlternative[];
}

export interface SkillResolveResult {
  resolved: SkillResolvedSkill[];
  unresolved: SkillUnresolvedRequirement[];
  diagnostics: { source_id: string; error: string }[];
}

export interface SkillLockEntry {
  name: string;
  directory_name: string;
  revision: string;
  node?: string;
  source_id?: string;
  origin?: SkillSourceOrigin;
  scope?: SkillSourceScope;
  entry?: string;
  files_count?: number;
  total_bytes?: number;
  local_sha256?: string;
  pinned?: boolean;
}

export interface SkillLock {
  version: 1;
  protocol?: 'dreammate.skills.v1';
  project_id?: string;
  manifest_digest?: string;
  generated_at?: string;
  generator?: string;
  skills: SkillLockEntry[];
}

export type SkillVerifyState = 'ok' | 'modified' | 'missing' | 'foreign' | 'unmanaged' | 'revision_changed' | 'source_unavailable';

export interface SkillVerifyItem {
  name: string;
  directory_name: string;
  expected_revision?: string;
  actual_revision?: string;
  local_sha256?: string;
  state: SkillVerifyState;
  files_missing?: string[];
  files_extra?: string[];
}

export interface SkillVerifyResult {
  status: 'ok' | 'drift' | 'error';
  items: SkillVerifyItem[];
  summary: { ok: number; drift: number; missing: number; foreign: number; unmanaged: number };
  diagnostics: { source_id: string; error: string }[];
}

export interface SkillSourceStatus {
  id: string;
  name: string;
  type: 'dir' | 'project';
  dir?: string;
  project?: string;
  status: 'ready' | 'error';
  skill_count: number;
  last_checked_at: string;
  error?: string;
  origin: SkillSourceOrigin;
  scope?: SkillSourceScope;
  project_root?: string;
}

export interface SkillCatalog {
  skills: SkillSummary[];
  diagnostics: { source_id: string; error: string }[];
}

export interface SkillReadResult {
  id: string;
  name: string;
  source_id: string;
  revision: string;
  resource: string;
  content: string;
  encoding: 'utf8' | 'base64';
  resources: { path: string; bytes: number; sha256: string }[];
  compatibility?: string;
  scope?: SkillSourceScope;
  visibilityScope?: SkillVisibilityScope;
  project_root?: string;
  tags?: string[];
  origin?: SkillSourceOrigin;
  entry?: string;
  project_id?: string;
}

interface SourceConfig {
  id: string;
  name: string;
  dir?: string;
  project?: string;
  origin: SkillSourceOrigin;
  scope?: SkillSourceScope;
  /** project 级来源的规范化根目录（manual project 与 session-reader project 都记录）。 */
  project_root?: string;
}
interface FileEntry { path: string; absolute: string; bytes: number; digest?: string }
interface LocatedSkill { summary: SkillSummary; directory: string; entry: string; files: FileEntry[] }
interface ScanResult { skills: LocatedSkill[]; error?: string }

const ENTRY_FILES = ['SKILL.remote.md', 'skill.remote.md', 'SKILL.md', 'skill.md'];
const MAX_SOURCES = 2048;
const MAX_EXCLUSIONS = 4096;
const MAX_CONFIG_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_ENTRIES = 10_000;
const MAX_SKILLS = 256;
const MAX_DISCOVERY_DEPTH = 4;
const MAX_PACKAGE_DEPTH = 12;
const MAX_PACKAGE_FILES = 2_000;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_BYTES = 128 * 1024 * 1024;
const MAX_FRONTMATTER_BYTES = 256 * 1024;
const MAX_TAGS = 16;
const MAX_TAG_LENGTH = 64;
const MAX_VERIFY_DEEP_SKILLS = 16;
const MAX_VERIFY_DEEP_BYTES = 32 * 1024 * 1024;

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function failure(message: string, status = 400): never { throw new SkillSourceError(status, message); }

function expandedDirectory(value: string): string {
  return path.resolve(value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value);
}

/** Stable, opaque workspace identity shared with workspace provisioners. */
export function projectIdOf(directory: string): string {
  const real = fs.realpathSync(directory);
  return createHash('sha256').update(real).digest('hex').slice(0, 20);
}

function projectRootForSource(source: SourceConfig): string | undefined {
  if (source.project_root) return source.project_root;
  if (source.project) return source.project;
  if (source.scope !== 'project' || !source.dir) return undefined;
  const directory = path.resolve(source.dir);
  const roots = [...PROJECT_SKILL_ROOTS].sort((left, right) =>
    right.split('/').length - left.split('/').length || Buffer.compare(Buffer.from(right), Buffer.from(left)));
  for (const root of roots) {
    const suffix = path.normalize(root);
    if (directory === suffix || directory.endsWith(`${path.sep}${suffix}`)) {
      return directory.slice(0, directory.length - suffix.length).replace(/[\\/]+$/, '') || path.parse(directory).root;
    }
  }
  return undefined;
}

function projectIdForSource(source: SourceConfig): string | undefined {
  const root = projectRootForSource(source);
  return root ? projectIdOf(root) : undefined;
}

function configOf(input: unknown, stored = false): SourceConfig {
  if (!object(input)) failure('Skill source must be an object');
  if (typeof input.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(input.name)) {
    failure('Skill source name must contain 1–64 letters, digits, underscores or hyphens');
  }
  const fields = ['id', 'name', 'dir', 'project', ...(stored ? ['origin', 'scope', 'project_root'] : [])];
  if (Object.keys(input).some(key => !fields.includes(key))) failure('Unknown skill source field');
  const hasDir = input.dir !== undefined;
  const hasProject = input.project !== undefined;
  if (hasDir === hasProject) failure('Provide exactly one of dir or project');
  const value = hasDir ? input.dir : input.project;
  if (typeof value !== 'string' || !value.trim() || value.includes('\0') || value.length > 4096) {
    failure('Skill source directory must be a non-empty path');
  }
  const id = `skills-${input.name}`;
  if (input.id !== undefined && input.id !== id) failure('Invalid stored skill source ID');
  const origin = input.origin ?? 'manual';
  if (!['manual', 'shared', 'session-reader'].includes(String(origin))) failure('Invalid stored skill source origin');
  if (input.scope !== undefined && !['user', 'system', 'project'].includes(String(input.scope))) failure('Invalid stored skill source scope');
  if (input.project_root !== undefined && (typeof input.project_root !== 'string' || !path.isAbsolute(input.project_root)
    || input.project_root.includes('\0') || input.project_root.length > 4096)) failure('Invalid stored skill source project root');
  if (input.project_root !== undefined && input.scope !== 'project' && !hasProject) failure('Only project skill sources can carry a project root');
  if (origin !== 'manual' && (input.scope === undefined || !hasDir)) failure('Automatic skill sources require a directory and scope');
  // Manual `project` sources are project-scoped even though the manual API cannot set `scope` (see visibilityScopeOf).
  // M7：project 归属绝不回退 lexical path —— realpath 解析失败时保留原值，
  // 由扫描阶段 fail-closed（跳过该源全部 Skill），绝不拿 lexical path 充数。
  const projectRoot = typeof input.project_root === 'string'
    ? (realPathOrUndefined(input.project_root) ?? input.project_root)
    : hasProject ? (realPathOrUndefined(expandedDirectory(value)) ?? expandedDirectory(value)) : undefined;
  return { id, name: input.name, ...(hasDir ? { dir: expandedDirectory(value) } : { project: expandedDirectory(value) }),
    origin: origin as SkillSourceOrigin, ...(input.scope ? { scope: input.scope as SkillSourceScope } : {}),
    ...(projectRoot ? { project_root: projectRoot } : {}) };
}

function inside(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/** 严格包含（不含等于）：project 归属的 realpath 边界校验。 */
function strictlyInside(root: string, target: string): boolean {
  return inside(root, target) && path.relative(root, target) !== '';
}

/** Revision ordering must stay identical across machines regardless of their locale. */
function comparePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

function realDirectory(directory: string): string {
  try { return fs.realpathSync(directory); } catch { return path.resolve(directory); }
}

/** realpath 解析；失败返回 undefined（绝不回退 lexical path）。 */
function realPathOrUndefined(directory: string): string | undefined {
  try { return fs.realpathSync(directory); } catch { return undefined; }
}

/**
 * Phase B-1 §3.5 三级可见域映射（保留旧 `scope` 字段不变）：
 * - `scope: 'project'` 或带 `project`/`project_root` 归属的手动 project 源 → `project`
 * - `scope: 'system'`（内建/系统目录）→ `global`
 * - `scope: 'user'`（含 ~/.1agents/skill-manager/shared 等用户共享目录）以及未标 scope 的
 *   手动普通目录（`SourceConfig` 的默认语义：无归属、对所有会话共享）→ `shared`
 */
function visibilityScopeOf(source: SourceConfig): SkillVisibilityScope {
  if (source.scope === 'project' || source.project !== undefined || source.project_root !== undefined) return 'project';
  if (source.scope === 'system') return 'global';
  return 'shared';
}

/** 只有 project 级来源才带规范化的 project_root；其它级别绝不伪造。 */
function projectRootOf(source: SourceConfig): string | undefined {
  if (visibilityScopeOf(source) !== 'project') return undefined;
  return source.project_root ?? (source.project ? realDirectory(source.project) : undefined);
}

function uniqueDiagnostics(diagnostics: SkillCatalog['diagnostics']): SkillCatalog['diagnostics'] {
  return [...new Map(diagnostics.map(diagnostic => [`${diagnostic.source_id}\0${diagnostic.error}`, diagnostic])).values()];
}

function blockedSegment(segment: string): boolean {
  return segment.startsWith('.') || ['node_modules', '__pycache__', 'credentials', 'secrets'].includes(segment.toLowerCase())
    || /^(?:credentials?|secrets?)\.(?:json|ya?ml|toml|ini|txt)$/i.test(segment)
    || /\.(?:pem|key|p12|pfx)$/i.test(segment);
}

function validResource(resource: string): boolean {
  return Boolean(resource) && !path.isAbsolute(resource) && !/^[A-Za-z]:/.test(resource)
    && !resource.includes('\\') && !resource.includes('\0')
    && resource.split('/').every(segment => Boolean(segment) && segment !== '..' && !blockedSegment(segment));
}

function safeError(error: unknown): string {
  if (error instanceof SkillSourceError) return error.message;
  if (object(error) && error.code === 'ENOENT') return 'Skill source or resource is missing';
  if (object(error) && ['EACCES', 'EPERM'].includes(String(error.code))) return 'Skill source or resource cannot be read';
  return 'Skill source could not be scanned';
}

function skillAlternative(skill: SkillSummary): SkillResolvedAlternative {
  return { id: skill.id, source_id: skill.source_id, name: skill.name, revision: skill.revision,
    ...(skill.scope ? { scope: skill.scope } : {}), ...(skill.origin ? { origin: skill.origin } : {}),
    ...(skill.project_id ? { project_id: skill.project_id } : {}) };
}

function scopeRank(scope: SkillSourceScope | undefined): number {
  return scope === 'project' ? 0 : scope === 'user' ? 1 : scope === 'system' ? 2 : 3;
}

function validateResolveInput(input: unknown): SkillResolveInput {
  if (!object(input)) failure('resolve requires an object');
  if (Object.keys(input).some(key => !['requirements', 'project_id', 'policy'].includes(key))) failure('Unknown resolve field');
  if (!Array.isArray(input.requirements) || input.requirements.length < 1 || input.requirements.length > 64) {
    failure('resolve.requirements must contain 1–64 entries');
  }
  const requirements: SkillResolveRequirement[] = input.requirements.map((raw, index) => {
    if (!object(raw) || Object.keys(raw).some(key => !['name', 'skill_id', 'revision', 'source_id'].includes(key))) {
      failure(`Invalid resolve requirement at index ${index}`);
    }
    const name = raw.name;
    const skillId = raw.skill_id;
    if ((typeof name !== 'string' || !name.trim() || name.length > 128) && (typeof skillId !== 'string' || !skillId.trim() || skillId.length > 256)) {
      failure(`resolve requirement ${index} needs a name or skill_id`);
    }
    if (name !== undefined && (typeof name !== 'string' || !name.trim() || name.length > 128 || name.includes('\0'))) failure('Invalid skill name');
    if (skillId !== undefined && (typeof skillId !== 'string' || !skillId.trim() || skillId.length > 256 || skillId.includes('\0'))) failure('Invalid skill_id');
    if (raw.revision !== undefined && (typeof raw.revision !== 'string' || !/^[a-fA-F0-9]{64}$/.test(raw.revision))) failure('Invalid skill revision');
    if (raw.source_id !== undefined && (typeof raw.source_id !== 'string' || !/^skills-[A-Za-z0-9_-]{1,64}$/.test(raw.source_id))) failure('Invalid skill source_id');
    return { ...(typeof name === 'string' ? { name: name.trim() } : {}), ...(typeof skillId === 'string' ? { skill_id: skillId.trim() } : {}),
      ...(typeof raw.revision === 'string' ? { revision: raw.revision.toLowerCase() } : {}),
      ...(typeof raw.source_id === 'string' ? { source_id: raw.source_id } : {}) };
  });
  if (input.project_id !== undefined && (typeof input.project_id !== 'string' || !/^[a-f0-9]{20}$/.test(input.project_id))) failure('Invalid project_id');
  if (input.policy !== undefined && input.policy !== 'pinned' && input.policy !== 'prefer_project') failure('Invalid resolve policy');
  if (input.policy === 'pinned' && requirements.some(item => !item.revision)) failure('pinned policy requires a revision for every requirement');
  return { requirements, ...(typeof input.project_id === 'string' ? { project_id: input.project_id } : {}),
    ...(input.policy === 'pinned' || input.policy === 'prefer_project' ? { policy: input.policy } : {}) };
}

function validateLock(input: unknown): SkillLock | undefined {
  if (input === undefined) return undefined;
  if (!object(input) || input.version !== 1 || !Array.isArray(input.skills) || input.skills.length > 64) failure('Invalid skill lock');
  if (input.protocol !== undefined && input.protocol !== 'dreammate.skills.v1') failure('Unsupported skill lock protocol');
  if (input.project_id !== undefined && (typeof input.project_id !== 'string' || !/^[a-f0-9]{20}$/.test(input.project_id))) failure('Invalid lock project_id');
  if (input.manifest_digest !== undefined && (typeof input.manifest_digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.manifest_digest))) failure('Invalid lock manifest_digest');
  if (input.generated_at !== undefined && (typeof input.generated_at !== 'string' || !Number.isFinite(Date.parse(input.generated_at)))) failure('Invalid lock generated_at');
  if (input.generator !== undefined && (typeof input.generator !== 'string' || !input.generator.trim() || input.generator.length > 256)) failure('Invalid lock generator');
  const skills = input.skills.map((raw, index): SkillLockEntry => {
    if (!object(raw) || typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 128
      || typeof raw.directory_name !== 'string' || !isValidSkillDirectoryName(raw.directory_name)
      || typeof raw.revision !== 'string' || !/^[a-f0-9]{64}$/.test(raw.revision)) failure(`Invalid skill lock entry at index ${index}`);
    if (raw.local_sha256 !== undefined && (typeof raw.local_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(raw.local_sha256))) failure('Invalid lock local_sha256');
    if (raw.source_id !== undefined && (typeof raw.source_id !== 'string' || !/^skills-[A-Za-z0-9_-]{1,64}$/.test(raw.source_id))) failure('Invalid lock source_id');
    if (raw.node !== undefined && (typeof raw.node !== 'string' || !raw.node.trim() || raw.node.length > 512 || raw.node.includes('\0'))) failure('Invalid lock node');
    if (raw.entry !== undefined && (typeof raw.entry !== 'string' || !raw.entry || raw.entry.length > 1024)) failure('Invalid lock entry');
    return { name: raw.name, directory_name: raw.directory_name, revision: raw.revision,
      ...(typeof raw.node === 'string' ? { node: raw.node } : {}), ...(typeof raw.source_id === 'string' ? { source_id: raw.source_id } : {}),
      ...(raw.origin === 'manual' || raw.origin === 'shared' || raw.origin === 'session-reader' ? { origin: raw.origin } : {}),
      ...(raw.scope === 'project' || raw.scope === 'user' || raw.scope === 'system' ? { scope: raw.scope } : {}),
      ...(typeof raw.entry === 'string' ? { entry: raw.entry } : {}),
      ...(typeof raw.files_count === 'number' && Number.isSafeInteger(raw.files_count) && raw.files_count >= 0 ? { files_count: raw.files_count } : {}),
      ...(typeof raw.total_bytes === 'number' && Number.isSafeInteger(raw.total_bytes) && raw.total_bytes >= 0 ? { total_bytes: raw.total_bytes } : {}),
      ...(typeof raw.local_sha256 === 'string' ? { local_sha256: raw.local_sha256 } : {}),
      ...(typeof raw.pinned === 'boolean' ? { pinned: raw.pinned } : {}) };
  });
  return { version: 1, ...(input.protocol === 'dreammate.skills.v1' ? { protocol: input.protocol } : {}),
    ...(typeof input.project_id === 'string' ? { project_id: input.project_id } : {}),
    ...(typeof input.manifest_digest === 'string' ? { manifest_digest: input.manifest_digest } : {}),
    ...(typeof input.generated_at === 'string' ? { generated_at: input.generated_at } : {}),
    ...(typeof input.generator === 'string' ? { generator: input.generator } : {}), skills };
}

function verifyCwd(raw: unknown): string {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 4096 || raw.includes('\0')) failure('verify.cwd must be a non-empty path');
  const value = raw.trim();
  if (value.startsWith('~') && value !== '~' && !value.startsWith('~/')) failure('verify.cwd only supports ~ or ~/ paths');
  const expanded = value === '~' ? os.homedir() : value.startsWith('~/') ? path.join(os.homedir(), value.slice(2)) : value;
  if (!path.isAbsolute(expanded)) failure('verify.cwd must be absolute or start with ~/');
  const resolved = path.resolve(expanded);
  let stat: fs.Stats;
  try { stat = fs.statSync(resolved); } catch { failure('verify.cwd does not exist or cannot be read'); }
  if (!stat.isDirectory()) failure('verify.cwd is not a directory');
  return fs.realpathSync(resolved);
}

function workspaceSkillNames(cwd: string): string[] {
  const root = path.join(cwd, '.agents', 'skills');
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter(entry => !entry.name.startsWith('.')).map(entry => entry.name).sort(comparePaths);
  } catch (error) {
    if (object(error) && error.code === 'ENOENT') return [];
    throw error;
  }
}

/** Only these top-level scalar fields are needed; nested metadata is deliberately ignored. */
function frontmatter(raw: string): Record<string, string> {
  const match = raw.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)/);
  if (!match) return {};
  if (Buffer.byteLength(match[1]!, 'utf8') > MAX_FRONTMATTER_BYTES) failure('Skill frontmatter exceeds the size limit');
  const lines = match[1]!.split(/\r?\n/);
  const result: Record<string, string> = {};
  for (let index = 0; index < lines.length; index++) {
    const field = lines[index]!.match(/^(name|description|compatibility):(?:\s+(.*))?$/);
    if (!field) continue;
    const key = field[1]!;
    const value = (field[2] ?? '').trim();
    if (/^[>|][+-]?[1-9]?(?:\s+#.*)?$/.test(value) || value === '') {
      const block: string[] = [];
      while (index + 1 < lines.length && (/^\s/.test(lines[index + 1]!) || lines[index + 1] === '')) block.push(lines[++index]!);
      const indents = block.filter(line => line.trim()).map(line => line.match(/^\s*/)?.[0].length ?? 0);
      const indent = indents.length ? Math.min(...indents) : 0;
      const content = block.map(line => line.slice(indent));
      result[key] = value.startsWith('|') ? content.join('\n').trim() : content.join(' ').replace(/\s+/g, ' ').trim();
    } else if (value.startsWith('"')) {
      let quoted = value;
      while (!/"\s*(?:#.*)?$/.test(quoted.slice(1)) && index + 1 < lines.length && /^\s/.test(lines[index + 1]!)) {
        quoted += ` ${lines[++index]!.trim()}`;
      }
      // A # inside the quoted value is ordinary text; trim only after its closing quote.
      const closing = quoted.match(/^"(?:[^"\\]|\\.)*"/);
      try { result[key] = JSON.parse(closing?.[0] ?? quoted) as string; }
      catch { failure(`Invalid quoted ${key} in skill frontmatter`); }
    } else if (value.startsWith("'")) {
      let quoted = value;
      while (!/'\s*(?:#.*)?$/.test(quoted.slice(1)) && index + 1 < lines.length && /^\s/.test(lines[index + 1]!)) {
        quoted += ` ${lines[++index]!.trim()}`;
      }
      const scalar = quoted.match(/^'((?:[^']|'')*)'\s*(?:#.*)?$/);
      if (!scalar) failure(`Invalid quoted ${key} in skill frontmatter`);
      result[key] = scalar[1]!.replace(/''/g, "'");
    } else {
      const continuation: string[] = [value.replace(/\s+#.*$/, '')];
      while (index + 1 < lines.length && /^\s+\S/.test(lines[index + 1]!)) continuation.push(lines[++index]!.trim());
      result[key] = continuation.join(' ').trim();
    }
  }
  return result;
}

/** Parse one tag scalar; invalid values are dropped rather than failing the whole skill. */
function tagScalar(text: string): string | undefined {
  const value = text.trim();
  if (!value) return undefined;
  if (value.startsWith('"')) {
    const quoted = value.match(/^"(?:[^"\\]|\\.)*"/);
    if (!quoted) return undefined;
    try { const decoded = JSON.parse(quoted[0]) as unknown; return typeof decoded === 'string' ? decoded : undefined; }
    catch { return undefined; }
  }
  if (value.startsWith("'")) {
    const quoted = value.match(/^'((?:[^']|'')*)'/);
    return quoted ? quoted[1]!.replace(/''/g, "'") : undefined;
  }
  return value.replace(/\s+#.*$/, '').trim() || undefined;
}

function splitFlowSequence(text: string): string[] | undefined {
  const values: string[] = [];
  let current = '';
  let quote: string | undefined;
  let escaped = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      current += char;
      if (quote === '"' && escaped) { escaped = false; continue; }
      if (quote === '"' && char === '\\') { escaped = true; continue; }
      if (quote === "'" && char === "'" && text[index + 1] === "'") { current += text[++index]!; continue; }
      if (char === quote) quote = undefined;
      continue;
    }
    if (char === '"' || char === "'") { quote = char; current += char; continue; }
    if (char === ',') { values.push(current); current = ''; continue; }
    current += char;
  }
  if (quote) return undefined;
  values.push(current);
  return values.map(tagScalar).filter((value): value is string => value !== undefined);
}

/**
 * Phase B-1 §3.5：从 SKILL.md frontmatter 读取可选 tags。
 * 支持 YAML 行内数组（tags: [a, b]）与多行块列表（tags:\n  - a）。
 * 纯有界且宽松：任何非法或异常的 tags 形态都只返回 undefined，不影响其它摘要字段或整个扫描。
 */
function frontmatterTags(raw: string): string[] | undefined {
  try {
    const block = raw.replace(/^\uFEFF/, '').match(/^---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)/)?.[1];
    if (block === undefined || Buffer.byteLength(block, 'utf8') > MAX_FRONTMATTER_BYTES) return undefined;
    const lines = block.split(/\r?\n/);
    let index = -1;
    for (let i = 0; i < lines.length; i++) if (/^tags:(?:\s|$)/.test(lines[i]!)) { index = i; break; }
    if (index < 0) return undefined;
    const rest = lines[index]!.slice('tags:'.length).trim();
    let candidates: string[] = [];
    if (rest.startsWith('[')) {
      let text = rest;
      for (let i = index + 1; !text.includes(']') && i < lines.length; i++) text += ` ${lines[i]!.trim()}`;
      const open = text.indexOf('[');
      const close = text.lastIndexOf(']');
      if (open < 0 || close < open) return undefined;
      const parts = splitFlowSequence(text.slice(open + 1, close));
      if (!parts) return undefined;
      candidates = parts;
    } else if (rest === '' || rest.startsWith('#')) {
      for (let i = index + 1; i < lines.length; i++) {
        const line = lines[i]!;
        if (!line.trim()) continue;
        const item = line.match(/^\s*-\s+(.*)$/);
        if (!item) break;
        const scalar = tagScalar(item[1]!);
        if (scalar !== undefined) candidates.push(scalar);
      }
    } else return undefined;
    const seen = new Set<string>();
    const tags: string[] = [];
    for (const candidate of candidates) {
      const tag = candidate.trim();
      if (tag.length < 1 || tag.length > MAX_TAG_LENGTH || seen.has(tag)) continue;
      seen.add(tag);
      tags.push(tag);
      if (tags.length >= MAX_TAGS) break;
    }
    return tags.length ? tags : undefined;
  } catch { return undefined; }
}

function readBounded(file: string): Buffer {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) failure('Skill resource is not a regular file');
    if (stat.size > MAX_FILE_BYTES) failure('Skill resource exceeds the file size limit');
    const buffer = fs.readFileSync(fd);
    if (buffer.length > MAX_FILE_BYTES) failure('Skill resource exceeds the file size limit');
    return buffer;
  } finally { fs.closeSync(fd); }
}

function packageAt(directory: string, source: SourceConfig, identity: string, projectId: string | undefined, budget?: { bytes: number; entries: number }): LocatedSkill | undefined {
  const root = fs.realpathSync(directory);
  const files: FileEntry[] = [];
  let bytes = 0;
  let entries = 0;
  const walk = (current: string, relative: string, depth: number): void => {
    if (depth > MAX_PACKAGE_DEPTH) failure('Skill package exceeds the directory depth limit');
    for (const entry of fs.readdirSync(current, { withFileTypes: true }).sort((a, b) => comparePaths(a.name, b.name))) {
      if (++entries > MAX_SOURCE_ENTRIES) failure('Skill package exceeds the entry count limit');
      if (budget && ++budget.entries > MAX_SOURCE_ENTRIES) failure('Skill source exceeds the entry count limit');
      if (blockedSegment(entry.name)) continue;
      const resource = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isSymbolicLink()) {
        // Links are excluded even when they currently point inward: they can be retargeted between reads.
        continue;
      }
      if (entry.isDirectory()) { walk(absolute, resource, depth + 1); continue; }
      if (!entry.isFile()) continue;
      const real = fs.realpathSync(absolute);
      if (!inside(root, real)) failure('Skill resource leaves its package directory');
      const stat = fs.statSync(real);
      if (stat.size > MAX_FILE_BYTES) failure('Skill resource exceeds the file size limit');
      bytes += stat.size;
      if (bytes > MAX_PACKAGE_BYTES || files.length >= MAX_PACKAGE_FILES) failure('Skill package exceeds the total size or file count limit');
      if (budget) {
        budget.bytes += stat.size;
        if (budget.bytes > MAX_SOURCE_BYTES) failure('Skill source exceeds the total published size limit');
      }
      files.push({ path: resource, absolute: real, bytes: stat.size });
    }
  };
  walk(root, '', 0);
  const entry = ENTRY_FILES.find(candidate => files.some(file => file.path === candidate));
  if (!entry) return undefined;
  const hash = createHash('sha256');
  let raw = '';
  for (const file of files.sort((a, b) => comparePaths(a.path, b.path))) {
    const buffer = readBounded(file.absolute);
    if (buffer.length !== file.bytes) failure('Skill package changed while reading; retry', 409);
    file.digest = createHash('sha256').update(buffer).digest('hex');
    hash.update(`${file.path}\0${buffer.length}\0`).update(buffer);
    if (file.path === entry) raw = buffer.toString('utf8');
  }
  const data = frontmatter(raw);
  const name = (data.name || path.basename(root)).trim();
  const description = (data.description ?? '').trim();
  const compatibility = data.compatibility?.trim();
  const tags = frontmatterTags(raw);
  if (!name || name.length > 128) failure('Skill name must contain 1–128 characters');
  if (!description || description.length > 4096) failure('Skill description must contain 1–4096 characters');
  if (compatibility && compatibility.length > 1024) failure('Skill compatibility exceeds the 1024-character limit');
  const id = `${source.id}:${createHash('sha256').update(identity).digest('hex').slice(0, 20)}`;
  const visibilityScope = visibilityScopeOf(source);
  const projectRoot = projectRootOf(source);
  return {
    summary: { id, source_id: source.id, name, description, revision: hash.digest('hex'),
      ...(compatibility ? { compatibility } : {}), ...(source.scope ? { scope: source.scope } : {}),
      visibilityScope, ...(projectRoot ? { project_root: projectRoot } : {}), ...(tags ? { tags } : {}),
      origin: source.origin, entry, directory_name: path.basename(root), files_count: files.length, total_bytes: bytes,
      ...(projectId ? { project_id: projectId } : {}) },
    directory: root, entry, files,
  };
}

function scanSource(source: SourceConfig): ScanResult {
  const skills: LocatedSkill[] = [];
  const errors = new Set<string>();
  try {
    const configured = source.dir ?? source.project!;
    const anchor = fs.realpathSync(configured);
    if (!fs.statSync(anchor).isDirectory()) failure('Skill source is not a directory');
    // M7：project 级 source 扫描每个 Skill 目录（及入口文件）时，realpath 必须严格位于 realpath(project_root) 之内。
    // 缺 project_root 或 realpath 失败一律 fail-closed：跳过该源全部 Skill（0 个）并留下清晰诊断，
    // 绝不跳过边界检查，也绝不回退 lexical path。
    let realProjectRoot: string | undefined;
    if (visibilityScopeOf(source) === 'project') {
      const declaredRoot = source.project_root ?? source.project;
      if (!declaredRoot) {
        errors.add('Project skill source has no project root; refusing to scan');
        return { skills: [], error: [...errors].join('; ') };
      }
      try { realProjectRoot = fs.realpathSync(declaredRoot); }
      catch {
        errors.add('Project root could not be resolved; refusing to scan');
        return { skills: [], error: [...errors].join('; ') };
      }
    }
    const roots: { root: string; identity: string }[] = [];
    const visited = new Set<string>();
    if (source.dir) roots.push({ root: anchor, identity: '' });
    else {
      for (const conventional of PROJECT_SKILL_ROOTS) {
        const candidate = path.join(anchor, conventional);
        if (!fs.existsSync(candidate)) continue;
        const real = fs.realpathSync(candidate);
        if (!inside(anchor, real)) { errors.add('Project skill directory leaves its project'); continue; }
        if (!visited.has(real)) { visited.add(real); roots.push({ root: real, identity: conventional }); }
      }
    }
    visited.clear();
    const budget = { bytes: 0, entries: 0 };
    const projectId = projectIdForSource(source);
    const walk = (directory: string, identity: string, depth: number): void => {
      const real = fs.realpathSync(directory);
      if (!inside(anchor, real)) failure('Skill directory leaves its source');
      if (realProjectRoot !== undefined && !strictlyInside(realProjectRoot, real)) {
        errors.add('Skill directory leaves its project root');
        return;
      }
      if (visited.has(real)) return;
      visited.add(real);
      if (!fs.statSync(real).isDirectory()) return;
      const children = fs.readdirSync(real, { withFileTypes: true });
      budget.entries += children.length;
      if (budget.entries > MAX_SOURCE_ENTRIES) failure('Skill source exceeds the entry count limit');
      const hasEntry = ENTRY_FILES.some(candidate => children.some(entry => entry.name === candidate && entry.isFile()));
      if (hasEntry) {
        if (realProjectRoot !== undefined) {
          const entryName = ENTRY_FILES.find(candidate => children.some(entry => entry.name === candidate && entry.isFile()))!;
          let entryReal: string;
          try { entryReal = fs.realpathSync(path.join(real, entryName)); }
          catch { errors.add('Skill entry leaves its project root'); return; }
          if (!strictlyInside(realProjectRoot, entryReal)) {
            errors.add('Skill entry leaves its project root');
            return;
          }
        }
        if (skills.length >= MAX_SKILLS) failure('Skill source exceeds the skill count limit');
        try { const skill = packageAt(real, source, identity || '.', projectId, budget); if (skill) skills.push(skill); }
        catch (error) { errors.add(safeError(error)); }
        return;
      }
      if (depth >= MAX_DISCOVERY_DEPTH) return;
      for (const child of children.sort((a, b) => comparePaths(a.name, b.name))) {
        if (!child.isDirectory() || blockedSegment(child.name)) continue;
        walk(path.join(real, child.name), identity ? `${identity}/${child.name}` : child.name, depth + 1);
      }
    };
    for (const { root, identity } of roots) walk(root, identity, 0);
  } catch (error) { errors.add(safeError(error)); }
  return { skills, ...(errors.size ? { error: [...errors].join('; ') } : {}) };
}

/** Stores source locations only. Every catalog/read derives content from the current source files. */
export class SkillSourceManager {
  readonly #sources = new Map<string, SourceConfig>();
  readonly #excludedDirectories = new Set<string>();
  readonly #storagePath: string | false;
  readonly #autoDiscover: boolean;
  readonly #discoveryOptions: SkillDiscoveryOptions;
  readonly #discoveryIntervalMs: number;
  #loadError?: string;
  #storageFingerprint?: string;
  #discoveryDiagnostics: SkillCatalog['diagnostics'] = [];
  #discoveryJob?: Promise<SkillDiscoveryResult>;
  #discoveryController?: AbortController;
  #startJob?: Promise<void>;
  #timer?: NodeJS.Timeout;
  #started = false;
  #stopped = false;
  #generation = 0;
  #projectPending = false;

  constructor(options: SkillSourceManagerOptions = {}) {
    const isTest = process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT) || process.execArgv.includes('--test');
    this.#storagePath = options.storagePath ?? (isTest ? false : path.join(os.homedir(), '.1agents', 'skill-sources.json'));
    this.#autoDiscover = options.autoDiscover ?? !isTest;
    this.#discoveryOptions = options.discovery ?? {};
    this.#discoveryIntervalMs = Math.max(10, options.discoveryIntervalMs ?? 5 * 60 * 1000);
    this.#reloadIfChanged();
  }

  #fingerprint(): string {
    if (!this.#storagePath) return 'disabled';
    try {
      const stat = fs.statSync(this.#storagePath);
      return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
    } catch (error) {
      return object(error) && error.code === 'ENOENT' ? 'missing' : 'unreadable';
    }
  }

  #reloadIfChanged(): void {
    if (!this.#storagePath) return;
    const fingerprint = this.#fingerprint();
    if (fingerprint === this.#storageFingerprint) return;
    try {
      if (fingerprint === 'missing') {
        this.#sources.clear();
        this.#excludedDirectories.clear();
        this.#loadError = undefined;
        this.#storageFingerprint = fingerprint;
        return;
      }
      if (fs.statSync(this.#storagePath).size > MAX_CONFIG_BYTES) failure('Stored skill configuration exceeds the size limit');
      const parsed: unknown = JSON.parse(fs.readFileSync(this.#storagePath, 'utf8'));
      if (!object(parsed) || parsed.version !== 1 || !Array.isArray(parsed.sources) || parsed.sources.length > MAX_SOURCES) {
        failure('Invalid stored skill configuration');
      }
      const exclusions: unknown = parsed.excluded_dirs ?? [];
      if (!Array.isArray(exclusions) || exclusions.length > MAX_EXCLUSIONS || exclusions.some(value => typeof value !== 'string'
        || !path.isAbsolute(value) || value.length > 4096 || value.includes('\0'))) failure('Invalid stored skill exclusions');
      const loaded = new Map<string, SourceConfig>();
      for (const value of parsed.sources) {
        const config = configOf(value, true);
        if (loaded.has(config.id)) failure('Duplicate stored skill source');
        loaded.set(config.id, config);
      }
      if (this.#fingerprint() !== fingerprint) failure('Skill configuration changed while reading; retry', 409);
      this.#sources.clear();
      for (const [id, config] of loaded) this.#sources.set(id, config);
      this.#excludedDirectories.clear();
      for (const directory of exclusions as string[]) this.#excludedDirectories.add(path.resolve(directory));
      this.#loadError = undefined;
    } catch {
      // Keep the last usable configuration so a damaged external edit cannot erase registered sources.
      this.#loadError = 'Stored skill configuration could not be read; repair or remove it before changing sources';
    }
    this.#storageFingerprint = fingerprint;
  }

  #persist(): void {
    if (this.#loadError) failure(this.#loadError, 500);
    if (!this.#storagePath) return;
    let temporary: string | undefined;
    const lockPath = `${this.#storagePath}.lock`;
    let lock: number | undefined;
    try {
      fs.mkdirSync(path.dirname(this.#storagePath), { recursive: true, mode: 0o700 });
      try { lock = fs.openSync(lockPath, 'wx', 0o600); }
      catch (error) {
        if (object(error) && error.code === 'EEXIST') failure('Skill configuration is busy; another writer holds its lock. Retry after it finishes', 409);
        throw error;
      }
      // Keep readable ownership information for safely diagnosing a lock left by a crashed writer.
      fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, created_at: new Date().toISOString() }), 'utf8');
      const serialized = JSON.stringify({ version: 1, sources: [...this.#sources.values()],
        ...(this.#excludedDirectories.size ? { excluded_dirs: [...this.#excludedDirectories].sort(comparePaths) } : {}) }, null, 2);
      if (Buffer.byteLength(serialized, 'utf8') > MAX_CONFIG_BYTES) failure('Stored skill configuration exceeds the size limit');
      temporary = `${this.#storagePath}.${randomUUID()}.tmp`;
      fs.writeFileSync(temporary, serialized, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      if (this.#fingerprint() !== this.#storageFingerprint) failure('Skill configuration changed in another process; retry', 409);
      fs.renameSync(temporary, this.#storagePath);
      this.#storageFingerprint = this.#fingerprint();
    } catch (error) {
      if (temporary) { try { fs.unlinkSync(temporary); } catch { /* No partial configuration. */ } }
      if (error instanceof SkillSourceError) throw error;
      failure('Skill configuration could not be saved', 500);
    } finally {
      if (lock !== undefined) {
        try {
          const owned = fs.fstatSync(lock);
          const current = fs.statSync(lockPath);
          if (owned.dev === current.dev && owned.ino === current.ino) fs.unlinkSync(lockPath);
        } catch { /* Never remove a replacement lock owned by a different writer. */ }
        fs.closeSync(lock);
      }
    }
  }

  #status(source: SourceConfig, scan: ScanResult): SkillSourceStatus {
    return { ...source, type: source.dir ? 'dir' : 'project', status: scan.error ? 'error' : 'ready',
      skill_count: scan.skills.length, last_checked_at: new Date().toISOString(), ...(scan.error ? { error: scan.error } : {}) };
  }

  async add(input: unknown): Promise<SkillSourceStatus> {
    this.#reloadIfChanged();
    if (this.#loadError) failure(this.#loadError, 500);
    const config = configOf(input);
    if (this.#sources.has(config.id)) failure('Skill source already exists; remove it before adding a replacement', 409);
    if (this.#sources.size >= MAX_SOURCES) failure('Skill source limit reached');
    const removed: SourceConfig[] = [];
    const directory = realDirectory(config.dir ?? config.project!);
    for (const source of this.#sources.values()) {
      if (source.origin !== 'manual' && realDirectory(source.dir!) === directory) {
        removed.push(source);
        this.#sources.delete(source.id);
      }
    }
    this.#sources.set(config.id, config);
    try { this.#persist(); }
    catch (error) {
      this.#sources.delete(config.id);
      for (const source of removed) this.#sources.set(source.id, source);
      throw error;
    }
    return this.#status(config, scanSource(config));
  }

  async list(): Promise<SkillSourceStatus[]> {
    this.#reloadIfChanged();
    if (this.#loadError) failure(this.#loadError, 500);
    return [...this.#sources.values()].map(source => this.#status(source, scanSource(source)));
  }

  async remove(id: string): Promise<{ removed: string }> {
    this.#reloadIfChanged();
    if (this.#loadError) failure(this.#loadError, 500);
    const source = this.#sources.get(id);
    if (!source) failure('Skill source was not found', 404);
    const excluded = source.origin !== 'manual' ? realDirectory(source.dir!) : undefined;
    if (excluded && !this.#excludedDirectories.has(excluded) && this.#excludedDirectories.size >= MAX_EXCLUSIONS) failure('Skill exclusion limit reached');
    const wasExcluded = excluded !== undefined && this.#excludedDirectories.has(excluded);
    if (excluded) this.#excludedDirectories.add(excluded);
    this.#sources.delete(id);
    try { this.#persist(); }
    catch (error) {
      this.#sources.set(id, source);
      if (excluded && !wasExcluded) this.#excludedDirectories.delete(excluded);
      throw error;
    }
    return { removed: id };
  }

  async refresh(id?: string): Promise<SkillCatalog> {
    this.#reloadIfChanged();
    if (id && !this.#sources.has(id)) failure('Skill source was not found', 404);
    return this.#catalog(id);
  }

  /** Explicit discovery, also used by the optional lifecycle scheduler. Query methods never invoke a provider. */
  async discover(options: SkillDiscoveryOptions = {}): Promise<SkillDiscoveryResult> {
    this.#reloadIfChanged();
    if (this.#loadError) failure(this.#loadError, 500);
    if (this.#stopped) failure('Skill source manager is stopped', 503);
    if (this.#discoveryJob) return this.#discoveryJob;
    const controller = new AbortController();
    const merged = { ...this.#discoveryOptions, ...options };
    const signals = [controller.signal, this.#discoveryOptions.signal, options.signal].filter((signal): signal is AbortSignal => signal !== undefined);
    const signal = AbortSignal.any(signals);
    const generation = this.#generation;
    this.#discoveryController = controller;
    if (merged.projects !== false) this.#projectPending = true;
    const job = this.#discover({ ...merged, signal }, generation).catch((error: unknown) => {
      if (!signal.aborted && generation === this.#generation) {
        this.#discoveryDiagnostics = uniqueDiagnostics([...this.#discoveryDiagnostics, { source_id: 'discovery', error: safeError(error) }]);
      }
      throw error;
    }).finally(() => {
      if (this.#discoveryJob === job) {
        this.#discoveryJob = undefined;
        this.#discoveryController = undefined;
        this.#projectPending = false;
      }
    });
    this.#discoveryJob = job;
    return job;
  }

  async #discover(options: SkillDiscoveryOptions, generation: number): Promise<SkillDiscoveryResult> {
    const discovered = await discoverSkillDirectories(options);
    if (options.signal?.aborted || generation !== this.#generation || this.#stopped) failure('Skill discovery was cancelled', 503);
    // The standalone CLI may have changed the shared configuration while the project provider was running.
    this.#reloadIfChanged();
    if (this.#loadError) failure(this.#loadError, 500);
    const previous = new Map(this.#sources);
    const directories = new Map(discovered.directories.map(directory => [realDirectory(directory.dir), directory]));
    const diagnostics = discovered.project_status === 'skipped'
      ? uniqueDiagnostics([...this.#discoveryDiagnostics.filter(diagnostic => diagnostic.source_id === 'session-reader'), ...discovered.diagnostics])
      : [...discovered.diagnostics];
    const manualDirectories = new Set([...this.#sources.values()].filter(source => source.origin === 'manual')
      .map(source => realDirectory(source.dir ?? source.project!)));
    let added = 0;
    let existing = 0;
    let excluded = 0;
    let removed = 0;
    for (const source of this.#sources.values()) {
      if (source.origin === 'manual') continue;
      const directory = realDirectory(source.dir!);
      const canRemove = discovered.diagnostics.length === 0 && (source.origin === 'shared' || discovered.project_status === 'ok');
      if (manualDirectories.has(directory) || this.#excludedDirectories.has(directory) || (canRemove && !directories.has(directory))) {
        this.#sources.delete(source.id);
        removed++;
      }
    }
    const registered = new Map([...this.#sources.values()].filter(source => source.origin !== 'manual')
      .map(source => [realDirectory(source.dir!), source]));
    for (const [directory, candidate] of directories) {
      if (this.#excludedDirectories.has(directory)) { excluded++; continue; }
      if (manualDirectories.has(directory) || registered.has(directory)) { existing++; continue; }
      if (this.#sources.size >= MAX_SOURCES) {
        diagnostics.push({ source_id: 'discovery', error: 'Skill source limit reached; some discovered directories were skipped' });
        continue;
      }
      const name = `auto-${candidate.scope}-${createHash('sha256').update(directory).digest('hex').slice(0, 20)}`;
      const config: SourceConfig = { id: `skills-${name}`, name, dir: directory, origin: candidate.origin, scope: candidate.scope,
        ...(candidate.scope === 'project' && candidate.project ? { project_root: realDirectory(candidate.project) } : {}) };
      if (this.#sources.has(config.id)) {
        diagnostics.push({ source_id: 'discovery', error: 'An automatic skill source ID conflicts with an existing source; the existing source was preserved' });
        continue;
      }
      this.#sources.set(config.id, config);
      registered.set(directory, config);
      added++;
    }
    if (added || removed) {
      try { this.#persist(); }
      catch (error) {
        this.#sources.clear();
        for (const [id, source] of previous) this.#sources.set(id, source);
        throw error;
      }
    }
    this.#discoveryDiagnostics = uniqueDiagnostics(diagnostics);
    return { added, existing, excluded, removed, source_count: this.#sources.size, directory_count: directories.size,
      workspace_count: discovered.workspace_count, project_status: discovered.project_status, diagnostics: [...this.#discoveryDiagnostics] };
  }

  async start(): Promise<void> {
    if (this.#startJob) return this.#startJob;
    if (this.#started) return;
    this.#started = true;
    this.#stopped = false;
    if (!this.#autoDiscover) return;
    const generation = this.#generation;
    const job = (async () => {
      try { await this.discover({ projects: false }); }
      catch { /* Diagnostics are available through catalog without preventing the host from starting. */ }
      if (this.#stopped || generation !== this.#generation) return;
      if (this.#discoveryOptions.projects !== false) void this.discover({ projects: true }).catch(() => undefined);
      this.#timer = setInterval(() => { void this.discover().catch(() => undefined); }, this.#discoveryIntervalMs);
      this.#timer.unref();
    })();
    this.#startJob = job;
    try { await job; }
    finally { if (this.#startJob === job) this.#startJob = undefined; }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#started = false;
    this.#generation++;
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    this.#discoveryController?.abort();
    await this.#discoveryJob?.catch(() => undefined);
    await this.#startJob?.catch(() => undefined);
    this.#projectPending = false;
  }

  #catalog(id?: string, filter?: { scope?: SkillSourceScope; project_id?: string }): SkillCatalog {
    this.#reloadIfChanged();
    const result: SkillCatalog = { skills: [], diagnostics: [...this.#discoveryDiagnostics] };
    if (this.#loadError) result.diagnostics.push({ source_id: 'configuration', error: this.#loadError });
    if (this.#projectPending) result.diagnostics.push({ source_id: 'session-reader', error: 'Project skill discovery is pending' });
    const publishedDirectories = new Set<string>();
    const ordered = [...this.#sources.values()].sort((left, right) => Number(left.origin !== 'manual') - Number(right.origin !== 'manual'));
    for (const source of ordered) {
      const scan = scanSource(source);
      for (const skill of scan.skills) {
        if (source.origin !== 'manual' && publishedDirectories.has(skill.directory)) continue;
        publishedDirectories.add(skill.directory);
        if (filter?.scope && skill.summary.scope !== filter.scope) continue;
        if (filter?.project_id && skill.summary.project_id !== filter.project_id) continue;
        if (!id || source.id === id) result.skills.push(skill.summary);
      }
      if (scan.error && (!id || source.id === id)) result.diagnostics.push({ source_id: source.id, error: scan.error });
    }
    result.diagnostics = uniqueDiagnostics(result.diagnostics);
    return result;
  }

  async catalog(filter?: { scope?: SkillSourceScope; project_id?: string }): Promise<SkillCatalog> { return this.#catalog(undefined, filter); }

  async resolve(input: unknown): Promise<SkillResolveResult> {
    const parsed = validateResolveInput(input);
    const catalog = await this.catalog();
    const resolved: SkillResolvedSkill[] = [];
    const unresolved: SkillUnresolvedRequirement[] = [];
    const priority = (skill: SkillSummary): number[] => [
      skill.origin === 'manual' ? 0 : 1,
      parsed.project_id && skill.project_id === parsed.project_id ? 0 : 1,
      scopeRank(skill.scope),
    ];
    const samePriority = (left: SkillSummary, right: SkillSummary): boolean =>
      priority(left).every((value, index) => value === priority(right)[index]);
    for (const requirement of parsed.requirements) {
      let candidates = catalog.skills.filter(skill => {
        if (requirement.skill_id && skill.id !== requirement.skill_id) return false;
        if (requirement.name && skill.name !== requirement.name) return false;
        if (requirement.source_id && skill.source_id !== requirement.source_id) return false;
        if (requirement.revision && skill.revision !== requirement.revision) return false;
        return true;
      });
      if (!candidates.length) {
        const withoutRevision = requirement.revision
          ? catalog.skills.filter(skill => (!requirement.skill_id || skill.id === requirement.skill_id)
            && (!requirement.name || skill.name === requirement.name)
            && (!requirement.source_id || skill.source_id === requirement.source_id))
          : [];
        unresolved.push({ requirement, reason: withoutRevision.length ? 'revision_mismatch' : 'not_found',
          candidates: withoutRevision.slice(0, 20).map(skillAlternative) });
        continue;
      }
      candidates = [...candidates].sort((left, right) => {
        const leftPriority = priority(left), rightPriority = priority(right);
        for (let index = 0; index < leftPriority.length; index++) {
          const delta = leftPriority[index]! - rightPriority[index]!;
          if (delta) return delta;
        }
        return comparePaths(left.source_id, right.source_id) || comparePaths(left.id, right.id);
      });
      const chosen = candidates[0]!;
      if (candidates.length > 1 && samePriority(chosen, candidates[1]!)) {
        unresolved.push({ requirement, reason: 'ambiguous', candidates: candidates.slice(0, 20).map(skillAlternative) });
        continue;
      }
      const reason: SkillResolvedSkill['reason'] = requirement.skill_id ? 'exact_id'
        : requirement.revision ? 'revision_pin'
          : parsed.project_id && chosen.project_id === parsed.project_id && candidates.some(item => item.project_id !== parsed.project_id) ? 'project_precedence'
            : chosen.origin === 'manual' && candidates.some(item => item.origin !== 'manual') ? 'manual_precedence'
              : candidates.some(item => scopeRank(item.scope) !== scopeRank(chosen.scope)) ? 'scope_precedence' : 'deterministic';
      resolved.push({ ...chosen, directory_name: chosen.directory_name ?? chosen.name, reason,
        alternatives: candidates.filter(item => item.id !== chosen.id).slice(0, 20).map(skillAlternative) });
    }
    return { resolved, unresolved, diagnostics: catalog.diagnostics };
  }

  async verify(input: unknown): Promise<SkillVerifyResult> {
    if (!object(input) || Object.keys(input).some(key => !['cwd', 'lock', 'deep'].includes(key))) failure('Invalid verify input');
    const cwd = verifyCwd(input.cwd);
    const lock = validateLock(input.lock);
    if (input.deep !== undefined && typeof input.deep !== 'boolean') failure('verify.deep must be a boolean');
    const deep = input.deep === true;
    const catalog = deep ? await this.catalog() : { skills: [], diagnostics: [] };
    const items: SkillVerifyItem[] = [];
    const diagnostics: SkillCatalog['diagnostics'] = [];
    const root = path.join(cwd, '.agents', 'skills');
    const expectedNames = new Set(lock?.skills.map(entry => entry.directory_name) ?? []);
    const entries: Array<{ name: string; directory_name: string; revision?: string; local_sha256?: string; source_id?: string }> =
      lock?.skills ?? workspaceSkillNames(cwd).map(name => ({ name, directory_name: name }));
    if (lock && new Set(lock.skills.map(entry => entry.directory_name)).size !== lock.skills.length) failure('Skill lock contains duplicate directory_name entries');
    if (deep) {
      if (entries.length > MAX_VERIFY_DEEP_SKILLS) failure(`Deep verification supports at most ${MAX_VERIFY_DEEP_SKILLS} skills`);
      const declaredBytes = lock?.skills.reduce((sum, entry) => sum + (entry.total_bytes ?? 0), 0) ?? 0;
      if (declaredBytes > MAX_VERIFY_DEEP_BYTES) failure('Deep verification exceeds the 32 MiB declared-size budget');
    }
    const deepScans = new Map<string, ScanResult>();
    for (const entry of entries) {
      const target = path.join(root, entry.directory_name);
      let stat: fs.Stats | undefined;
      try { stat = fs.lstatSync(target); } catch (error) { if (!object(error) || error.code !== 'ENOENT') throw error; }
      if (!stat) { items.push({ name: entry.name, directory_name: entry.directory_name, ...(entry.revision ? { expected_revision: entry.revision } : {}), state: 'missing' }); continue; }
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        items.push({ name: entry.name, directory_name: entry.directory_name, ...(entry.revision ? { expected_revision: entry.revision } : {}), state: 'foreign' });
        continue;
      }
      const marker = readCopyMarker(target);
      const local = hashLocalSkillDirectory(target);
      if (!marker) {
        items.push({ name: entry.name, directory_name: entry.directory_name, ...(entry.revision ? { expected_revision: entry.revision } : {}), state: 'unmanaged' });
        continue;
      }
      const actualRevision = marker.revision;
      if (entry.revision && marker.revision !== entry.revision) {
        items.push({ name: entry.name, directory_name: entry.directory_name, expected_revision: entry.revision, actual_revision: actualRevision,
          ...(local ? { local_sha256: local.digest } : {}), state: 'revision_changed' });
        continue;
      }
      if (entry.local_sha256 && marker.local_sha256 !== entry.local_sha256) {
        items.push({ name: entry.name, directory_name: entry.directory_name, ...(entry.revision ? { expected_revision: entry.revision } : {}),
          actual_revision: actualRevision, ...(local ? { local_sha256: local.digest } : {}), state: 'modified' });
        continue;
      }
      if (!local || local.digest !== marker.local_sha256) {
        items.push({ name: entry.name, directory_name: entry.directory_name, ...(entry.revision ? { expected_revision: entry.revision } : {}),
          actual_revision: actualRevision, ...(local ? { local_sha256: local.digest } : {}), state: local ? 'modified' : 'foreign' });
        continue;
      }
      if (deep && entry.revision) {
        const sources = catalog.skills.filter(skill => skill.name === entry.name && skill.revision === entry.revision
          && (!entry.source_id || skill.source_id === entry.source_id));
        if (sources.length !== 1) {
          items.push({ name: entry.name, directory_name: entry.directory_name, expected_revision: entry.revision,
            actual_revision: actualRevision, local_sha256: local.digest, state: 'source_unavailable' });
          continue;
        }
        const sourceId = sources[0]!.source_id;
        let scan = deepScans.get(sourceId);
        if (!scan) {
          const source = [...this.#sources.values()].find(item => item.id === sourceId);
          if (!source) {
            items.push({ name: entry.name, directory_name: entry.directory_name, expected_revision: entry.revision,
              actual_revision: actualRevision, local_sha256: local.digest, state: 'source_unavailable' });
            continue;
          }
          scan = scanSource(source);
          deepScans.set(sourceId, scan);
          if (scan.error) diagnostics.push({ source_id: sourceId, error: scan.error });
        }
        const sourceSkill = scan.skills.find(skill => skill.summary.id === sources[0]!.id);
        if (!sourceSkill) {
          items.push({ name: entry.name, directory_name: entry.directory_name, expected_revision: entry.revision,
            actual_revision: actualRevision, local_sha256: local.digest, state: 'source_unavailable' });
          continue;
        }
        const expected = new Map(sourceSkill.files.map(file => [file.path, file.digest!]));
        const actual = local.file_digests;
        const filesMissing = [...expected.keys()].filter(file => !(file in actual)).sort(comparePaths);
        const filesExtra = Object.keys(actual).filter(file => !expected.has(file)).sort(comparePaths);
        const changed = [...expected].some(([file, digest]) => file in actual && actual[file] !== digest);
        items.push({ name: entry.name, directory_name: entry.directory_name, expected_revision: entry.revision,
          actual_revision: actualRevision, local_sha256: local.digest,
          state: filesMissing.length || filesExtra.length || changed ? 'modified' : 'ok',
          ...(filesMissing.length ? { files_missing: filesMissing } : {}), ...(filesExtra.length ? { files_extra: filesExtra } : {}) });
        continue;
      }
      items.push({ name: entry.name, directory_name: entry.directory_name, ...(entry.revision ? { expected_revision: entry.revision } : {}),
        actual_revision: actualRevision, local_sha256: local.digest, state: 'ok' });
    }
    if (lock) {
      for (const name of workspaceSkillNames(cwd)) {
        if (expectedNames.has(name)) continue;
        items.push({ name, directory_name: name, state: 'foreign' });
      }
    }
    const summary = { ok: 0, drift: 0, missing: 0, foreign: 0, unmanaged: 0 };
    for (const item of items) {
      if (item.state === 'ok') summary.ok++;
      else if (item.state === 'missing') summary.missing++;
      else if (item.state === 'foreign') summary.foreign++;
      else if (item.state === 'unmanaged') summary.unmanaged++;
      else summary.drift++;
    }
    return { status: items.some(item => item.state !== 'ok') ? 'drift' : 'ok', items, summary, diagnostics };
  }

  async read(id: string, revision: string, resource?: string): Promise<SkillReadResult> {
    this.#reloadIfChanged();
    if (this.#loadError) failure(this.#loadError, 500);
    if (typeof revision !== 'string' || !revision) failure('A skill revision is required');
    if (resource !== undefined && (typeof resource !== 'string' || !validResource(resource))) failure('Invalid or excluded skill resource path');
    const source = [...this.#sources.values()].find(item => id.startsWith(`${item.id}:`));
    if (!source) failure('Skill was not found', 404);
    const scan = scanSource(source);
    const skill = scan.skills.find(item => item.summary.id === id);
    if (!skill) failure('Skill was not found', 404);
    if (skill.summary.revision !== revision) failure('Skill revision changed; search or refresh the catalog before reading', 409);
    const selected = resource ?? skill.entry;
    const file = skill.files.find(item => item.path === selected);
    if (!file) failure('Skill resource was not found', 404);
    try {
      const real = fs.realpathSync(file.absolute);
      if (!inside(skill.directory, real) || fs.lstatSync(file.absolute).isSymbolicLink()) failure('Skill resource leaves its package directory');
      const buffer = readBounded(real);
      if (createHash('sha256').update(buffer).digest('hex') !== file.digest) failure('Skill resource changed while reading; refresh the catalog', 409);
      const after = packageAt(skill.directory, source, '.', projectIdForSource(source));
      if (!after || after.summary.revision !== revision) failure('Skill revision changed while reading; refresh the catalog', 409);
      let encoding: SkillReadResult['encoding'] = 'utf8';
      let content: string;
      try {
        if (buffer.includes(0)) throw new Error('binary');
        content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch { encoding = 'base64'; content = buffer.toString('base64'); }
      const { description: _description, ...summary } = skill.summary;
      return { ...summary, resource: selected, content, encoding,
        resources: skill.files.map(item => ({ path: item.path, bytes: item.bytes, sha256: item.digest! })) };
    } catch (error) {
      if (error instanceof SkillSourceError) throw error;
      failure(safeError(error), 503);
    }
  }
}
