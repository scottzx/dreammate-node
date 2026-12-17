import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as plugin from '../src/index.js';
import { startAuthHarness } from './auth-test-harness.mjs';
import {
  DreammateAuthError,
  DreammateSessionAuthService,
  buildLazySessionScope,
  callDreammateMcpToolHttp,
  resolveSessionAuthOptions,
} from '../src/session-auth.js';

function cordisContext(initialServices = {}) {
  const disposers = [];
  const definitions = new Map();
  const services = new Map(Object.entries(initialServices));
  const injectors = [];

  function runInjector(entry) {
    if (entry.active) return;
    if (!entry.deps.every(dep => services.has(dep))) return;
    const childDisposers = [];
    const childCtx = {
      effect(body) {
        const dispose = body();
        if (typeof dispose === 'function') childDisposers.push(dispose);
      },
    };
    for (const dep of entry.deps) childCtx[dep] = services.get(dep);
    entry.active = {
      dispose() {
        for (const dispose of childDisposers.reverse()) dispose();
      },
    };
    entry.callback(childCtx);
  }

  function provide(serviceName, value) {
    services.set(serviceName, value);
    for (const entry of injectors) runInjector(entry);
    return () => {
      services.delete(serviceName);
      for (const entry of injectors) {
        if (entry.deps.includes(serviceName) && entry.active) {
          entry.active.dispose();
          entry.active = null;
        }
      }
    };
  }

  return {
    definitions,
    getService(name) { return services.get(name); },
    tools: {
      register(tool) {
        definitions.set(tool.name, tool);
        return () => definitions.delete(tool.name);
      },
    },
    inject(deps, callback) {
      const entry = { deps, callback, active: null };
      injectors.push(entry);
      runInjector(entry);
      disposers.push(() => {
        if (entry.active) {
          entry.active.dispose();
          entry.active = null;
        }
      });
    },
    async effect(body) {
      const dispose = await body();
      if (typeof dispose === 'function') disposers.push(dispose);
    },
    provide,
    async dispose() {
      for (const dispose of disposers.reverse()) await dispose();
    },
  };
}

test('ensureSessionToken 幂等 upsert、scope 热更新与未建账 updateScope 静默 no-op', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken });

  const scopeA = buildLazySessionScope({ cwd: '/tmp/proj-a' });
  const first = await svc.ensureSessionToken({
    sessionId: 'sess-upsert', roleLayer: 'L1', roleId: 'alice', superagentId: 'alice',
    projectRoot: '/tmp/proj-a', scope: scopeA,
  });
  assert.equal(first.created, true);
  assert.match(first.jti, /^tok_/);
  const record = h.store.getToken(first.jti);
  assert.equal(record.tokenType, 'session');
  assert.equal(record.claims.sessionId, 'sess-upsert');
  assert.equal(record.claims.roleLayer, 'L1');
  assert.equal(record.claims.roleId, 'alice');
  assert.equal(record.claims.superagentId, 'alice');
  assert.deepEqual(record.scope.skillScope.allowedProjectRoots, ['/tmp/proj-a']);

  const tokenBefore = svc.getCachedSessionToken('sess-upsert').token;
  assert.match(tokenBefore, /^dms_/);

  // 同 sessionId 再次 ensure：复用 jti、原地刷新 scope、不换 token
  const scopeB = { ...buildLazySessionScope({ cwd: '/tmp/proj-b' }), allowedServices: ['svc-a'] };
  const second = await svc.ensureSessionToken({ sessionId: 'sess-upsert', roleLayer: 'L1', roleId: 'alice', scope: scopeB });
  assert.equal(second.created, false);
  assert.equal(second.jti, first.jti);
  assert.deepEqual(h.store.getToken(first.jti).scope.allowedServices, ['svc-a']);
  assert.deepEqual(h.store.getToken(first.jti).scope.skillScope.allowedProjectRoots, ['/tmp/proj-b']);
  assert.equal(svc.getCachedSessionToken('sess-upsert').token, tokenBefore);
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'sess-upsert' }).length, 1, '幂等 upsert 不得签发第二个 token');

  const scopeC = { ...scopeB, allowedServices: ['svc-b'] };
  const updated = await svc.updateScope('sess-upsert', scopeC);
  assert.deepEqual(updated, { updated: true, jti: first.jti });
  assert.deepEqual(h.store.getToken(first.jti).scope.allowedServices, ['svc-b']);

  // 未建账 session 的 updateScope 静默 no-op，绝不抛错
  const noop = await svc.updateScope('never-created-session', scopeC);
  assert.deepEqual(noop, { updated: false });
});

