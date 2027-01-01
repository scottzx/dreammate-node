import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { projectIdOf, SkillSourceManager } from '../src/manager.js';

function fixture(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-resolve-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function skill(dir: string, name: string, body = 'Guide'): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`);
}

test('resolve pins exact revisions and is deterministic without relevance ranking', async t => {
  const root = fixture(t);
  const source = path.join(root, 'source');
  skill(path.join(source, 'alpha'), 'alpha', 'v1');
  const manager = new SkillSourceManager({ storagePath: false, autoDiscover: false });
  await manager.add({ name: 'local', dir: source });
  const first = (await manager.catalog()).skills[0]!;
  const input = { requirements: [{ name: 'alpha', revision: first.revision }], policy: 'pinned' as const };
  const one = await manager.resolve(input);
  const two = await manager.resolve(input);
  assert.deepEqual(one, two);
  assert.equal(one.unresolved.length, 0);
  assert.equal(one.resolved[0]!.revision, first.revision);
  assert.equal(one.resolved[0]!.reason, 'revision_pin');
  assert.equal(one.resolved[0]!.directory_name, 'alpha');
  assert.equal(one.resolved[0]!.files_count, 1);
  assert.ok(one.resolved[0]!.total_bytes! > 0);
  assert.ok(!JSON.stringify(one).includes(root));
});

test('resolve prefers an explicitly matching project and reports same-priority ambiguity', async t => {
  const root = fixture(t);
  const project = path.join(root, 'project');
  const shared = path.join(root, 'shared');
  skill(path.join(project, '.agents', 'skills', 'alpha'), 'alpha', 'project');
  skill(path.join(shared, 'alpha'), 'alpha', 'shared');
  const manager = new SkillSourceManager({ storagePath: false, autoDiscover: false });
  await manager.add({ name: 'project', project });
  await manager.add({ name: 'shared', dir: shared });
  const projectId = projectIdOf(project);
  const selected = await manager.resolve({ requirements: [{ name: 'alpha' }], project_id: projectId, policy: 'prefer_project' });
  assert.equal(selected.unresolved.length, 0);
  assert.equal(selected.resolved[0]!.project_id, projectId);
  assert.equal(selected.resolved[0]!.reason, 'project_precedence');

  const ambiguous = await manager.resolve({ requirements: [{ name: 'alpha' }] });
  assert.equal(ambiguous.resolved.length, 0);
  assert.equal(ambiguous.unresolved[0]!.reason, 'ambiguous');
  assert.equal(ambiguous.unresolved[0]!.candidates.length, 2);
});

test('resolve distinguishes missing skills from revision mismatches and validates input', async t => {
  const root = fixture(t);
  skill(path.join(root, 'alpha'), 'alpha');
  const manager = new SkillSourceManager({ storagePath: false, autoDiscover: false });
  await manager.add({ name: 'local', dir: root });
  const item = (await manager.catalog()).skills[0]!;
  const mismatch = await manager.resolve({ requirements: [{ name: 'alpha', revision: '0'.repeat(64) }] });
  assert.equal(mismatch.unresolved[0]!.reason, 'revision_mismatch');
  const missing = await manager.resolve({ requirements: [{ name: 'missing' }] });
  assert.equal(missing.unresolved[0]!.reason, 'not_found');
  await assert.rejects(() => manager.resolve({ requirements: [] }));
  await assert.rejects(() => manager.resolve({ requirements: [{ name: 'alpha' }], policy: 'pinned' }));
  await assert.rejects(() => manager.resolve({ requirements: [{ name: 'alpha', revision: 'bad' }] }));
  await assert.rejects(() => manager.resolve({ requirements: Array.from({ length: 65 }, (_, index) => ({ name: `skill-${index}` })) }), /1–64/);
  await assert.rejects(() => manager.resolve({ requirements: [{ name: 'alpha' }], project_id: 'bad' }));
  assert.equal((await manager.resolve({ requirements: [{ skill_id: item.id }] })).resolved[0]!.id, item.id);
});
