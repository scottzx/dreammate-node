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
