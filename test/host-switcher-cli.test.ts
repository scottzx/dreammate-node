import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  hostSwitcherPatchFile,
  normalizeImportDevices,
  parseHostSwitcherDevices,
  writeHostSwitcherDevices,
} from '../src/host-switcher-cli.js';

const executable = fileURLToPath(new URL('../bin/dreammate-node.ts', import.meta.url));

const FIXTURE = `- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: magpie
    model: group/deepseek-v4.1
- id: dreammate-host-switcher
  disabled: false
  config:
    cookieName: dsh_dreammate_host
    devices:
      - id: mac
        label: Mac 笔记本
        local: true
        url: http://127.0.0.1:3466
      - id: windows
        label: Windows 电脑 · WSL
        url: http://100.75.225.56:3088
        tokenFile: /tmp/windows-web-login-token
- id: yima-tailnet-trust
  disabled: false
  config:
    authority: "scott-mac.tailfb4720.ts.net:3080"
`;

async function withFixture(body: (home: string, file: string) => Promise<void>): Promise<void> {
  const home = await mkdtemp(path.join(tmpdir(), 'dreammate-host-cli-'));
  const file = path.join(home, 'profiles', 'desk', 'cordis.patch.yml');
  await writeFile(path.join(home, '.placeholder'), '', 'utf8').catch(() => undefined);
  const { mkdir } = await import('node:fs/promises');
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, FIXTURE, 'utf8');
  try { await body(home, file); } finally { await rm(home, { recursive: true, force: true }); }
}

function runHost(args: string[], home: string) {
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    execFile(process.execPath, ['--import', 'tsx', executable, 'host', ...args], {
      env: { ...process.env, DSH_HOME: home, TSX_DISABLE_CACHE: '1' },
      timeout: 20_000,
    }, (error, stdout, stderr) => {
      if (error && (error.killed || typeof error.code !== 'number')) return reject(error);
      resolve({ code: error?.code as number ?? 0, stdout, stderr });
    });
  });
}

test('host list reads devices from the profile patch', async () => {
  await withFixture(async (home) => {
    const r = await runHost(['list'], home);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { file: string; devices: Array<{ id: string; url: string; local?: boolean }> };
    assert.equal(out.devices.length, 2);
    assert.deepEqual(out.devices.map((d) => d.id), ['mac', 'windows']);
    assert.equal(out.devices[0].local, true);
    assert.equal(out.devices[1].url, 'http://100.75.225.56:3088');
  });
});

test('host add appends a device and preserves the rest of the patch text', async () => {
  await withFixture(async (home, file) => {
    const r = await runHost(['add', '--id', 'linux', '--label', 'Linux', '--url', 'http://100.1.2.3:3088', '--token-file', '/tmp/tok'], home);
    assert.equal(r.code, 0, r.stderr);
    const text = await readFile(file, 'utf8');
    const devices = parseHostSwitcherDevices(text);
    assert.deepEqual(devices.map((d) => d.id), ['mac', 'windows', 'linux']);
    assert.equal(devices[2].label, 'Linux');
    assert.equal(devices[2].tokenFile, '/tmp/tok');
    assert.match(text, /^- id: agent-default-model$/m);
    assert.match(text, /^- id: yima-tailnet-trust$/m);
    const rerun = await runHost(['list'], home);
    assert.equal(JSON.parse(rerun.stdout).devices.length, 3);
  });
});

test('host add rejects duplicate ids and invalid urls without touching the file', async () => {
  await withFixture(async (home, file) => {
    const before = await readFile(file, 'utf8');
    const dup = await runHost(['add', '--id', 'mac', '--url', 'http://x:3088'], home);
    assert.equal(dup.code, 2);
    const bad = await runHost(['add', '--id', 'nope', '--url', 'ftp://x:3088'], home);
    assert.equal(bad.code, 2);
    assert.equal(await readFile(file, 'utf8'), before);
  });
});

test('host remove and host local update the device list', async () => {
  await withFixture(async (home, file) => {
    const rm = await runHost(['remove', 'windows'], home);
    assert.equal(rm.code, 0, rm.stderr);
    assert.deepEqual(parseHostSwitcherDevices(await readFile(file, 'utf8')).map((d) => d.id), ['mac']);

    const loc = await runHost(['local', 'windows'], home);
    assert.notEqual(loc.code, 0);
  });
});

test('writeHostSwitcherDevices round-trips quoting and unicode labels', () => {
  const devices = [
    { id: 'mac', label: 'Mac 笔记本', url: 'http://127.0.0.1:3466', local: true },
    { id: 'windows', label: 'Windows 电脑 · WSL', url: 'http://100.75.225.56:3088', tokenFile: '/tmp/win tok' },
  ];
  const text = writeHostSwitcherDevices(FIXTURE, devices);
  assert.deepEqual(parseHostSwitcherDevices(text), devices);
  assert.equal(hostSwitcherPatchFile('desk').endsWith(path.join('profiles', 'desk', 'cordis.patch.yml')), true);
});

