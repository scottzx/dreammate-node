import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AuthStore,
  AuthStoreError,
  createAuthStore,
  defaultAuthDir,
  redactTokenLike,
  type AuthStoreOptions,
} from '../src/auth-store.js';
import {
  TASK_TOKEN_DEFAULT_TTL_SEC,
  TASK_TOKEN_MAX_TTL_SEC,
  TOKEN_RENEW_HARD_CAP_SEC,
  sha256Hex,
} from '../src/auth-types.js';

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-store-'));
}

function clock(start = Date.parse('2026-12-17T00:00:00.000Z')) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number): void { now += ms; },
    set(value: number): void { now = value; },
  };
}

function storeIn(dir: string, extra: Partial<AuthStoreOptions> = {}): AuthStore {
  return new AuthStore({ authDir: path.join(dir, 'auth'), ...extra });
}

test('dmi_ 根凭据自举：0700/0600、状态文件只存 sha256、verify 常量时间、rotate 轮换', () => {
  const dir = tempDir();
  try {
    const store = storeIn(dir);
    assert.equal(defaultAuthDir(), path.join(os.homedir(), '.1agents', 'auth'));

    const boot = store.ensureIssuerToken();
    assert.equal(boot.created, true);
    assert.match(boot.token, /^dmi_[A-Za-z0-9_-]{43}$/);
    assert.equal(fs.statSync(store.authDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(store.issuerTokenPath).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(store.issuerTokenPath, 'utf8').trim(), boot.token);

    const stateRaw = fs.readFileSync(store.statePath, 'utf8');
    assert.equal(stateRaw.includes(boot.token), false, '状态文件绝不保存 dmi_ 明文');
    const state = JSON.parse(stateRaw) as { issuer_token_hash: string; mode: string };
    assert.equal(state.issuer_token_hash, sha256Hex(boot.token));
    assert.equal(state.mode, 'audit');

    assert.equal(store.verifyIssuerToken(boot.token), true);
    assert.equal(store.verifyIssuerToken(`${boot.token}x`), false);
    assert.equal(store.verifyIssuerToken('dmc_' + 'a'.repeat(43)), false);
    assert.equal(store.verifyIssuerToken(undefined), false);

    // 二次调用不换凭据（幂等）
    const again = store.ensureIssuerToken();
    assert.equal(again.created, false);
    assert.equal(again.token, boot.token);

    // 「重启」：新实例同一 authDir 仍能验旧凭据
    const restarted = storeIn(dir);
    assert.equal(restarted.verifyIssuerToken(boot.token), true);
    assert.equal(restarted.ensureIssuerToken().created, false);

    // 轮换：旧 dmi_ 立即失效
    const rotated = store.rotateIssuerToken();
    assert.notEqual(rotated.token, boot.token);
    assert.equal(restarted.verifyIssuerToken(rotated.token), true);
    assert.equal(restarted.verifyIssuerToken(boot.token), false);
    const stateAfter = JSON.parse(fs.readFileSync(store.statePath, 'utf8')) as { issuer_token_rotated_at: string };
    assert.equal(typeof stateAfter.issuer_token_rotated_at, 'string');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dmc_/dms_/dmt_ 签发：前缀、hash 落盘无明文、默认 TTL、重启持久化', () => {
  const dir = tempDir();
  const c = clock();
  try {
    const store = storeIn(dir, { now: c.now });
    const client = store.issueToken({
      tokenType: 'client',
      claims: { clientId: 'codex-cli', clientKind: 'local-cli', issuer: 'test' },
      label: 'codex',
    });
    assert.match(client.token, /^dmc_[A-Za-z0-9_-]{43}$/);
    assert.equal(client.tokenType, 'client');
    assert.equal(client.expires_at, null, 'dmc_ 默认不过期');
    assert.equal(client.scope.profile, 'trusted-full');
    assert.equal(client.claims.clientId, 'codex-cli');
    assert.equal(client.claims.tokenType, 'client');
    assert.equal(client.token_hint.includes(client.token), false);
    assert.equal(client.record.token_hash, sha256Hex(client.token));

    const session = store.issueToken({
      tokenType: 'session',
      claims: { sessionId: 'sess-1', originSessionId: 'main-1', roleLayer: 'L1', roleId: 'alice', issuer: 'test' },
      scope: { profile: 'restricted', allowedServices: ['svc-a'] },
    });
    assert.match(session.token, /^dms_[A-Za-z0-9_-]{43}$/);
    assert.equal(session.expires_at, null);
    assert.equal(session.scope.allowedServices?.[0], 'svc-a');

    const task = store.issueToken({
      tokenType: 'task',
      claims: {
        sessionId: 'sess-1', jobId: 'job-1', attemptId: 'attempt-1', roleLayer: 'L3',
        lockedTraceId: 'trace-locked-1', issuer: '1acp',
      },
      scope: { profile: 'restricted', readOnly: true, allowedNodes: ['localhost'], allowedServices: ['svc-a'] },
    });
    assert.match(task.token, /^dmt_[A-Za-z0-9_-]{43}$/);
    assert.equal(task.expires_at, new Date(c.now() + TASK_TOKEN_DEFAULT_TTL_SEC * 1000).toISOString());
    assert.equal(task.claims.attemptId, 'attempt-1');
    assert.equal(task.claims.lockedTraceId, 'trace-locked-1');
    assert.equal(task.claims.jti, task.jti);

    // tokens.json 只落 hash/hint，绝无明文
    const tokensRaw = fs.readFileSync(store.tokensPath, 'utf8');
    assert.equal(tokensRaw.includes(client.token), false);
    assert.equal(tokensRaw.includes(session.token), false);
    assert.equal(tokensRaw.includes(task.token), false);
    assert.equal(fs.statSync(store.tokensPath).mode & 0o777, 0o600);
    const parsed = JSON.parse(tokensRaw) as { tokens: Record<string, unknown>[] };
    assert.equal(parsed.tokens.length, 3);
    assert.equal('token' in parsed.tokens[0]!, false);
    assert.equal(typeof parsed.tokens[0]!.token_hash, 'string');

    // 重启（新实例）持久化：能查到且能 verify
    const restarted = storeIn(dir, { now: c.now });
    assert.equal(restarted.getToken(task.jti)?.claims.jobId, 'job-1');
    assert.equal(restarted.verifyDataToken(client.token).ok, true);
    assert.equal(restarted.verifyDataToken(session.token).ok, true);
    assert.equal(restarted.verifyDataToken(task.token).ok, true);

    // listTokens 过滤
    assert.deepEqual(restarted.listTokens({ tokenType: 'task' }).map(item => item.jti), [task.jti]);
    assert.deepEqual(restarted.listTokens({ clientId: 'codex-cli' }).map(item => item.jti), [client.jti]);
    assert.deepEqual(restarted.listTokens({ sessionId: 'sess-1' }).map(item => item.jti).sort(), [session.jti, task.jti].sort());
    assert.deepEqual(restarted.listTokens({ jobId: 'job-1' }).map(item => item.jti), [task.jti]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('签发输入校验：缺必填 claims / dmt_ TTL 超上限 / 非法 tokenType 都被拒', () => {
  const dir = tempDir();
  try {
    const store = storeIn(dir);
    assert.throws(() => store.issueToken({ tokenType: 'client', claims: {} }), AuthStoreError);
    assert.throws(() => store.issueToken({ tokenType: 'session', claims: {} }), /sessionId/);
    assert.throws(() => store.issueToken({ tokenType: 'task', claims: { sessionId: 's', jobId: 'j' } }), /lockedTraceId/);
    assert.throws(() => store.issueToken({
      tokenType: 'task',
      claims: { sessionId: 's', jobId: 'j', lockedTraceId: 't' },
      ttlSec: TASK_TOKEN_MAX_TTL_SEC + 1,
    }), /86400/);
    assert.throws(() => store.issueToken({ tokenType: 'bogus' as never, claims: {} }), /tokenType/);
    assert.throws(() => store.issueToken({ tokenType: 'client', claims: { clientId: 'c' }, scope: { profile: 'nope' } as never }), /profile/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyDataToken 明确区分 TOKEN_INVALID / TOKEN_EXPIRED / TOKEN_REVOKED，且 dmi_ 一律 TOKEN_INVALID', () => {
  const dir = tempDir();
  const c = clock();
  try {
    const store = storeIn(dir, { now: c.now });
    const issuer = store.ensureIssuerToken().token;
    assert.equal((store.verifyDataToken(issuer) as { errorCode: string }).errorCode, 'TOKEN_INVALID');

    const miss = store.verifyDataToken('garbage');
    assert.equal(miss.ok, false);
    assert.equal(miss.ok === false && miss.errorCode, 'TOKEN_INVALID');

    const shortLived = store.issueToken({
      tokenType: 'session', claims: { sessionId: 'sess-exp', issuer: 'test' }, ttlSec: 60,
    });
    assert.equal(store.verifyDataToken(shortLived.token).ok, true);
    c.advance(60_000);
    const expired = store.verifyDataToken(shortLived.token);
    assert.equal(expired.ok, false);
    assert.equal(expired.ok === false && expired.errorCode, 'TOKEN_EXPIRED');

    const revoked = store.issueToken({ tokenType: 'client', claims: { clientId: 'c1', issuer: 'test' } });
    store.revokeToken(revoked.jti, '被禁用');
    const revokedResult = store.verifyDataToken(revoked.token);
    assert.equal(revokedResult.ok === false && revokedResult.errorCode, 'TOKEN_REVOKED');

    const tampered = store.verifyDataToken(`${revoked.token}x`);
    assert.equal(tampered.ok === false && tampered.errorCode, 'TOKEN_INVALID');
    // 吊销优先于过期（同 token 即使过期也报告 stale revocation）
    const revokedAndExpired = store.issueToken({
      tokenType: 'session', claims: { sessionId: 'sess-re', issuer: 'test' }, ttlSec: 1,
    });
    store.revokeToken(revokedAndExpired.jti);
    c.advance(10_000);
    assert.equal((store.verifyDataToken(revokedAndExpired.token) as { errorCode: string }).errorCode, 'TOKEN_REVOKED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('updateScope 热更新：dms_ 可原地刷新；dmt_ 只许收窄、任一放宽都 SCOPE_ESCALATION', () => {
  const dir = tempDir();
  try {
    const store = storeIn(dir);
    const session = store.issueToken({
      tokenType: 'session', claims: { sessionId: 'sess-hot', issuer: 'test' },
      scope: { profile: 'restricted', allowedServices: ['old'] },
    });
    const updated = store.updateScope(session.jti, { profile: 'restricted', allowedServices: ['new'] });
    assert.deepEqual(updated.scope.allowedServices, ['new']);
    assert.equal(store.verifyDataToken(session.token).ok, true);

    const task = store.issueToken({
      tokenType: 'task',
      claims: { sessionId: 'sess-hot', jobId: 'job-hot', lockedTraceId: 'trace-hot', issuer: 'test' },
      scope: {
        profile: 'restricted', readOnly: true, allowedNodes: ['localhost'], allowedServices: ['svc-a'],
        allowedMethods: ['svc-a:get'], allowedMcpTools: ['dreammate_invoke'],
      },
    });
    assert.throws(() => store.updateScope(task.jti, { ...task.scope, readOnly: false }), /readOnly/);
    assert.throws(() => store.updateScope(task.jti, { ...task.scope, allowedServices: ['svc-a', 'svc-b'] }), /allowedServices/);
    assert.throws(() => store.updateScope(task.jti, { ...task.scope, allowedNodes: ['localhost', 'other'] }), /allowedNodes/);
    assert.throws(() => store.updateScope(task.jti, { ...task.scope, allowedMethods: ['svc-a:get', 'svc-a:set'] }), /allowedMethods/);
    assert.throws(() => store.updateScope(task.jti, { ...task.scope, allowedMcpTools: ['dreammate_invoke', 'dreammate_inspect'] }), /allowedMcpTools/);
    assert.throws(() => store.updateScope(task.jti, { profile: 'trusted-full' }), /profile/);
    // 合法收窄
    const narrowed = store.updateScope(task.jti, { ...task.scope, allowedServices: [], allowedMethods: [] });
    assert.deepEqual(narrowed.scope.allowedServices, []);
    assert.equal(narrowed.scope.readOnly, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('renewToken 受 created_at + 86400s 硬上限钳制；过期后不能续', () => {
  const dir = tempDir();
  const c = clock();
  try {
    const store = storeIn(dir, { now: c.now });
    const task = store.issueToken({
      tokenType: 'task',
      claims: { sessionId: 'sess-r', jobId: 'job-r', lockedTraceId: 'trace-r', issuer: 'test' },
      ttlSec: 3600,
    });
    const first = store.renewToken(task.jti, 7200);
    assert.equal(first.expires_at, new Date(c.now() + (3600 + 7200) * 1000).toISOString());
    const capped = store.renewToken(task.jti, TOKEN_RENEW_HARD_CAP_SEC);
    assert.equal(capped.expires_at, new Date(Date.parse(task.created_at) + TOKEN_RENEW_HARD_CAP_SEC * 1000).toISOString());
    assert.equal(store.renewToken(task.jti, 7200).expires_at, capped.expires_at);

    const session = store.issueToken({ tokenType: 'session', claims: { sessionId: 'sess-rt', issuer: 'test' }, ttlSec: 600 });
    assert.equal(store.renewToken(session.jti, 7200).expires_at, new Date(c.now() + 7800 * 1000).toISOString());

    const client = store.issueToken({ tokenType: 'client', claims: { clientId: 'c', issuer: 'test' } });
    assert.throws(() => store.renewToken(client.jti, 7200), /dmc_/);
    assert.throws(() => store.renewToken(task.jti, 0), /extendSec/);

    c.set(Date.parse(task.created_at) + TOKEN_RENEW_HARD_CAP_SEC * 1000 + 1);
    assert.throws(() => store.renewToken(task.jti, 7200), /过期/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rotateToken：换明文保留 jti/claims/scope，旧密文立即（或 grace 后）失效', () => {
  const dir = tempDir();
  const c = clock();
  try {
    const store = storeIn(dir, { now: c.now });
    const client = store.issueToken({ tokenType: 'client', claims: { clientId: 'rot', issuer: 'test' } });
    const rotated = store.rotateToken(client.jti);
    assert.notEqual(rotated.token, client.token);
    assert.equal(rotated.jti, client.jti);
    assert.equal(store.verifyDataToken(client.token).ok, false);
    const ok = store.verifyDataToken(rotated.token);
    assert.equal(ok.ok, true);
    assert.equal(ok.ok === true && ok.record.jti, client.jti);
    assert.equal(ok.ok === true && ok.record.claims.clientId, 'rot');
    assert.equal(ok.ok === true && ok.record.scope.profile, 'trusted-full');

    const graced = store.issueToken({ tokenType: 'session', claims: { sessionId: 'sess-g', issuer: 'test' } });
    const graceRotated = store.rotateToken(graced.jti, 60);
    assert.equal(store.verifyDataToken(graced.token).ok, true);
    c.advance(30_000);
    assert.equal(store.verifyDataToken(graced.token).ok, true);
    c.advance(30_000);
    assert.equal(store.verifyDataToken(graced.token).ok, false);
    assert.equal(store.verifyDataToken(graceRotated.token).ok, true);

    const task = store.issueToken({
      tokenType: 'task', claims: { sessionId: 's', jobId: 'j', lockedTraceId: 't', issuer: 'test' },
    });
    assert.throws(() => store.rotateToken(task.jti), /dmt_/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('revokeToken / revokeBySession / revokeByJob：幂等批量吊销', () => {
  const dir = tempDir();
  try {
    const store = storeIn(dir);
    const s1 = store.issueToken({ tokenType: 'session', claims: { sessionId: 's1', issuer: 'test' } });
    const t1 = store.issueToken({ tokenType: 'task', claims: { sessionId: 's1', jobId: 'j1', attemptId: 'a1', lockedTraceId: 'tr1', issuer: 'test' } });
    const t1b = store.issueToken({ tokenType: 'task', claims: { sessionId: 's1', jobId: 'j1', attemptId: 'a2', lockedTraceId: 'tr1', issuer: 'test' } });
    const other = store.issueToken({ tokenType: 'client', claims: { clientId: 'other', issuer: 'test' } });

    const bySession = store.revokeBySession('s1', '角色禁用');
    assert.equal(bySession.revokedCount, 3);
    assert.deepEqual([...bySession.jtis].sort(), [s1.jti, t1.jti, t1b.jti].sort());
    assert.equal((store.verifyDataToken(s1.token) as { errorCode: string }).errorCode, 'TOKEN_REVOKED');
    assert.equal(store.verifyDataToken(other.token).ok, true);
    assert.equal(store.revokeBySession('s1').revokedCount, 0);

    const t2 = store.issueToken({ tokenType: 'task', claims: { sessionId: 's2', jobId: 'job-x', lockedTraceId: 'tr2', issuer: 'test' } });
    const t2b = store.issueToken({ tokenType: 'task', claims: { sessionId: 's3', jobId: 'job-x', lockedTraceId: 'tr3', issuer: 'test' } });
    const byJob = store.revokeByJob('job-x');
    assert.equal(byJob.revokedCount, 2);
    assert.deepEqual([...byJob.jtis].sort(), [t2.jti, t2b.jti].sort());
    assert.equal(store.revokeByJob('job-x').revokedCount, 0);

    assert.equal(store.listTokens({ includeRevoked: false }).some(item => item.jti === s1.jti), false);
    assert.equal(store.listTokens({ includeRevoked: true }).some(item => item.jti === s1.jti), true);
    assert.throws(() => store.revokeToken('tok_does_not_exist'), (error: unknown) =>
      error instanceof AuthStoreError && error.status === 404);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureSessionToken：同 sessionId 幂等 upsert 复用 jti 刷新 scope；已吊销则拒绝静默重签', () => {
  const dir = tempDir();
  try {
    const store = storeIn(dir);
    const first = store.ensureSessionToken({
      sessionId: 'sess-ensure', originSessionId: 'main', roleLayer: 'L1', roleId: 'alice', superagentId: 'sa-1',
      projectRoot: '/tmp/proj', scope: { profile: 'restricted', allowedServices: ['a'] },
    });
    assert.equal(first.created, true);
    assert.ok(first.token?.startsWith('dms_'));
    assert.equal(first.record.claims.roleLayer, 'L1');

    const second = store.ensureSessionToken({
      sessionId: 'sess-ensure', roleLayer: 'L1',
      scope: { profile: 'restricted', allowedServices: ['b'], skillScope: { allowedProjectRoots: ['/tmp/proj2'] } },
    });
    assert.equal(second.created, false);
    assert.equal(second.jti, first.jti);
    assert.equal(second.token, undefined);
    assert.deepEqual(second.record.scope.allowedServices, ['b']);
    assert.deepEqual(second.record.scope.skillScope?.allowedProjectRoots, ['/tmp/proj2']);
    assert.equal(store.verifyDataToken(first.token!).ok, true);
    assert.equal(store.listTokens({ sessionId: 'sess-ensure' }).length, 1);

    store.revokeBySession('sess-ensure', '归档');
    assert.throws(() => store.ensureSessionToken({
      sessionId: 'sess-ensure', scope: { profile: 'restricted' },
    }), (error: unknown) => error instanceof AuthStoreError && error.code === 'TOKEN_REVOKED');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AuthMode、legacyUnauthSummary 内存聚合与 audit.jsonl 查询/轮转', () => {
  const dir = tempDir();
  const c = clock();
  try {
    const store = createAuthStore({ authDir: path.join(dir, 'auth'), now: c.now });
    assert.equal(store.getMode(), 'audit');
    const strict = store.setMode('strict');
    assert.equal(strict.mode, 'strict');
    assert.equal(storeIn(dir).getMode(), 'strict');
    assert.throws(() => store.setMode('nope' as never), /mode/);

    store.recordLegacyUnauth('curl|/mcp');
    store.recordLegacyUnauth('curl|/mcp');
    store.recordLegacyUnauth('node|/services');
    const summary = store.getLegacyUnauthSummary();
    assert.equal(summary[0]?.sourceKey, 'curl|/mcp');
    assert.equal(summary[0]?.count, 2);
    assert.equal(summary.length, 2);
    store.resetLegacyUnauthSummary();
    assert.equal(store.getLegacyUnauthSummary().length, 0);

    const e1 = store.appendAuditEvent({
      event: 'mcp_tool_call', jti: 'tok_1', tokenType: 'task', traceId: 'trace-a', sessionId: 'sess-a',
      jobId: 'job-a', traceOverrideIgnored: true, tool: 'dreammate_invoke', decision: 'allow', latencyMs: 14,
      ts: '2026-12-17T00:00:00.000Z',
    });
    assert.equal(e1.authMode, 'strict');
    assert.equal(e1.traceOverrideIgnored, true);
    assert.equal(e1.denyReason, null);
    store.appendAuditEvent({
      event: 'mcp_tool_call', traceId: 'trace-b', sessionId: 'sess-b', jobId: 'job-b',
      decision: 'deny', denyReason: 'SCOPE_DENIED', ts: '2026-12-17T01:00:00.000Z',
    });

    const raw = fs.readFileSync(store.auditPath, 'utf8');
    assert.equal(raw.trim().split('\n').length, 2);
    assert.equal(store.queryAuditEvents({ traceId: 'trace-a' }).length, 1);
    assert.equal(store.queryAuditEvents({ sessionId: 'sess-b' })[0]?.denyReason, 'SCOPE_DENIED');
    assert.equal(store.queryAuditEvents({ jobId: 'job-a' }).length, 1);
    assert.equal(store.queryAuditEvents({ limit: 1 })[0]?.traceId, 'trace-b');
    assert.equal(store.queryAuditEvents({ since: '2026-12-17T00:30:00.000Z' }).length, 1);
    assert.equal(store.queryAuditEvents({ since: Date.parse('2026-12-16T00:00:00.000Z') }).length, 2);

    // 绝不记录 token 明文（即便调用方误传）
    const secret = 'dmc_' + 'z'.repeat(43);
    store.appendAuditEvent({ event: 'x', tool: secret } as never);
    assert.equal(fs.readFileSync(store.auditPath, 'utf8').includes(secret), false);
    assert.equal(redactTokenLike(`Bearer ${secret}`).includes(secret), false);

    // 体积轮转：独立小阈值 store，>500 字节就生成 audit.jsonl.1
    const rotationStore = createAuthStore({ authDir: path.join(dir, 'auth-rot'), now: c.now, auditMaxBytes: 500 });
    rotationStore.appendAuditEvent({ event: 'mcp_tool_call', traceId: 'trace-rot-1', tool: 'dreammate_invoke' });
    assert.equal(fs.existsSync(rotationStore.auditPath), true);
    assert.equal(fs.existsSync(`${rotationStore.auditPath}.1`), false);
    rotationStore.appendAuditEvent({ event: 'mcp_tool_call', traceId: 'trace-rot-2', tool: 'dreammate_invoke' });
    assert.equal(fs.existsSync(`${rotationStore.auditPath}.1`), true);
    assert.equal(fs.readFileSync(rotationStore.auditPath, 'utf8').includes('trace-rot-1'), false);
    assert.equal(fs.readFileSync(rotationStore.auditPath, 'utf8').includes('trace-rot-2'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
