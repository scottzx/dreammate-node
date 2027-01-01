/** Public wire types for the dreammate.skills.v1 service protocol. */
export type SkillSourceOrigin = 'manual' | 'shared' | 'session-reader';
export type SkillSourceScope = 'user' | 'system' | 'project';

export interface SkillSummary {
  id: string;
  source_id: string;
  name: string;
  description: string;
  revision: string;
  compatibility?: string;
  scope?: SkillSourceScope;
  /** Phase B-1 §3.5 三级可见域：project / shared / global（由旧 scope 规范映射）。 */
  visibilityScope?: 'project' | 'shared' | 'global';
  /** 仅 project 级 Skill 的规范化 project 根目录绝对路径（realpath）。 */
  project_root?: string;
  /** SKILL.md frontmatter 的 tags（已清洗，最多 16 个，单 tag <= 64 字符）。 */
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

export interface SkillResolveParams {
  requirements: SkillResolveRequirement[];
  project_id?: string;
  policy?: 'pinned' | 'prefer_project';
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
