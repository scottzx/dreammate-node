import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { SkillSourceManager } from '../src/index.js';

function fixture(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-metadata-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function skill(dir: string, name = path.basename(dir), extra = ''): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'),
    `---\nname: ${name}\ndescription: Use ${name} for this task.\n${extra}---\n\nInstructions for ${name}.\n`);
}

function provider(dir: string, workspace: string): string {
  const command = path.join(dir, 'session-provider.mjs');
  fs.writeFileSync(command, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify(${JSON.stringify({ projects: [{ workspace }], hasMore: false })}));\n`, { mode: 0o755 });
  return command;
}

test('visibilityScope maps project, user and system sources and only project skills expose project_root', async t => {
  const dir = fixture(t);
  const home = path.join(dir, 'home');
  skill(path.join(home, '.agents', 'skills', 'user-skill'), 'user-skill');
  skill(path.join(home, '.codex', 'skills', '.system', 'system-skill'), 'system-skill');
  const project = path.join(dir, 'project');
  skill(path.join(project, 'skills', 'project-skill'), 'project-skill');
  const plain = path.join(dir, 'plain');
  skill(plain, 'plain-skill');

  const manager = new SkillSourceManager({ storagePath: false, discovery: { home, env: {}, platform: 'win32', projects: false } });
  await manager.discover();
  await manager.add({ name: 'manual-project', project });
  await manager.add({ name: 'manual-dir', dir: plain });

  const byName = new Map((await manager.catalog()).skills.map(item => [item.name, item]));
  const user = byName.get('user-skill')!;
  assert.equal(user.scope, 'user');
  assert.equal(user.visibilityScope, 'shared');
  assert.equal('project_root' in user, false);

  const system = byName.get('system-skill')!;
  assert.equal(system.scope, 'system');
  assert.equal(system.visibilityScope, 'global');
  assert.equal('project_root' in system, false);

  const projectSkill = byName.get('project-skill')!;
  assert.equal(projectSkill.visibilityScope, 'project');
  assert.equal(projectSkill.project_root, fs.realpathSync(project));

  const plainSkill = byName.get('plain-skill')!;
  assert.equal(plainSkill.visibilityScope, 'shared');
  assert.equal('project_root' in plainSkill, false);

  const manualProjectSource = (await manager.list()).find(source => source.name === 'manual-project')!;
  assert.equal(manualProjectSource.project_root, fs.realpathSync(project));
});

test('session-reader project sources expose a realpath-normalized project_root', async t => {
  const dir = fixture(t);
  const home = path.join(dir, 'home');
  fs.mkdirSync(home);
  const project = path.join(dir, 'project');
  skill(path.join(project, 'skills', 'auto-project'), 'auto-project');
  fs.mkdirSync(path.join(project, '.git'));
  const sessionCommand = provider(dir, project);
  const manager = new SkillSourceManager({ storagePath: false, discovery: { home, env: {}, platform: 'win32', projects: true } });
  const result = await manager.discover({ projects: true, sessionCommand });
  assert.equal(result.project_status, 'ok');
  const item = (await manager.catalog()).skills.find(candidate => candidate.name === 'auto-project')!;
  assert.equal(item.visibilityScope, 'project');
  assert.equal(item.project_root, fs.realpathSync(project));
  const source = (await manager.list()).find(candidate => candidate.origin === 'session-reader')!;
  assert.equal(source.project_root, fs.realpathSync(project));
});

test('frontmatter tags support inline arrays, multiline block lists and SKILL.remote.md', async t => {
  const dir = fixture(t);
  skill(path.join(dir, 'inline'), 'inline', 'tags: [alpha, beta, "gamma delta"]\n');
  skill(path.join(dir, 'block'), 'block', 'tags:\n  - one\n  - two\n');
  fs.mkdirSync(path.join(dir, 'remote'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'remote', 'SKILL.remote.md'),
    '---\nname: remote\ndescription: Remote skill description\ntags: [remote, "two words"]\n---\nbody');

  const manager = new SkillSourceManager({ storagePath: false });
  await manager.add({ name: 'tags', dir });
  const byName = new Map((await manager.catalog()).skills.map(item => [item.name, item]));
  assert.deepEqual(byName.get('inline')!.tags, ['alpha', 'beta', 'gamma delta']);
  assert.deepEqual(byName.get('block')!.tags, ['one', 'two']);
  assert.deepEqual(byName.get('remote')!.tags, ['remote', 'two words']);
});

test('frontmatter tags are trimmed, deduplicated, bounded to 16 and drop invalid values', async t => {
  const dir = fixture(t);
  const long = 'x'.repeat(65);
  const max = 'y'.repeat(64);
  skill(path.join(dir, 'cleaning'), 'cleaning', `tags: [  spaced  , spaced, "", ${long}, ${max} ]\n`);
  const many = Array.from({ length: 20 }, (_, index) => `tag-${index}`).join(', ');
  skill(path.join(dir, 'many'), 'many', `tags: [${many}]\n`);

  const manager = new SkillSourceManager({ storagePath: false });
  await manager.add({ name: 'bounds', dir });
  const byName = new Map((await manager.catalog()).skills.map(item => [item.name, item]));
  assert.deepEqual(byName.get('cleaning')!.tags, ['spaced', max]);
  assert.deepEqual(byName.get('many')!.tags, Array.from({ length: 16 }, (_, index) => `tag-${index}`));
});

test('malformed or non-array tags never fail the skill scan and omit the tags field', async t => {
  const dir = fixture(t);
  skill(path.join(dir, 'broken'), 'broken', 'tags: [unterminated\n');
  skill(path.join(dir, 'scalar'), 'scalar', 'tags: 42\n');
  skill(path.join(dir, 'map'), 'map', 'tags: {a: b}\n');
  skill(path.join(dir, 'absent'), 'absent');

  const manager = new SkillSourceManager({ storagePath: false });
  await manager.add({ name: 'invalid-tags', dir });
  const catalog = await manager.catalog();
  assert.deepEqual(catalog.skills.map(item => item.name).sort(), ['absent', 'broken', 'map', 'scalar']);
  assert.deepEqual(catalog.diagnostics, []);
  for (const item of catalog.skills) assert.equal('tags' in item, false);
});

test('project_root is persisted with the source configuration and survives a reload', async t => {
  const dir = fixture(t);
  const project = path.join(dir, 'project');
  skill(path.join(project, 'skills', 'persisted-project'), 'persisted-project');
  const storagePath = path.join(dir, 'skill-sources.json');
  const manager = new SkillSourceManager({ storagePath });
  await manager.add({ name: 'persisted-project', project });
  const restored = new SkillSourceManager({ storagePath });
  const item = (await restored.catalog()).skills[0]!;
  assert.equal(item.visibilityScope, 'project');
  assert.equal(item.project_root, fs.realpathSync(project));
  assert.equal((await restored.list())[0]!.project_root, fs.realpathSync(project));
});
