import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSessionLockResolver,
  isValidSessionId,
  matchLocalTarget,
  parseDshProcesses,
  parseLsofSessionLocks,
} from '../src/session-lock-owner.js';
import { resolveHostSwitcherConfig } from '../src/host-switcher.js';

const SAMPLE_CONFIG = resolveHostSwitcherConfig({
  devices: [
    {
      id: 'mac',
      label: 'Mac 笔记本',
      local: true,
      defaultProfile: 'desk',
      profiles: [
        { id: 'desk', label: 'Desk', local: true, url: 'http://127.0.0.1:3472' },
        { id: 'superagent', label: 'SuperAgent', mode: 'shell', url: 'http://127.0.0.1:3082', token: 'sa-tok' },
      ],
    },
    {
      id: 'windows',
      label: 'Windows · WSL',
      url: 'http://100.75.225.56:3088',
      token: 'win-tok',
    },
  ],
});

test('validates session ids strictly', () => {
  assert.equal(isValidSessionId('session-d9807eb4-eb98-441d-94f5-05a992e6317d'), true);
  assert.equal(isValidSessionId('orchestrator-14cd049b34532b61'), true);
  assert.equal(isValidSessionId('../etc/passwd'), false);
  assert.equal(isValidSessionId('session id with spaces'), false);
  assert.equal(isValidSessionId(''), false);
});

test('parses DSH host processes and ignores sidecar helpers', () => {
  const ps = [
    '64710 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness /app/dsh/lib/bin.js --profile desk --port 3470 --no-open',
    '81233 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness /app/dsh-desktop-host/lib/cli.js --profile superagent --no-open',
    '63111 /Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness /tmp/acp-mcp-stdio.js --agent http://127.0.0.1:36908',
    '81232 tmux new-session -s dsh-superagent exec dsh --profile superagent',
    '99999 /usr/bin/node /app/dsh/lib/bin.js --port 3480',
  ].join('\n');

  const procs = parseDshProcesses(ps);
  assert.equal(procs.size, 3);
  assert.deepEqual(procs.get(64710), { pid: 64710, profileId: 'desk', port: 3470 });
  assert.deepEqual(procs.get(81233), { pid: 81233, profileId: 'superagent' });
  assert.deepEqual(procs.get(99999), { pid: 99999, profileId: 'desktop', port: 3480 });
  assert.equal(procs.has(63111), false);
  assert.equal(procs.has(81232), false);
});

test('parses lsof -Fn session.lock entries per owning PID', () => {
  const procs = new Map([
    [64710, { pid: 64710, profileId: 'desk', port: 3470 }],
    [81233, { pid: 81233, profileId: 'superagent' }],
  ]);
  const lsof = [
    'p64710',
    'n/Users/scott/.dsh/sessions/--ws--/session-d9807eb4-eb98-441d-94f5-05a992e6317d/session.lock',
    'n/Users/scott/.dsh/sessions/--ws--/other-file.jsonl',
    'p81233',
    'n/Users/scott/.dsh/sessions/--ws--/session-01fd7ac0-b0d5-4a3d-a142-b243019e8111/session.lock',
  ].join('\n');

  const locks = parseLsofSessionLocks(lsof, procs);
  assert.equal(locks.get('session-d9807eb4-eb98-441d-94f5-05a992e6317d')?.profileId, 'desk');
  assert.equal(locks.get('session-01fd7ac0-b0d5-4a3d-a142-b243019e8111')?.profileId, 'superagent');
  assert.equal(locks.size, 2);
});

test('matches local target by profile id, port, and desktop alias', () => {
  assert.equal(matchLocalTarget(SAMPLE_CONFIG, { profileId: 'desk' })?.targetKey, 'mac--desk');
  assert.equal(matchLocalTarget(SAMPLE_CONFIG, { profileId: 'superagent' })?.targetKey, 'mac--superagent');
  assert.equal(matchLocalTarget(SAMPLE_CONFIG, { profileId: 'desktop' })?.targetKey, 'mac--desk');
  assert.equal(matchLocalTarget(SAMPLE_CONFIG, { profileId: 'unknown', port: 3082 })?.targetKey, 'mac--superagent');
  assert.equal(matchLocalTarget(SAMPLE_CONFIG, { profileId: 'unconfigured', port: 9999 }), undefined);
});

test('resolver caches snapshots within TTL and classifies self, other, external, and unowned', async () => {
  let calls = 0;
  let clock = 1000;
  const execFileImpl = async (cmd) => {
    calls += 1;
    if (cmd === 'ps') {
      return {
        stdout: [
          '64710 /app/dsh/lib/bin.js --profile desk --port 3470',
          '81233 /app/dsh-desktop-host/lib/cli.js --profile superagent',
          '90001 /app/dsh/lib/bin.js --profile scratch',
        ].join('\n'),
      };
    }
    return {
      stdout: [
        'p64710',
        'n/Users/scott/.dsh/sessions/--w--/session-desk/session.lock',
        'p81233',
        'n/Users/scott/.dsh/sessions/--w--/session-sa/session.lock',
        'p90001',
        'n/Users/scott/.dsh/sessions/--w--/session-ext/session.lock',
      ].join('\n'),
    };
  };

  const resolver = createSessionLockResolver({ ttlMs: 1500, execFileImpl, now: () => clock });
  const deskTarget = SAMPLE_CONFIG.targets.find((t) => t.targetKey === 'mac--desk');

  const r1 = await resolver.resolveOwner('session-sa', SAMPLE_CONFIG, { activeTarget: deskTarget });
  assert.equal(r1.ok, true);
  assert.equal(r1.owned, true);
  assert.equal(r1.self, false);
  assert.equal(r1.targetKey, 'mac--superagent');
  assert.equal(calls, 2); // 1 ps + 1 lsof

  // Cached hit within TTL
  clock += 500;
  const r2 = await resolver.resolveOwner('session-desk', SAMPLE_CONFIG, { activeTarget: deskTarget });
  assert.equal(r2.owned, true);
  assert.equal(r2.self, true);
  assert.equal(r2.targetKey, 'mac--desk');
  assert.equal(calls, 2);

  const r3 = await resolver.resolveOwner('session-ext', SAMPLE_CONFIG, { activeTarget: deskTarget });
  assert.equal(r3.owned, true);
  assert.equal(r3.external, true);
  assert.equal(r3.profileId, 'scratch');

  const r4 = await resolver.resolveOwner('session-none', SAMPLE_CONFIG, { activeTarget: deskTarget });
  assert.equal(r4.owned, false);

  // Fresh bypasses cache
  await resolver.resolveOwner('session-sa', SAMPLE_CONFIG, { activeTarget: deskTarget, fresh: true });
  assert.equal(calls, 4);
});
