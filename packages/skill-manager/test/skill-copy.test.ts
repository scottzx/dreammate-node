import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { copySkillToWorkspace, SKILL_COPY_MARKER } from '../src/copy.js';
import { SkillSourceManager } from '../src/manager.js';
import { serveSkillService } from '../src/service.js';

const cliEntry = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const loader = import.meta.resolve('tsx');

function computeRevision(files: Record<string, Buffer>): string {
  const hash = createHash('sha256');
  const keys = Object.keys(files).sort((a, b) => Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')));
  for (const key of keys) {
    const buf = files[key]!;
    hash.update(`${key}\0${buf.length}\0`).update(buf);
  }
  return hash.digest('hex');
}

async function withServer(handler: RequestListener, body: (url: string) => Promise<void>) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    await body(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
}

test('copy submodule copies local skills via SkillSourceManager and enforces modification protection', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-manager-copy-local-'));
  const sourceDir = path.join(root, 'source', 'cad-scene');
  const callerPwd = path.join(root, 'workspace');
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  const binaryAsset = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff]);
  await fs.mkdir(path.join(sourceDir, 'references'), { recursive: true });
  await fs.mkdir(path.join(sourceDir, 'assets'), { recursive: true });
  await fs.mkdir(callerPwd, { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'SKILL.md'), '---\nname: cad-scene\ndescription: Build CAD scenes\n---\n# Guide v1\n');
  await fs.writeFile(path.join(sourceDir, 'references', 'guide.md'), '# Reference v1\n');
  await fs.writeFile(path.join(sourceDir, 'assets', 'thumb.bin'), binaryAsset);

  const manager = new SkillSourceManager({ storagePath: false, autoDiscover: false });
  await manager.add({ name: 'local', dir: path.join(root, 'source') });
  const card1 = (await manager.catalog()).skills[0]!;

  // 1. First copy into <callerPwd>/.agents/skills/cad-scene
  const copied = await copySkillToWorkspace({
    skillId: card1.id,
    revision: card1.revision,
    cwd: callerPwd,
    manager,
  });
  assert.equal(copied.status, 'copied');
  assert.equal(copied.local_sha256, card1.revision);
  assert.equal(copied.target_dir, path.join(callerPwd, '.agents', 'skills', 'cad-scene'));
  assert.deepEqual(copied.files, ['SKILL.md', 'assets/thumb.bin', 'references/guide.md']);
  assert.deepEqual(await fs.readFile(path.join(copied.target_dir, 'assets', 'thumb.bin')), binaryAsset);
  const marker = JSON.parse(await fs.readFile(path.join(copied.target_dir, SKILL_COPY_MARKER), 'utf8')) as Record<string, unknown>;
  assert.equal(marker.revision, card1.revision);
  assert.equal(marker.local_sha256, card1.revision);
  assert.equal(copied.local_sha256, marker.local_sha256);

  // Re-scanning copied workspace must yield identical revision (.dreammate-skill-copy.json ignored)
  const verifier = new SkillSourceManager({ storagePath: false, autoDiscover: false });
  await verifier.add({ name: 'copied-ws', project: callerPwd });
  assert.equal((await verifier.catalog()).skills[0]!.revision, card1.revision);

  // 2. Repeat copy at same revision is idempotent up_to_date
  const same = await copySkillToWorkspace({
    skillId: card1.id,
    revision: card1.revision,
    cwd: callerPwd,
    manager,
  });
  assert.equal(same.status, 'up_to_date');

  // 3. Updating source upgrades unmodified copy cleanly (and drops deleted files)
  await fs.writeFile(path.join(sourceDir, 'SKILL.md'), '---\nname: cad-scene\ndescription: Build CAD scenes\n---\n# Guide v2\n');
  await fs.rm(path.join(sourceDir, 'assets', 'thumb.bin'));
  const card2 = (await manager.catalog()).skills[0]!;
  assert.notEqual(card2.revision, card1.revision);

  const updated = await copySkillToWorkspace({
    skillId: card2.id,
    revision: card2.revision,
    cwd: callerPwd,
    manager,
  });
  assert.equal(updated.status, 'updated');
  assert.equal(await fs.readFile(path.join(copied.target_dir, 'SKILL.md'), 'utf8'), '---\nname: cad-scene\ndescription: Build CAD scenes\n---\n# Guide v2\n');
  await assert.rejects(() => fs.access(path.join(copied.target_dir, 'assets', 'thumb.bin')));

  // 4. Locally modified copy refuses overwrite unless overwrite: true
  await fs.writeFile(path.join(copied.target_dir, 'SKILL.md'), 'User edit\n');
  await assert.rejects(
    () => copySkillToWorkspace({ skillId: card2.id, revision: card2.revision, cwd: callerPwd, manager }),
    (error: any) => error.code === 'SKILL_TARGET_MODIFIED' && error.status === 409,
  );
  const forced = await copySkillToWorkspace({
    skillId: card2.id,
    revision: card2.revision,
    cwd: callerPwd,
    overwrite: true,
    manager,
  });
  assert.equal(forced.status, 'updated');
  assert.equal(await fs.readFile(path.join(copied.target_dir, 'SKILL.md'), 'utf8'), '---\nname: cad-scene\ndescription: Build CAD scenes\n---\n# Guide v2\n');

  // 5. Unmanaged directory and symlinks are protected
  const unmanaged = path.join(callerPwd, '.agents', 'skills', 'manual-skill');
  await fs.mkdir(unmanaged, { recursive: true });
  await fs.writeFile(path.join(unmanaged, 'SKILL.md'), 'Manual\n');
  await assert.rejects(
    () => copySkillToWorkspace({ skillId: card2.id, revision: card2.revision, cwd: callerPwd, name: 'manual-skill', manager }),
    (error: any) => error.code === 'SKILL_TARGET_EXISTS' && error.status === 409,
  );

  const outside = path.join(root, 'outside');
  await fs.mkdir(outside);
  await fs.symlink(outside, path.join(callerPwd, '.agents', 'skills', 'symlinked'));
  await assert.rejects(
    () => copySkillToWorkspace({ skillId: card2.id, revision: card2.revision, cwd: callerPwd, name: 'symlinked', overwrite: true, manager }),
    (error: any) => error.code === 'SKILL_TARGET_CONFLICT' && error.status === 409,
  );
});