test('host import adds many devices at once, skips duplicates unless --replace', async () => {
  await withFixture(async (home, file) => {
    const bulk = path.join(home, 'devices.json');
    await writeFile(bulk, JSON.stringify({
      devices: [
        { id: 'linux', label: 'Linux', url: 'http://100.1.2.3:3088' },
        { id: 'mac', label: 'Mac 笔记本', url: 'http://127.0.0.1:3466', local: true },
        { id: 'spark', label: 'Spark', url: 'http://100.115.178.96:3080' },
      ],
    }), 'utf8');
    const r = await runHost(['import', '--file', bulk], home);
    assert.equal(r.code, 0, r.stderr);
    const out = JSON.parse(r.stdout) as { added: string[]; skipped: string[]; replaced: string[] };
    assert.deepEqual(out.added, ['linux', 'spark']);
    assert.deepEqual(out.skipped, ['mac']);
    assert.deepEqual(parseHostSwitcherDevices(await readFile(file, 'utf8')).map((d) => d.id), ['mac', 'windows', 'linux', 'spark']);

    const replaced = await runHost(['import', '--file', bulk, '--replace'], home);
    assert.equal(replaced.code, 0, replaced.stderr);
    assert.deepEqual(JSON.parse(replaced.stdout).replaced.sort(), ['linux', 'mac', 'spark']);
  });
});

test('normalizeImportDevices accepts discover candidate output', () => {
  const devices = normalizeImportDevices({
    candidates: [
      { id: 'scott-pc-wsl', label: 'scott-pc-wsl', ipv4: '100.75.225.56', dshPorts: [3088], suggestedUrl: 'http://100.75.225.56:3088', configured: false },
      { id: 'wsl-mate', label: 'wsl-mate', ipv4: '100.75.225.56', dshPorts: [3082], suggestedUrl: 'http://100.75.225.56:3082', suggestedMode: 'shell', configured: false },
      { id: 'dead', label: 'dead', ipv4: '100.0.0.1', dshPorts: [] },
    ],
  });
  assert.equal(devices.length, 2);
  assert.equal(devices[0].id, 'scott-pc-wsl');
  assert.equal(devices[0].url, 'http://100.75.225.56:3088');
  assert.equal(devices[1].mode, 'shell');
});

test('host add/remove/local manage nested --target-profile and promote legacy flat devices', async () => {
  await withFixture(async (home, file) => {
    // Promoting legacy flat `mac` device into nested profiles keeps original entry as `default`.
    const addSa = await runHost([
      'add', '--id', 'mac',
      '--target-profile', 'superagent',
      '--profile-label', 'SuperAgent',
      '--mode', 'shell',
      '--url', 'http://127.0.0.1:3082',
      '--token-file', '/tmp/sa-tok',
    ], home);
    assert.equal(addSa.code, 0, addSa.stderr);
    const addOut = JSON.parse(addSa.stdout) as { promotedFromFlat: boolean; devices: Array<{ id: string; profiles?: Array<{ id: string; mode?: string; local?: boolean }> }> };
    assert.equal(addOut.promotedFromFlat, true);
    const parsed = parseHostSwitcherDevices(await readFile(file, 'utf8'));
    const mac = parsed.find((d) => d.id === 'mac')!;
    assert.equal(mac.defaultProfile, 'default');
    assert.deepEqual(mac.profiles?.map((p) => p.id), ['default', 'superagent']);
    assert.equal(mac.profiles?.[0].local, true);
    assert.equal(mac.profiles?.[1].mode, 'shell');
    assert.equal(mac.profiles?.[1].tokenFile, '/tmp/sa-tok');
    assert.equal(mac.profiles?.[1].local, undefined);

    // Duplicate profile id is rejected without modifying file.
    const before = await readFile(file, 'utf8');
    const dup = await runHost(['add', '--id', 'mac', '--target-profile', 'superagent', '--url', 'http://127.0.0.1:3082'], home);
    assert.equal(dup.code, 2);
    assert.equal(await readFile(file, 'utf8'), before);

    // Round-trip preserves nested profiles alongside flat devices.
    const rewritten = writeHostSwitcherDevices(before, parsed);
    assert.deepEqual(parseHostSwitcherDevices(rewritten), parsed);

    // Remove a single profile keeps the device and remaining profile.
    const rmProf = await runHost(['remove', 'mac', '--target-profile', 'superagent'], home);
    assert.equal(rmProf.code, 0, rmProf.stderr);
    const afterRm = parseHostSwitcherDevices(await readFile(file, 'utf8'));
    assert.deepEqual(afterRm.find((d) => d.id === 'mac')?.profiles?.map((p) => p.id), ['default']);

    // Refuses removing the last profile.
    const rmLast = await runHost(['remove', 'mac', '--target-profile', 'default'], home);
    assert.equal(rmLast.code, 2);
  });
});

test('host local updates local flag on specific target profile', async () => {
  await withFixture(async (home, file) => {
    const add = await runHost([
      'add', '--id', 'windows',
      '--target-profile', 'wsl-mate',
      '--mode', 'shell',
      '--url', 'https://scott-pc-wsl.ts.net:3082',
    ], home);
    assert.equal(add.code, 0, add.stderr);
    const loc = await runHost(['local', 'windows', '--target-profile', 'wsl-mate'], home);
    assert.equal(loc.code, 0, loc.stderr);
    const devices = parseHostSwitcherDevices(await readFile(file, 'utf8'));
    const mac = devices.find((d) => d.id === 'mac')!;
    const win = devices.find((d) => d.id === 'windows')!;
    assert.equal(mac.local, undefined);
    assert.equal(win.local, true);
    assert.equal(win.profiles?.find((p) => p.id === 'default')?.local, undefined);
    assert.equal(win.profiles?.find((p) => p.id === 'wsl-mate')?.local, true);
  });
});
