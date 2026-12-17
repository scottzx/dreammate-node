import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { startAccessControl, type AccessControlOptions } from '../src/access-server.js';
import { AuthStore } from '../src/auth-store.js';

interface TestControl {
  dir: string;
  base: string;
  dmi: string;
  store: AuthStore;
  close: () => Promise<void>;
}

async function startTestControl(extra: AccessControlOptions = {}): Promise<TestControl> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-server-'));
  const control = await startAccessControl({
    port: 0,
    statePath: path.join(dir, 'access.json'),
    tokenPath: path.join(dir, 'public-access.token'),
    authDir: path.join(dir, 'auth'),
    ...extra,
  });
  let dmi = '';
  try { dmi = fs.readFileSync(path.join(dir, 'auth', 'issuer.token'), 'utf8').trim(); } catch { /* requireIssuerAuth:false 不自举 */ }
  return {
    dir,
    base: `http://127.0.0.1:${control.port}`,
    dmi,
    store: control.authStore,
    close: async () => {
      await control.close();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

function authHeaders(dmi: string, json = false): Record<string, string> {
  return {
    authorization: `Bearer ${dmi}`,
    ...(json ? { 'content-type': 'application/json' } : {}),
  };
}

test(':36910 拒绝无 dmi_ 与 Origin / 转发头；响应全部 Cache-Control: no-store', async () => {
  const control = await startTestControl();
  const { base, dmi } = control;
  try {
    // 无 Authorization → 401 TOKEN_MISSING
    let res = await fetch(`${base}/auth/mode`);
    assert.equal(res.status, 401);
    assert.equal((await res.json() as { error_code: string }).error_code, 'TOKEN_MISSING');
    assert.equal(res.headers.get('cache-control'), 'no-store');

    // 错 dmi_ → 401 TOKEN_INVALID
    res = await fetch(`${base}/auth/mode`, { headers: { authorization: `Bearer dmi_${'a'.repeat(43)}` } });
    assert.equal(res.status, 401);
    assert.equal((await res.json() as { error_code: string }).error_code, 'TOKEN_INVALID');

    // 正确 dmi_ → 200
    res = await fetch(`${base}/auth/mode`, { headers: authHeaders(dmi) });
    assert.equal(res.status, 200);
    const modeBody = await res.json() as { mode: string; legacyUnauthSummary: unknown[] };
    assert.equal(modeBody.mode, 'audit');
    assert.deepEqual(modeBody.legacyUnauthSummary, []);
    assert.equal(res.headers.get('cache-control'), 'no-store');

    // 既有 /access* 同样受 dmi_ 硬鉴权保护
    res = await fetch(`${base}/access`);
    assert.equal(res.status, 401);
    res = await fetch(`${base}/access`, { headers: authHeaders(dmi) });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as { enabled: boolean }).enabled, false);

    // Origin 头 → 403
    res = await fetch(`${base}/auth/mode`, { headers: { ...authHeaders(dmi), origin: 'http://evil.example' } });
    assert.equal(res.status, 403);
    assert.equal(res.headers.get('cache-control'), 'no-store');

    // 转发头 → 403
    for (const header of ['x-forwarded-for', 'forwarded', 'x-real-ip', 'via']) {
      res = await fetch(`${base}/auth/mode`, { headers: { ...authHeaders(dmi), [header]: '127.0.0.1' } });
      assert.equal(res.status, 403, `${header} 应被拒`);
    }

    // 未带 dmi_ 的所有 /auth/* 路由统一 401
    for (const [method, pathname] of [
      ['GET', '/auth/tokens'], ['POST', '/auth/tokens'], ['GET', '/auth/audit'], ['PATCH', '/auth/mode'],
      ['POST', '/auth/tokens/revoke-by-session'], ['DELETE', '/auth/tokens/tok_x'],
    ] as const) {
      const response = await fetch(`${base}${pathname}`, { method });
      assert.equal(response.status, 401, `${method} ${pathname}`);
    }
    // dmc_ 不能当控制面凭据（职责分离）
    const dmc = control.store.issueToken({ tokenType: 'client', claims: { clientId: 'c', issuer: 'test' } }).token;
    res = await fetch(`${base}/auth/mode`, { headers: { authorization: `Bearer ${dmc}` } });
    assert.equal(res.status, 401);
    assert.equal((await res.json() as { error_code: string }).error_code, 'TOKEN_INVALID');
  } finally {
    await control.close();
  }
});

