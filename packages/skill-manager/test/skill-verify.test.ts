import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { copySkillToWorkspace } from '../src/copy.js';
import { SkillSourceManager, type SkillLock } from '../src/manager.js';
import { hashLocalSkillDirectory, SKILL_COPY_MARKER } from '../src/package-files.js';

function fixture(t: { after: (fn: () => void) => void }): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-verify-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function skill(dir: string, name: string, body = 'Guide'): void {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} description\n---\n${body}\n`);
}

async function setup(t: { after: (fn: () => void) => void }) {
  const root = fixture(t);
  const source = path.join(root, 'source');
  const cwd = path.join(root, 'workspace');
  skill(path.join(source, 'alpha'), 'alpha', 'v1');
  fs.mkdirSync(cwd, { recursive: true });
  const manager = new SkillSourceManager({ storagePath: false, autoDiscover: false });
  await manager.add({ name: 'local', dir: source });
  const item = (await manager.catalog()).skills[0]!;
  const copied = await copySkillToWorkspace({ skillId: item.id, revision: item.revision, cwd, manager });
  const lock: SkillLock = {
    version: 1,
    protocol: 'dreammate.skills.v1',
    generator: 'test',
    skills: [{
      name: item.name,
      directory_name: copied.directory_name,
      revision: item.revision,
      source_id: item.source_id,
      origin: item.origin,
      entry: item.entry,
      files_count: item.files_count,
      total_bytes: item.total_bytes,
      local_sha256: copied.local_sha256,
      pinned: true,
    }],
  };
  return { root, source, cwd, manager, item, copied, lock };
}

test('verify reports ok for a locked copy and never writes during verification', async t => {
  const f = await setup(t);
  const before = fs.readFileSync(path.join(f.copied.target_dir, 'SKILL.md'));
  const result = await f.manager.verify({ cwd: f.cwd, lock: f.lock, deep: true });
  assert.equal(result.status, 'ok');
  assert.equal(result.items[0]!.state, 'ok');
  assert.equal(result.summary.ok, 1);
  assert.deepEqual(fs.readFileSync(path.join(f.copied.target_dir, 'SKILL.md')), before);
});

test('verify distinguishes modified, missing, unmanaged and foreign workspace entries', async t => {
  const f = await setup(t);
  fs.appendFileSync(path.join(f.copied.target_dir, 'SKILL.md'), 'local edit');
  const modified = await f.manager.verify({ cwd: f.cwd, lock: f.lock });
  assert.equal(modified.items.find(item => item.directory_name === 'alpha')!.state, 'modified');

  fs.rmSync(path.join(f.copied.target_dir, 'SKILL.md'));
  const missingFile = await f.manager.verify({ cwd: f.cwd, lock: f.lock });
  assert.equal(missingFile.items.find(item => item.directory_name === 'alpha')!.state, 'modified');

  fs.rmSync(f.copied.target_dir, { recursive: true, force: true });
  skill(path.join(f.cwd, '.agents', 'skills', 'alpha'), 'alpha', 'replacement');
  const unmanaged = await f.manager.verify({ cwd: f.cwd, lock: f.lock });
  assert.equal(unmanaged.items.find(item => item.directory_name === 'alpha')!.state, 'unmanaged');

  fs.rmSync(path.join(f.cwd, '.agents', 'skills', 'alpha'), { recursive: true, force: true });
  const missing = await f.manager.verify({ cwd: f.cwd, lock: f.lock });
  assert.equal(missing.items.find(item => item.directory_name === 'alpha')!.state, 'missing');

  skill(path.join(f.cwd, '.agents', 'skills', 'foreign'), 'foreign');
  const foreign = await f.manager.verify({ cwd: f.cwd, lock: f.lock });
  assert.equal(foreign.items.find(item => item.directory_name === 'foreign')!.state, 'foreign');
});

test('verify detects revision changes against an older lock and supports marker-only mode', async t => {
  const f = await setup(t);
  skill(path.join(f.source, 'alpha'), 'alpha', 'v2');
  const updated = (await f.manager.catalog()).skills[0]!;
  await copySkillToWorkspace({ skillId: updated.id, revision: updated.revision, cwd: f.cwd, manager: f.manager });
  const drifted = await f.manager.verify({ cwd: f.cwd, lock: f.lock });
  assert.equal(drifted.items[0]!.state, 'revision_changed');
  assert.equal(drifted.items[0]!.expected_revision, f.item.revision);
  assert.equal(drifted.items[0]!.actual_revision, updated.revision);

  const markerOnly = await f.manager.verify({ cwd: f.cwd });
  assert.equal(markerOnly.status, 'ok');
  assert.equal(markerOnly.items[0]!.state, 'ok');
});

test('deep verify reports file-level missing and extra paths after marker refresh', async t => {
  const f = await setup(t);
  const extra = path.join(f.copied.target_dir, 'extra.txt');
  fs.writeFileSync(extra, 'extra');
  const refreshMarker = () => {
    const local = hashLocalSkillDirectory(f.copied.target_dir)!;
    const markerPath = path.join(f.copied.target_dir, SKILL_COPY_MARKER);
    const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8'));
    marker.local_sha256 = local.digest;
    fs.writeFileSync(markerPath, JSON.stringify(marker));
    f.lock.skills[0]!.local_sha256 = local.digest;
  };
  refreshMarker();
  const withExtra = await f.manager.verify({ cwd: f.cwd, lock: f.lock, deep: true });
  assert.equal(withExtra.items[0]!.state, 'modified');
  assert.deepEqual(withExtra.items[0]!.files_extra, ['extra.txt']);

  fs.rmSync(extra);
  fs.rmSync(path.join(f.copied.target_dir, 'SKILL.md'));
  refreshMarker();
  const withMissing = await f.manager.verify({ cwd: f.cwd, lock: f.lock, deep: true });
  assert.equal(withMissing.items[0]!.state, 'modified');
  assert.deepEqual(withMissing.items[0]!.files_missing, ['SKILL.md']);
});

test('deep verify enforces budgets and reports unavailable sources explicitly', async t => {
  const f = await setup(t);
  const unavailable: SkillLock = { version: 1, skills: [{ ...f.lock.skills[0]!, source_id: 'skills-missing' }] };
  const sourceResult = await f.manager.verify({ cwd: f.cwd, lock: unavailable, deep: true });
  assert.equal(sourceResult.items[0]!.state, 'source_unavailable');
  assert.equal(sourceResult.summary.drift, 1);

  const oversized: SkillLock = { version: 1, skills: Array.from({ length: 17 }, (_, index) => ({
    name: `skill-${index}`, directory_name: `skill-${index}`, revision: '0'.repeat(64),
  })) };
  await assert.rejects(() => f.manager.verify({ cwd: f.cwd, lock: oversized, deep: true }), /at most 16/);
  const tooManyBytes: SkillLock = { version: 1, skills: [{ ...f.lock.skills[0]!, total_bytes: 32 * 1024 * 1024 + 1 }] };
  await assert.rejects(() => f.manager.verify({ cwd: f.cwd, lock: tooManyBytes, deep: true }), /32 MiB/);
});

test('verify rejects unsafe locks and paths before reading workspace contents', async t => {
  const f = await setup(t);
  await assert.rejects(() => f.manager.verify({ cwd: f.cwd, lock: { version: 2, skills: [] } }));
  await assert.rejects(() => f.manager.verify({ cwd: f.cwd, lock: { version: 1, skills: [{ name: 'alpha', directory_name: '../alpha', revision: '0'.repeat(64) }] } }));
  await assert.rejects(() => f.manager.verify({ cwd: f.cwd, lock: { version: 1, skills: [{ name: 'alpha', directory_name: 'alpha', revision: 'bad' }] } }));
  await assert.rejects(() => f.manager.verify({ cwd: path.join(f.cwd, 'missing') }));
});
