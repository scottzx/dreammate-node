import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const SKILL_COPY_MARKER = '.dreammate-skill-copy.json';
export const SKILL_COPY_OWNER = '@1agents/skill-manager';

export const MAX_PACKAGE_FILES = 2_000;
export const MAX_FILE_BYTES = 8 * 1024 * 1024;
export const MAX_PACKAGE_BYTES = 32 * 1024 * 1024;

export interface CopyMarker {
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

export interface FetchedFile {
  path: string;
  buffer: Buffer;
}

export function comparePaths(left: string, right: string): number {
  return Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8'));
}

export function isValidSkillDirectoryName(name: string): boolean {
  return Boolean(name) && name.length <= 128 && name.trim() === name
    && name !== '.' && name !== '..' && !name.startsWith('.')
    && !/[\\/\0:*?"<>|]/.test(name);
}

export function computeFilesDigest(files: readonly FetchedFile[]): string {
  const hash = createHash('sha256');
  const sorted = [...files].sort((a, b) => comparePaths(a.path, b.path));
  for (const file of sorted) {
    hash.update(`${file.path}\0${file.buffer.length}\0`).update(file.buffer);
  }
  return hash.digest('hex');
}

/**
 * Hash a copied skill using the same rules as `copy`: dotfiles are omitted and
 * symlinks are rejected. The manager's published revision deliberately has a
 * different exclusion policy, so callers must not assume the two digests are
 * interchangeable for every package shape.
 */
export function hashLocalSkillDirectory(directory: string): { digest: string; files: string[]; totalBytes: number; file_digests: Record<string, string> } | undefined {
  const files: FetchedFile[] = [];
  const fileDigests: Record<string, string> = {};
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
        fileDigests[rel] = createHash('sha256').update(buffer).digest('hex');
      } else {
        return false;
      }
    }
    return true;
  };
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(directory);
  } catch {
    return undefined;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) return undefined;
  if (!walk(directory, '')) return undefined;
  return {
    digest: computeFilesDigest(files),
    files: files.map(file => file.path).sort(comparePaths),
    totalBytes,
    file_digests: fileDigests,
  };
}

export function readCopyMarker(directory: string): CopyMarker | undefined {
  const markerPath = path.join(directory, SKILL_COPY_MARKER);
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(markerPath);
  } catch {
    return undefined;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as Partial<CopyMarker>;
    if (parsed && parsed.owner === SKILL_COPY_OWNER && parsed.version === 1
      && typeof parsed.skill_id === 'string' && typeof parsed.revision === 'string'
      && typeof parsed.local_sha256 === 'string') {
      return parsed as CopyMarker;
    }
  } catch {
    // A corrupted marker is unmanaged, never a reason to execute or trust it.
  }
  return undefined;
}
