import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectIdOf, SkillSourceManager } from '../src/manager.js';

function skill(dir: string, name: string): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} description\n---\n${name}\n`);
}

test('project scope uses the longest conventional root suffix for every supported layout', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-project-roots-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const layouts = ['.agents/skills', '_agents/skills', 'skills'];
  const sources = layouts.map((layout, index) => {
    const project = path.join(root, `project-${index}`);
    const dir = path.join(project, layout);
    skill(path.join(dir, `skill-${index}`), `skill-${index}`);
    return {
      id: `skills-auto-project-${index}`,
      name: `auto-project-${index}`,
      dir,
      origin: 'shared',
      scope: 'project',
      project_root: fs.realpathSync(project),
    };
  });
  const storagePath = path.join(root, 'skill-sources.json');
  fs.writeFileSync(storagePath, JSON.stringify({ version: 1, sources }));
  const manager = new SkillSourceManager({ storagePath });
  for (let index = 0; index < layouts.length; index++) {
    const projectId = projectIdOf(path.join(root, `project-${index}`));
    const filtered = await manager.catalog({ scope: 'project', project_id: projectId });
    assert.equal(filtered.skills.length, 1);
    assert.equal(filtered.skills[0]!.name, `skill-${index}`);
    assert.equal(filtered.skills[0]!.project_id, projectId);
  }
});

test('project scope is derived from conventional roots without changing source configuration', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-project-scope-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const sourceDir = path.join(project, '.agents', 'skills');
  skill(path.join(sourceDir, 'alpha'), 'alpha');
  const storagePath = path.join(root, 'skill-sources.json');
  const realProject = fs.realpathSync(project);
  fs.writeFileSync(storagePath, JSON.stringify({ version: 1, sources: [{
    id: 'skills-auto-project', name: 'auto-project', dir: sourceDir, origin: 'shared', scope: 'project', project_root: realProject,
  }] }));
  const manager = new SkillSourceManager({ storagePath });
  const projectId = projectIdOf(project);
  const all = await manager.catalog();
  assert.equal(all.skills.length, 1);
  assert.equal(all.skills[0]!.project_id, projectId);
  assert.equal(all.skills[0]!.project_root, realProject);
  assert.equal(all.skills[0]!.visibilityScope, 'project');
  assert.equal(all.skills[0]!.scope, 'project');
  assert.equal(all.skills[0]!.origin, 'shared');
  assert.equal(all.skills[0]!.entry, 'SKILL.md');
  assert.equal(all.skills[0]!.directory_name, 'alpha');
  assert.equal(all.skills[0]!.files_count, 1);
  assert.ok(all.skills[0]!.total_bytes! > 0);
  assert.deepEqual((await manager.catalog({ scope: 'project', project_id: projectId })).skills, all.skills);
  assert.deepEqual((await manager.catalog({ scope: 'user' })).skills, []);
  assert.deepEqual((await manager.catalog({ project_id: '0'.repeat(20) })).skills, []);
  const stored = JSON.parse(fs.readFileSync(storagePath, 'utf8')) as { sources: Array<Record<string, unknown>> };
  assert.deepEqual(Object.keys(stored.sources[0]!).sort(), ['dir', 'id', 'name', 'origin', 'project_root', 'scope']);
});