test(':36910 /auth/tokens 全套路由：签发→查询→热改 Scope→轮换→续期→吊销', async () => {
  const control = await startTestControl();
  const { base, dmi, store } = control;
  try {
    // 签发 dmc_
    let res = await fetch(`${base}/auth/tokens`, {
      method: 'POST', headers: authHeaders(dmi, true),
      body: JSON.stringify({ tokenType: 'client', claims: { clientId: 'codex-cli', issuer: 'http-test' }, scope: { profile: 'trusted-full' }, label: 'codex' }),
    });
    assert.equal(res.status, 201);
    const client = await res.json() as { token: string; jti: string; token_hint: string; tokenType: string; claims: { clientId: string }; scope: { profile: string }; created_at: string; expires_at: string | null };
    assert.match(client.token, /^dmc_/);
    assert.equal(client.tokenType, 'client');
    assert.equal(client.claims.clientId, 'codex-cli');
    assert.equal(client.scope.profile, 'trusted-full');
    assert.equal(client.expires_at, null);

    // 列表（无明文）与详情
    res = await fetch(`${base}/auth/tokens?tokenType=client`, { headers: authHeaders(dmi) });
    assert.equal(res.status, 200);
    const listed = await res.json() as { items: Record<string, unknown>[] };
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0]!.jti, client.jti);
    assert.equal(JSON.stringify(listed).includes(client.token), false);
    res = await fetch(`${base}/auth/tokens/${client.jti}`, { headers: authHeaders(dmi) });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as { jti: string }).jti, client.jti);

    // 原地热改 Scope
    res = await fetch(`${base}/auth/tokens/${client.jti}/scope`, {
      method: 'PATCH', headers: authHeaders(dmi, true),
      body: JSON.stringify({ scope: { profile: 'restricted', allowedServices: ['svc-a'], allowedMethods: ['svc-a:get'] } }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as { scope: { profile: string } }).scope.profile, 'restricted');

    // 轮换：旧明文立即失效，新明文可用
    res = await fetch(`${base}/auth/tokens/${client.jti}/rotate`, { method: 'POST', headers: authHeaders(dmi, true), body: '{}' });
    assert.equal(res.status, 200);
    const rotated = await res.json() as { token: string; jti: string; token_hint: string; rotated_at: string };
    assert.notEqual(rotated.token, client.token);
    assert.equal(store.verifyDataToken(client.token).ok, false);
    assert.equal(store.verifyDataToken(rotated.token).ok, true);

    // 签发 dmt_（默认 7200）→ 续期 → 受硬上限
    res = await fetch(`${base}/auth/tokens`, {
      method: 'POST', headers: authHeaders(dmi, true),
      body: JSON.stringify({
        tokenType: 'task', claims: { sessionId: 'sess-http', jobId: 'job-http', attemptId: 'a1', lockedTraceId: 'trace-http', roleLayer: 'L3', issuer: 'http-test' },
        scope: { profile: 'restricted', readOnly: true, allowedNodes: ['localhost'], allowedServices: ['svc-a'] },
      }),
    });
    assert.equal(res.status, 201);
    const task = await res.json() as { token: string; jti: string; expires_at: string; created_at: string };
    assert.equal(Date.parse(task.expires_at) - Date.parse(task.created_at), 7200 * 1000);
    res = await fetch(`${base}/auth/tokens/${task.jti}/renew`, { method: 'POST', headers: authHeaders(dmi, true), body: JSON.stringify({ extendSec: 7200 }) });
    assert.equal(res.status, 200);
    const renewed = await res.json() as { jti: string; expires_at: string };
    assert.equal(Date.parse(renewed.expires_at) - Date.parse(task.created_at), 14400 * 1000);

    // dmt_ 提权被拒（readOnly true → false）
    res = await fetch(`${base}/auth/tokens/${task.jti}/scope`, {
      method: 'PATCH', headers: authHeaders(dmi, true),
      body: JSON.stringify({ scope: { profile: 'restricted', readOnly: false, allowedNodes: ['localhost'], allowedServices: ['svc-a'] } }),
    });
    assert.equal(res.status, 400);
    assert.equal((await res.json() as { error_code: string }).error_code, 'SCOPE_ESCALATION');

    // ensure-session 幂等 upsert
    const ensureBody = JSON.stringify({
      sessionId: 'sess-ensure-http', roleLayer: 'L1', roleId: 'alice', superagentId: 'sa',
      scope: { profile: 'restricted', allowedServices: ['svc-a'] },
    });
    res = await fetch(`${base}/auth/tokens/ensure-session`, { method: 'POST', headers: authHeaders(dmi, true), body: ensureBody });
    assert.equal(res.status, 200);
    const ensured = await res.json() as { jti: string; created: boolean; token?: string };
    assert.equal(ensured.created, true);
    assert.match(ensured.token ?? '', /^dms_/);
    res = await fetch(`${base}/auth/tokens/ensure-session`, {
      method: 'POST', headers: authHeaders(dmi, true),
      body: JSON.stringify({ sessionId: 'sess-ensure-http', roleLayer: 'L1', scope: { profile: 'restricted', allowedServices: ['svc-b'] } }),
    });
    const ensuredAgain = await res.json() as { jti: string; created: boolean; token?: string };
    assert.equal(ensuredAgain.created, false);
    assert.equal(ensuredAgain.jti, ensured.jti);
    assert.equal(ensuredAgain.token, undefined);

    // revoke-by-session / revoke-by-job
    res = await fetch(`${base}/auth/tokens/revoke-by-session`, {
      method: 'POST', headers: authHeaders(dmi, true), body: JSON.stringify({ sessionId: 'sess-ensure-http', reason: '归档' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as { revokedCount: number }).revokedCount, 1);
    res = await fetch(`${base}/auth/tokens/revoke-by-job`, {
      method: 'POST', headers: authHeaders(dmi, true), body: JSON.stringify({ jobId: 'job-http' }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json() as { revokedCount: number }).revokedCount, 1);
    assert.equal(store.verifyDataToken(task.token).ok, false);

    // DELETE 单条吊销（幂等）
    res = await fetch(`${base}/auth/tokens/${client.jti}`, { method: 'DELETE', headers: authHeaders(dmi, true), body: JSON.stringify({ reason: 'done' }) });
    assert.equal(res.status, 200);
    const deleted = await res.json() as { revoked: boolean; revoked_at: string };
    assert.equal(deleted.revoked, true);
    assert.equal(typeof deleted.revoked_at, 'string');
    res = await fetch(`${base}/auth/tokens/${client.jti}`, { method: 'DELETE', headers: authHeaders(dmi, true) });
    assert.equal(res.status, 200);

    // 非法 / 不存在
    res = await fetch(`${base}/auth/tokens`, { method: 'POST', headers: authHeaders(dmi, true), body: JSON.stringify({ tokenType: 'client', claims: {} }) });
    assert.equal(res.status, 400);
    assert.equal((await res.json() as { error_code: string }).error_code, 'INVALID_ARGUMENT');
    res = await fetch(`${base}/auth/tokens/tok_nope`, { headers: authHeaders(dmi) });
    assert.equal(res.status, 404);
  } finally {
    await control.close();
  }
});

test(':36910 鉴权模式切换与审计查询', async () => {
  const control = await startTestControl();
  const { base, dmi, store } = control;
  try {
    let res = await fetch(`${base}/auth/mode`, { headers: authHeaders(dmi) });
    assert.equal((await res.json() as { mode: string }).mode, 'audit');
    res = await fetch(`${base}/auth/mode`, { method: 'PATCH', headers: authHeaders(dmi, true), body: JSON.stringify({ mode: 'strict' }) });
    assert.equal(res.status, 200);
    const modeBody = await res.json() as { mode: string; updated_at: string };
    assert.equal(modeBody.mode, 'strict');
    assert.equal(typeof modeBody.updated_at, 'string');
    assert.equal(store.getMode(), 'strict');
    res = await fetch(`${base}/auth/mode`, { method: 'PATCH', headers: authHeaders(dmi, true), body: JSON.stringify({ mode: 'nope' }) });
    assert.equal(res.status, 400);

    store.appendAuditEvent({ event: 'mcp_tool_call', traceId: 'trace-audit-1', sessionId: 'sess-a', jobId: 'job-a', tool: 'dreammate_invoke', decision: 'allow' });
    store.appendAuditEvent({ event: 'mcp_tool_call', traceId: 'trace-audit-2', tool: 'dreammate_search_tools', decision: 'deny', denyReason: 'SCOPE_DENIED' });
    res = await fetch(`${base}/auth/audit?traceId=trace-audit-1`, { headers: authHeaders(dmi) });
    assert.equal(res.status, 200);
    const audit = await res.json() as { items: { traceId: string; tool: string }[] };
    assert.equal(audit.items.length, 1);
    assert.equal(audit.items[0]!.tool, 'dreammate_invoke');
    res = await fetch(`${base}/auth/audit?limit=1`, { headers: authHeaders(dmi) });
    assert.equal((await res.json() as { items: unknown[] }).items.length, 1);
  } finally {
    await control.close();
  }
});

test('requireIssuerAuth: false 的显式测试选项仍可用（旧调用方兼容）', async () => {
  const control = await startTestControl({ requireIssuerAuth: false });
  try {
    const res = await fetch(`${control.base}/auth/mode`);
    assert.equal(res.status, 200);
    const body = await res.json() as { mode: string };
    assert.equal(body.mode, 'audit');
  } finally {
    await control.close();
  }
});