test('skill-manager HTTP service copy method supports remote node gateway and aborts cleanly on mid-copy 409', async t => {
  const callerPwd = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-service-copy-pwd-'));
  t.after(() => fs.rm(callerPwd, { recursive: true, force: true }));

  const files: Record<string, Buffer> = {
    'SKILL.md': Buffer.from('---\nname: remote-guide\ndescription: Remote workflow\n---\n# Remote\n'),
    'references/steps.md': Buffer.from('Step 1\n'),
  };
  const rev = computeRevision(files);
  const skillId = 'skills-remote:abc123';
  let conflictOnRef = false;

  await withServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    res.setHeader('content-type', 'application/json');
    const match = /^\/skills\/([^/]+)$/.exec(url.pathname);
    if (!match || decodeURIComponent(match[1]!) !== skillId) {
      res.statusCode = 404;
      res.end('{"error":"not found"}');
      return;
    }
    const resource = url.searchParams.get('resource') ?? 'SKILL.md';
    if (conflictOnRef && resource === 'references/steps.md') {
      res.statusCode = 409;
      res.end('{"error":"Skill revision changed while reading"}');
      return;
    }
    const buf = files[resource]!;
    res.end(JSON.stringify({
      id: skillId,
      source_id: 'skills-remote',
      name: 'remote-guide',
      revision: rev,
      resource,
      content: buf.toString('utf8'),
      encoding: 'utf8',
      resources: Object.entries(files).map(([p, b]) => ({ path: p, bytes: b.length })),
    }));
  }, async remoteBase => {
    const service = await serveSkillService({
      manager: new SkillSourceManager({ storagePath: false, autoDiscover: false }),
      port: 0,
      register: false,
    });
    t.after(() => service.close());
    const serviceBase = `http://127.0.0.1:${service.descriptor.port}`;

    const okRes = await fetch(`${serviceBase}/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'copy',
        params: { skill_id: skillId, revision: rev, node: remoteBase, cwd: callerPwd },
      }),
    });
    assert.equal(okRes.status, 200);
    const data = await okRes.json() as Record<string, any>;
    assert.equal(data.status, 'copied');
    assert.equal(data.origin_gateway, remoteBase);
    assert.equal(await fs.readFile(path.join(callerPwd, '.agents', 'skills', 'remote-guide', 'references', 'steps.md'), 'utf8'), 'Step 1\n');

    conflictOnRef = true;
    const conflictRes = await fetch(`${serviceBase}/invoke`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        method: 'copy',
        params: { skill_id: skillId, revision: rev, node: remoteBase, cwd: callerPwd, name: 'conflict-dir' },
      }),
    });
    assert.equal(conflictRes.status, 409);
    const conflictData = await conflictRes.json() as Record<string, any>;
    assert.equal(conflictData.code, 'SKILL_REVISION_CHANGED');
    const entries = await fs.readdir(path.join(callerPwd, '.agents', 'skills'));
    assert.equal(entries.includes('conflict-dir'), false);
    assert.equal(entries.some(e => e.startsWith('.dreammate-copy-')), false);
  });
});

test('dreammate-skills copy CLI defaults to caller pwd/.agents/skills/ and validates flags', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'skill-manager-copy-cli-'));
  const sourceDir = path.join(root, 'source', 'visual');
  const callerPwd = path.join(root, 'agent-pwd');
  const config = path.join(root, 'sources.json');
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await fs.mkdir(path.join(sourceDir, 'references'), { recursive: true });
  await fs.mkdir(callerPwd, { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'SKILL.md'), '---\nname: visual\ndescription: Visual workflow\n---\n# Visual\n');
  await fs.writeFile(path.join(sourceDir, 'references', 'stages.md'), 'Stage 1\n');

  const manager = new SkillSourceManager({ storagePath: config, autoDiscover: false });
  await manager.add({ name: 'visual', dir: sourceDir });
  const card = (await manager.catalog()).skills[0]!;

  const runCli = (args: string[]) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(process.execPath, ['--import', loader, cliEntry, ...args, '--config', config], {
      cwd: callerPwd,
      env: { ...process.env, HOME: root, TSX_DISABLE_CACHE: '1' },
      timeout: 15_000,
    }, (error, stdout, stderr) => {
      if (error && (error.killed || typeof error.code !== 'number')) return reject(error);
      resolve({ code: error?.code as number ?? 0, stdout, stderr });
    });
    child.stdin!.end();
  });

  // Invalid flags fail with code 2
  for (const bad of [
    ['copy', '--skill', card.id],
    ['copy', '--revision', card.revision],
    ['copy', '--skill', card.id, '--revision', 'bad'],
    ['copy', '--skill', card.id, '--revision', card.revision, '--node', 'all'],
    ['copy', '--skill', card.id, '--revision', card.revision, '--name', '../bad'],
    ['copy', '--skill', card.id, '--revision', card.revision, '--resource', 'SKILL.md'],
  ]) {
    const res = await runCli(bad);
    assert.equal(res.code, 2, bad.join(' '));
  }

  // Copy without --cwd writes into callerPwd/.agents/skills/visual
  const copied = await runCli(['copy', '--skill', card.id, '--revision', card.revision.toUpperCase()]);
  assert.equal(copied.code, 0, copied.stdout);
  const info = JSON.parse(copied.stdout) as Record<string, any>;
  assert.equal(info.status, 'copied');
  const expected = path.join(await fs.realpath(callerPwd), '.agents', 'skills', 'visual');
  assert.equal(await fs.realpath(info.target_dir), expected);
  assert.equal(await fs.readFile(path.join(expected, 'references', 'stages.md'), 'utf8'), 'Stage 1\n');
});