test('revokeSession / revokeJob 幂等吊销；被吊销的 sessionId 懒创建直接 TOKEN_REVOKED，绝不静默重签', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken });

  const ensured = await svc.ensureSessionToken({
    sessionId: 'sess-revoke', roleLayer: 'L2', scope: buildLazySessionScope({ cwd: '/tmp/revoke-proj' }),
  });
  const token = svc.getCachedSessionToken('sess-revoke').token;
  assert.equal(h.store.verifyDataToken(token).ok, true);

  assert.deepEqual(await svc.revokeSession('sess-revoke', '角色禁用'), { revokedCount: 1 });
  assert.equal(svc.getCachedSessionToken('sess-revoke'), undefined);
  assert.equal(svc.isSessionRevoked('sess-revoke'), true);
  assert.equal(h.store.verifyDataToken(token).ok, false);
  assert.deepEqual(await svc.revokeSession('sess-revoke'), { revokedCount: 0 }, 'revokeSession 幂等');
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'sess-revoke', includeRevoked: true }).length, 1);

  await assert.rejects(
    svc.resolveTokenForDshTool({ agent: { id: 'sess-revoke' } }),
    error => error instanceof DreammateAuthError && error.code === 'TOKEN_REVOKED',
    '已吊销的 sessionId 不得被懒创建路径绕过',
  );
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'sess-revoke', includeRevoked: true }).length, 1,
    'TOKEN_REVOKED 之后不得静默重新签发');

  const job = await svc.issueTaskToken({
    jobId: 'job-9', attemptId: 'attempt-1', traceId: 'trace-9', sessionId: 'sess-other', roleLayer: 'L3',
  });
  assert.match(job.token, /^dmt_/);
  assert.equal(h.store.verifyDataToken(job.token).ok, true);
  assert.deepEqual(await svc.revokeJob('job-9', 'completed'), { revokedCount: 1 });
  assert.deepEqual(await svc.revokeJob('job-9'), { revokedCount: 0 }, 'revokeJob 幂等');
  assert.equal(h.store.verifyDataToken(job.token).ok, false);
});

test('插件 apply 注册 Cordis dreammateSessionAuth；卸载只清本地引用，绝不误吊销持久化 dms_', async t => {
  const h = await startAuthHarness(t);
  const ctx = cordisContext();
  await plugin.apply(ctx, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
  });
  const service = ctx.getService('dreammateSessionAuth');
  assert.ok(service, 'apply 必须 provide dreammateSessionAuth');
  assert.equal(typeof service.ensureSessionToken, 'function');
  assert.equal(typeof service.updateScope, 'function');
  assert.equal(typeof service.revokeSession, 'function');
  assert.equal(typeof service.revokeJob, 'function');
  assert.equal(typeof service.resolveTokenForDshTool, 'function');

  const ensured = await service.ensureSessionToken({
    sessionId: 'l1-persisted', roleLayer: 'L1', roleId: 'alice',
    scope: buildLazySessionScope({ cwd: '/tmp/l1' }),
  });
  const token = service.getCachedSessionToken('l1-persisted').token;

  await ctx.dispose();
  assert.equal(ctx.getService('dreammateSessionAuth'), undefined, '卸载后服务引用解除');
  // 插件卸载/重载只解绑本地引用，绝不吊销持久化在 dreammate-node 里的活跃 dms_
  assert.equal(h.store.getToken(ensured.jti).revoked_at, null);
  assert.equal(h.store.verifyDataToken(token).ok, true);
});

test('DSH ctx.tools 通路：按 exec.agent.id 懒签发 dms_ 并带 Authorization: Bearer 调 :36908/mcp', async t => {
  const h = await startAuthHarness(t);
  const ctx = cordisContext();
  await plugin.apply(ctx, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
  });
  const tool = ctx.definitions.get('dreammate_list_services');
  assert.ok(tool);
  const exec = {
    agent: { id: 'dsh-lazy-session', session: { header: { cwd: '/tmp/dsh-project' } } },
    signal: new AbortController().signal,
  };

  const result = await tool.execute({}, exec);
  assert.notEqual(result.isError, true);
  assert.ok(Array.isArray(result.content));

  const issued = h.store.listTokens({ tokenType: 'session', sessionId: 'dsh-lazy-session' });
  assert.equal(issued.length, 1, '第一个 DSH 工具调用应懒签发一个 dms_');
  assert.equal(issued[0].claims.roleLayer, 'L2');
  assert.equal(issued[0].claims.projectRoot, '/tmp/dsh-project');
  assert.equal(issued[0].scope.profile, 'restricted');
  assert.deepEqual(issued[0].scope.skillScope.allowedProjectRoots, ['/tmp/dsh-project']);
  assert.deepEqual([...issued[0].scope.deniedMethods].sort(),
    ['a2a-gateway:execution_submit', 'a2a-gateway:remote_agent_spawn']);

  // 同一个 sessionId 再调：复用缓存，不重新签发
  await tool.execute({}, exec);
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'dsh-lazy-session' }).length, 1);

  const events = h.store.queryAuditEvents({ sessionId: 'dsh-lazy-session', limit: 50 });
  assert.ok(events.some(event => event.event === 'mcp_tool_call' && event.decision === 'allow'
    && event.tokenType === 'session' && event.transport === 'mcp-http'),
  '必须走 /mcp HTTP 鉴权通路的审计事件');
});

