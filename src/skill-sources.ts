/** Public wire types for the dreammate.skills.v1 service protocol. */
export interface SkillSummary {
  id: string;
  source_id: string;
  name: string;
  description: string;
  revision: string;
  compatibility?: string;
  scope?: 'user' | 'system' | 'project';
  /** Phase B-1 §3.5 三级可见域：project / shared / global（由旧 scope 规范映射）。 */
  visibilityScope?: 'project' | 'shared' | 'global';
  /** 仅 project 级 Skill 的规范化 project 根目录绝对路径（realpath）。 */
  project_root?: string;
  /** SKILL.md frontmatter 的 tags（已清洗，最多 16 个，单 tag <= 64 字符）。 */
  tags?: string[];
}