test('DSH 数据面 401 TOKEN_REVOKED：清本地缓存并本地封禁，后续直接报错且绝不静默重签', async t => {
  const h = await startAuthHarness(t);
  const ctx = cordisContext();
  await plugin.apply(ctx, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
  });
  const service = ctx.getService('dreammateSessionAuth');
  const tool = ctx.definitions.get('dreammate_list_services');
  const exec = {
    agent: { id: 'dsh-revoked-session', session: { header: { cwd: '/tmp/dsh-revoked' } } },
    signal: new AbortController().signal,
  };

  await tool.execute({}, exec);
  const issued = h.store.listTokens({ tokenType: 'session', sessionId: 'dsh-revoked-session' });
  assert.equal(issued.length, 1);
  assert.equal(service.hasSession('dsh-revoked-session'), true);

  // 模拟控制面/运维侧吊销：下一次 /mcp 调用将拿到 401 TOKEN_REVOKED
  h.store.revokeToken(issued[0].jti, 'session archived');
  await assert.rejects(tool.execute({}, exec), error => error.code === 'TOKEN_REVOKED');
  assert.equal(service.hasSession('dsh-revoked-session'), false, 'TOKEN_REVOKED 必须立即清本地缓存');
  assert.equal(service.isSessionRevoked('dsh-revoked-session'), true, 'TOKEN_REVOKED 必须本地标记 revoked');

  const tokensAfter = h.store.listTokens({ tokenType: 'session', sessionId: 'dsh-revoked-session', includeRevoked: true });
  assert.equal(tokensAfter.length, 1, '绝不允许静默重新签发新的 dms_ 绕过吊销');
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'dsh-revoked-session' }).length, 0);

  // 再调：本地已封禁，直接 TOKEN_REVOKED（不再打控制面，也不重签）
  await assert.rejects(tool.execute({}, exec), error => error.code === 'TOKEN_REVOKED');
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'dsh-revoked-session', includeRevoked: true }).length, 1);
});

test('dmi_ 读取优先级：issuerToken 配置 / DREAMMATE_ISSUER_TOKEN / issuerTokenPath 文件；非回环 accessUrl 被拒', async t => {
  const h = await startAuthHarness(t);

  // 1) issuerTokenPath 文件（~/.1agents/auth/issuer.token 的测试隔离替代）
  const tokenFile = `${h.dir}/issuer.token`;
  fs.writeFileSync(tokenFile, `${h.issuerToken}\n`, { mode: 0o600 });
  const fromFile = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerTokenPath: tokenFile });
  assert.equal(fromFile.readIssuerToken(), h.issuerToken);
  const r1 = await fromFile.ensureSessionToken({ sessionId: 'sess-file', roleLayer: 'L2', scope: buildLazySessionScope({ cwd: '/tmp/f' }) });
  assert.equal(r1.created, true);

  // 2) 环境变量 DREAMMATE_ISSUER_TOKEN
  const fromEnv = new DreammateSessionAuthService({ accessUrl: h.controlUrl }, { DREAMMATE_ISSUER_TOKEN: h.issuerToken });
  const r2 = await fromEnv.ensureSessionToken({ sessionId: 'sess-env', roleLayer: 'L2', scope: buildLazySessionScope({ cwd: '/tmp/e' }) });
  assert.equal(r2.created, true);

  // 3) 都没有 → 明确的 ISSUER_TOKEN_MISSING
  const none = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerTokenPath: `${h.dir}/missing.token` });
  await assert.rejects(none.ensureSessionToken({ sessionId: 'sess-none', roleLayer: 'L2', scope: buildLazySessionScope({ cwd: '/tmp/n' }) }),
    error => error.code === 'ISSUER_TOKEN_MISSING');

  // 4) 非回环 accessUrl 一律拒绝
  assert.throws(() => new DreammateSessionAuthService({ accessUrl: 'http://192.168.1.20:36910', issuerToken: h.issuerToken }));
  assert.throws(() => resolveSessionAuthOptions({ accessUrl: 'http://example.com:36910' }));
  assert.equal(resolveSessionAuthOptions({}, { DREAMMATE_ACCESS_URL: 'http://127.0.0.1:4567' }).accessUrl, 'http://127.0.0.1:4567');
});

test('DSH 重启后本地 Map 为空：ensureSessionToken created=false 时按活跃 jti rotate 取得新明文并复用', async t => {
  const h = await startAuthHarness(t);
  const first = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken });
  const scope = buildLazySessionScope({ cwd: '/tmp/restart' });
  const ensured = await first.ensureSessionToken({ sessionId: 'sess-restart', roleLayer: 'L1', scope });
  const oldToken = first.getCachedSessionToken('sess-restart').token;

  // 模拟 DSH 插件重载：新实例没有任何本地缓存，但控制面仍持久化着活跃 dms_
  const second = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken });
  const again = await second.ensureSessionToken({ sessionId: 'sess-restart', roleLayer: 'L1', scope });
  assert.equal(again.created, false);
  assert.equal(again.jti, ensured.jti);
  const newToken = second.getCachedSessionToken('sess-restart').token;
  assert.match(newToken, /^dms_/);
  assert.notEqual(newToken, oldToken);
  assert.equal(h.store.verifyDataToken(newToken).ok, true);
  assert.equal(h.store.verifyDataToken(oldToken).ok, false, 'rotate 后旧密文立即失效');
});

test('L3 dmt_ 签发：默认 TTL 7200s；sandboxMode read-only 硬锁 readOnly:true（不可被 execution.scope 放宽）', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken });

  const task = await svc.issueTaskToken({
    jobId: 'job-readonly', attemptId: 'attempt-1', traceId: 'trace-readonly', sessionId: 'worker-sess',
    originSessionId: 'origin-sess', roleId: 'worker-backend', roleLayer: 'L3', projectRoot: '/tmp/worker',
    sandboxMode: 'read-only', scope: { profile: 'restricted', allowedServices: ['*'], readOnly: false },
  });
  assert.match(task.token, /^dmt_/);
  const rec = h.store.getToken(task.jti);
  assert.equal(rec.tokenType, 'task');
  assert.equal(rec.claims.jobId, 'job-readonly');
  assert.equal(rec.claims.attemptId, 'attempt-1');
  assert.equal(rec.claims.lockedTraceId, 'trace-readonly');
  assert.equal(rec.claims.roleLayer, 'L3');
  assert.equal(rec.claims.roleId, 'worker-backend');
  assert.equal(rec.claims.originSessionId, 'origin-sess');
  assert.equal(rec.scope.readOnly, true, 'sandboxMode read-only 必须硬锁 readOnly: true');
  const ttl = Date.parse(rec.expires_at) - Date.parse(rec.created_at);
  assert.equal(ttl, 7200 * 1000, 'dmt_ 默认 TTL 7200s');

  // 未传 execution.scope → 最小安全默认 Scope 含 deniedMethods
  const defaulted = await svc.issueTaskToken({
    jobId: 'job-default-scope', attemptId: 'a2', traceId: 'trace-default', sessionId: 'worker-sess-2', roleLayer: 'L3',
  });
  const rec2 = h.store.getToken(defaulted.jti);
  assert.deepEqual([...rec2.scope.deniedMethods].sort(),
    ['a2a-gateway:execution_submit', 'a2a-gateway:remote_agent_spawn']);
  assert.equal(rec2.scope.profile, 'restricted');
  assert.equal(rec2.scope.readOnly, undefined, '非 read-only 任务不应被硬锁');
});

test('callDreammateMcpToolHttp 解析 JSON-RPC 结果与 error.data.code（SCOPE_DENIED）', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken });
  await svc.ensureSessionToken({
    sessionId: 'sess-scope-deny', roleLayer: 'L2',
    scope: { profile: 'restricted', allowedMcpTools: ['dreammate_list_services'], allowedNodes: ['localhost'], allowedServices: ['*'], allowedMethods: ['*'] },
  });
  const token = svc.getCachedSessionToken('sess-scope-deny').token;

  // 允许的工具 → 正常 result
  const ok = await callDreammateMcpToolHttp({ serviceUrl: h.dataUrl, token, toolName: 'dreammate_list_services', args: {} });
  assert.ok(Array.isArray(ok.content));

  // 不在 allowedMcpTools 的工具 → isError result，structuredContent.error_code === 'SCOPE_DENIED'
  const denied = await callDreammateMcpToolHttp({ serviceUrl: h.dataUrl, token, toolName: 'dreammate_list_nodes', args: {} });
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent.error_code, 'SCOPE_DENIED');
});
