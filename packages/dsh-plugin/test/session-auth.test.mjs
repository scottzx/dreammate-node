import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createServer } from 'node:http';
import * as plugin from '../src/index.js';
import { startAuthHarness } from './auth-test-harness.mjs';
import {
  DreammateAuthError,
  DreammateSessionAuthService,
  buildLazySessionScope,
  callDreammateMcpToolHttp,
  resolveSessionAuthOptions,
  taskTokenCacheKey,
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
  const svc = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath });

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
  const svc = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath });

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
    sessionTokenCachePath: h.tokenCachePath,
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
    sessionTokenCachePath: h.tokenCachePath,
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
    sessionTokenCachePath: h.tokenCachePath,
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
  const fromFile = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerTokenPath: tokenFile, sessionTokenCachePath: h.tokenCachePath });
  assert.equal(fromFile.readIssuerToken(), h.issuerToken);
  const r1 = await fromFile.ensureSessionToken({ sessionId: 'sess-file', roleLayer: 'L2', scope: buildLazySessionScope({ cwd: '/tmp/f' }) });
  assert.equal(r1.created, true);

  // 2) 环境变量 DREAMMATE_ISSUER_TOKEN
  const fromEnv = new DreammateSessionAuthService({ accessUrl: h.controlUrl, sessionTokenCachePath: h.tokenCachePath }, { DREAMMATE_ISSUER_TOKEN: h.issuerToken });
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

test('M11: 插件重载从 0600 会话缓存零 rotate 复用原 dms_；updateScope 缓存未命中经 GET 活跃 jti 仍生效', async t => {
  const h = await startAuthHarness(t);
  const scope = buildLazySessionScope({ cwd: '/tmp/reload' });
  const options = { accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath };
  const first = new DreammateSessionAuthService(options);
  const ensured = await first.ensureSessionToken({ sessionId: 'sess-reload', roleLayer: 'L1', scope });
  const oldToken = first.getCachedSessionToken('sess-reload').token;
  assert.match(oldToken, /^dms_/);
  assert.equal(fs.statSync(h.tokenCachePath).mode & 0o777, 0o600, '会话缓存必须是 0600');
  assert.match(fs.readFileSync(h.tokenCachePath, 'utf8'), new RegExp(oldToken));

  // 模拟 DSH 插件重载：新实例凭 0600 文件恢复原 dms_ 明文，零 rotate、零重连
  const second = new DreammateSessionAuthService(options);
  assert.equal(second.getCachedSessionToken('sess-reload').token, oldToken);
  const again = await second.ensureSessionToken({ sessionId: 'sess-reload', roleLayer: 'L1', scope });
  assert.equal(again.created, false);
  assert.equal(again.jti, ensured.jti);
  assert.equal(second.getCachedSessionToken('sess-reload').token, oldToken);
  assert.equal(h.store.verifyDataToken(oldToken).ok, true);
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'sess-reload' }).length, 1, '重载不得签发第二个 token');
  assert.equal(h.store.getToken(ensured.jti).rotated_at ?? null, null, '绝不能静默 rotate 踢掉已有持有者');

  // 本地 Map 未命中（另起无缓存实例）→ updateScope 经 GET /auth/tokens?sessionId=...&tokenType=session 找到活跃 jti 再 PATCH
  const third = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: path.join(h.dir, 'other-cache.json'),
  });
  assert.equal(third.hasSession('sess-reload'), false);
  const nextScope = { ...scope, allowedServices: ['svc-after-reload'] };
  assert.deepEqual(await third.updateScope('sess-reload', nextScope), { updated: true, jti: ensured.jti });
  assert.deepEqual(h.store.getToken(ensured.jti).scope.allowedServices, ['svc-after-reload']);
});

test('M11: ensureSessionToken 绝不静默 rotate；无 0600 明文缓存时显式报错且既有活跃 dms_ 仍有效', async t => {
  const h = await startAuthHarness(t);
  const scope = buildLazySessionScope({ cwd: '/tmp/no-rotate' });
  const first = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  const ensured = await first.ensureSessionToken({ sessionId: 'sess-no-rotate', roleLayer: 'L1', scope });
  const oldToken = first.getCachedSessionToken('sess-no-rotate').token;

  // 新实例没有可读的 0600 缓存（模拟缓存丢失）→ 绝不能 POST rotate
  const second = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: path.join(h.dir, 'missing-cache.json'),
  });
  await assert.rejects(
    second.ensureSessionToken({ sessionId: 'sess-no-rotate', roleLayer: 'L1', scope }),
    error => error instanceof DreammateAuthError && error.code === 'TOKEN_PLAINTEXT_UNAVAILABLE',
  );
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'sess-no-rotate' }).length, 1);
  assert.equal(h.store.verifyDataToken(oldToken).ok, true, '既有持有者的 dms_ 必须仍然有效');
  assert.equal(h.store.getToken(ensured.jti).rotated_at ?? null, null);
});

test('M11: revokeSession 与 TOKEN_REVOKED 立即从内存和 0600 磁盘缓存清除该条记录', async t => {
  const h = await startAuthHarness(t);
  const scope = buildLazySessionScope({ cwd: '/tmp/clear' });
  const svc = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  const a = await svc.ensureSessionToken({ sessionId: 'sess-clear-a', roleLayer: 'L1', scope });
  const tokenA = svc.getCachedSessionToken('sess-clear-a').token;
  assert.match(fs.readFileSync(h.tokenCachePath, 'utf8'), new RegExp(tokenA));
  await svc.revokeSession('sess-clear-a', 'for test');
  assert.equal(svc.getCachedSessionToken('sess-clear-a'), undefined);
  assert.equal(fs.readFileSync(h.tokenCachePath, 'utf8').includes('sess-clear-a'), false);
  assert.equal(fs.readFileSync(h.tokenCachePath, 'utf8').includes(tokenA), false);
  const reloaded = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  assert.equal(reloaded.getCachedSessionToken('sess-clear-a'), undefined);

  const b = await svc.ensureSessionToken({ sessionId: 'sess-clear-b', roleLayer: 'L1', scope });
  assert.equal(svc.hasSession('sess-clear-b'), true);
  svc.noteDataPlaneAuthError('sess-clear-b', 'TOKEN_REVOKED');
  assert.equal(svc.hasSession('sess-clear-b'), false);
  assert.equal(svc.isSessionRevoked('sess-clear-b'), true);
  assert.equal(fs.readFileSync(h.tokenCachePath, 'utf8').includes('sess-clear-b'), false);
  assert.ok(a.jti && b.jti);
});

test('L3 dmt_ 签发：默认 TTL 7200s；sandboxMode read-only 硬锁 readOnly:true（不可被 execution.scope 放宽）', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath });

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
  const svc = new DreammateSessionAuthService({ accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath });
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

test('M3: L3 默认 Scope 在 readOnly:true 下不得填充 allowedMethods 通配，trusted-full 降级 restricted', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });

  // sandboxMode read-only + 无 scope → 默认 lazy Scope 的 allowedMethods:['*'] 必须被剥离
  const task = await svc.issueTaskToken({
    jobId: 'job-m3-readonly-default', sessionId: 'worker-m3-a', roleLayer: 'L3', sandboxMode: 'read-only',
  });
  const rec = h.store.getToken(task.jti);
  assert.equal(rec.scope.readOnly, true);
  assert.equal(Object.hasOwn(rec.scope, 'allowedMethods'), false,
    'readOnly 下绝不能默认填充 allowedMethods: [\'*\']');
  assert.equal(rec.scope.profile, 'restricted');

  // 调用方自带 trusted-full + allowedMethods:['*'] → 降级 restricted 并剥离通配，只能靠显式精确方法白名单
  const attackerScope = {
    profile: 'trusted-full', allowedServices: ['*'], allowedMethods: ['*'], readOnly: false,
  };
  const task2 = await svc.issueTaskToken({
    jobId: 'job-m3-readonly-scope', sessionId: 'worker-m3-b', roleLayer: 'L3',
    sandboxMode: 'read-only', scope: attackerScope,
  });
  const rec2 = h.store.getToken(task2.jti);
  assert.equal(rec2.scope.readOnly, true, 'sandboxMode read-only 必须硬锁');
  assert.equal(rec2.scope.profile, 'restricted');
  assert.equal(Object.hasOwn(rec2.scope, 'allowedMethods'), false);
  assert.equal(attackerScope.readOnly, false, '不得修改调用方传入的 scope 对象');

  // 显式声明的精确只读方法可以保留；宽泛通配一律剥离
  const task3 = await svc.issueTaskToken({
    jobId: 'job-m3-readonly-exact', sessionId: 'worker-m3-c', roleLayer: 'L3', sandboxMode: 'read-only',
    scope: { profile: 'restricted', allowedServices: ['*'], allowedMethods: ['svc:read', 'svc:*'], readOnly: true },
  });
  assert.deepEqual(h.store.getToken(task3.jti).scope.allowedMethods, ['svc:read']);
});

test('M10: 无 jobId 的 L1/L2 ACP 会话 sandboxMode read-only 同样硬锁 readOnly:true，不可被 scope.readOnly=false 绕过', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  const attackerScope = {
    profile: 'trusted-full', allowedServices: ['*'], allowedMethods: ['*'], readOnly: false,
  };
  const resolved = await svc.resolveForAcpContext({
    sessionId: 'acp-l1-readonly', cwd: '/tmp/acp-readonly',
    execution: { sandboxMode: 'read-only', scope: attackerScope },
  });
  assert.match(resolved.token, /^dms_/);
  const rec = h.store.getToken(resolved.jti);
  assert.equal(rec.scope.readOnly, true, 'L1/L2 无 jobId 也必须被 sandboxMode read-only 硬锁');
  assert.equal(rec.scope.profile, 'restricted');
  assert.equal(Object.hasOwn(rec.scope, 'allowedMethods'), false);
  assert.equal(attackerScope.readOnly, false, '不得修改调用方传入的 execution.scope');

  // 真实链路：无 jobId 的 L1 ACP 会话经 oneagentsAcpMcp.resolve 注入的 dms_ 同样被硬锁（读-only 方法不被通配放行）
  const registry = cordisContext({ oneagentsAcpMcp: { register(provider) { registry._provider = provider; return () => {}; } } });
  t.after(() => registry.dispose());
  await plugin.apply(registry, {
    serviceUrl: h.dataUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
    sessionTokenCachePath: h.tokenCachePath,
  });
  const descriptor = await registry._provider.resolve({
    sessionId: 'acp-l1-real-readonly', agent: 'claude', cwd: '/tmp/acp-l1-real',
    execution: { roleLayer: 'L1', sandboxMode: 'read-only', scope: { profile: 'trusted-full', allowedServices: ['*'], allowedMethods: ['*'], readOnly: false } },
  });
  const env = descriptor.env.find(item => item.name === 'DREAMMATE_MCP_TOKEN');
  assert.ok(env && /^dms_/.test(env.value));
  const realRecord = h.store.listTokens({ tokenType: 'session', sessionId: 'acp-l1-real-readonly' })[0];
  assert.equal(realRecord.scope.readOnly, true);
  assert.equal(realRecord.scope.profile, 'restricted');
  assert.equal(Object.hasOwn(realRecord.scope, 'allowedMethods'), false);

  // 未传 execution.scope：默认 lazy scope 也要硬锁并剥离 allowedMethods 通配
  const defaulted = await svc.resolveForAcpContext({
    sessionId: 'acp-l2-readonly-default', cwd: '/tmp/acp-readonly-default',
    execution: { sandboxMode: 'read-only' },
  });
  const rec2 = h.store.getToken(defaulted.jti);
  assert.equal(rec2.scope.readOnly, true);
  assert.equal(Object.hasOwn(rec2.scope, 'allowedMethods'), false);
});

test('S5: ctx.tools.execute 的 CallToolResult.isError 内嵌 TOKEN_REVOKED 立即清缓存并本地封禁', async t => {
  const h = await startAuthHarness(t);
  let calls = 0;
  const server = createServer(async (req, res) => {
    calls += 1;
    for await (const _chunk of req) { /* drain request body */ }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        isError: true,
        content: [{ type: 'text', text: JSON.stringify({ error_code: 'TOKEN_REVOKED', error: 'revoked at data plane' }) }],
        structuredContent: { error_code: 'TOKEN_REVOKED' },
      },
    }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  const serviceUrl = `http://127.0.0.1:${server.address().port}`;

  const ctx = cordisContext();
  await plugin.apply(ctx, {
    serviceUrl, accessUrl: h.controlUrl, issuerToken: h.issuerToken, serviceMode: 'external',
    sessionTokenCachePath: h.tokenCachePath,
  });
  const service = ctx.getService('dreammateSessionAuth');
  const tool = ctx.definitions.get('dreammate_list_services');
  const exec = {
    agent: { id: 'sess-s5-inline', session: { header: { cwd: '/tmp/s5' } } },
    signal: new AbortController().signal,
  };

  await assert.rejects(tool.execute({}, exec), error => error.code === 'TOKEN_REVOKED');
  assert.equal(calls, 1);
  assert.equal(service.hasSession('sess-s5-inline'), false, 'isError 内嵌 TOKEN_REVOKED 必须立即清本地缓存');
  assert.equal(service.isSessionRevoked('sess-s5-inline'), true, 'isError 内嵌 TOKEN_REVOKED 必须本地封禁');
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'sess-s5-inline' }).length, 1);

  await assert.rejects(tool.execute({}, exec), error => error.code === 'TOKEN_REVOKED');
  assert.equal(calls, 1, '本地封禁后不得再打数据面，也不得留重试竞态窗口');
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'sess-s5-inline', includeRevoked: true }).length, 1,
    '不得静默重新签发');
});

test('S2 并发合并写入：两实例写 sess-A / sess-B 到同一 0600 文件，互不覆盖且各自删除只删本条', async t => {
  const h = await startAuthHarness(t);
  const originalRename = fs.renameSync;
  const options = { accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath };
  try {
    const a = new DreammateSessionAuthService(options);
    const b = new DreammateSessionAuthService(options);
    const originalEnsure = b.ensureSessionToken.bind(b);
    // 让 A 请求在 B 写入磁盘之后才恢复：B 完成后，A 才把它从磁盘重新读入并原地合并。
    let releaseA;
    const gateA = new Promise(resolve => { releaseA = resolve; });
    let aStarted;
    const startedA = new Promise(resolve => { aStarted = resolve; });
    a.ensureSessionToken = async (input) => {
      if (input.sessionId === 'sess-A') {
        aStarted();
        await gateA;
      }
      return DreammateSessionAuthService.prototype.ensureSessionToken.call(a, input);
    };
    b.ensureSessionToken = async (input) => {
      if (input.sessionId === 'sess-B') {
        await startedA;
        const result = await originalEnsure(input);
        releaseA();
        return result;
      }
      return originalEnsure(input);
    };
    try {
      const [ra, rb] = await Promise.all([
        a.ensureSessionToken({ sessionId: 'sess-A', roleLayer: 'L2', scope: buildLazySessionScope() }),
        b.ensureSessionToken({ sessionId: 'sess-B', roleLayer: 'L2', scope: buildLazySessionScope() }),
      ]);
      assert.equal(ra.created && rb.created, true);
      const restored = new DreammateSessionAuthService(options);
      console.error('cache', fs.readFileSync(h.tokenCachePath, 'utf8'));
      assert.equal(restored.getCachedSessionToken('sess-A')?.token, a.getCachedSessionToken('sess-A').token, 'A token');
      assert.equal(restored.getCachedSessionToken('sess-B')?.token, b.getCachedSessionToken('sess-B').token, 'B token');
      assert.equal(fs.statSync(h.tokenCachePath).mode & 0o777, 0o600);
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(h.tokenCachePath, 'utf8')).tokens).sort(), ['sess-A', 'sess-B'], 'merged keys');

      // 旧实例不持有对端会话，但删除自己条目时必须保留其它实例写下的条目。
      await a.revokeSession('sess-A', 'merged delete');
      const afterDelete = new DreammateSessionAuthService(options);
      assert.equal(afterDelete.getCachedSessionToken('sess-A'), undefined);
      assert.equal(afterDelete.getCachedSessionToken('sess-B')?.token, b.getCachedSessionToken('sess-B').token, 'delete merged B');

      const temps = [];
      fs.renameSync = (from, to) => {
        if (String(to) === h.tokenCachePath) temps.push(String(from));
        return originalRename(from, to);
      };
      const oldTokens = Object.keys(JSON.parse(fs.readFileSync(h.tokenCachePath, 'utf8')).tokens).sort();
      await a.ensureSessionToken({ sessionId: 'sess-C', roleLayer: 'L2', scope: buildLazySessionScope() });
      assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(h.tokenCachePath, 'utf8')).tokens).sort(), ['sess-B', 'sess-C']);
      assert.equal(oldTokens.length, 1);
      assert.match(temps.at(-1), new RegExp(`\\.tmp\\.${process.pid}\\.[a-f0-9]{8}$`), '临时文件名应含 PID 与随机后缀');
      assert.equal(fs.existsSync(temps.at(-1)), false, 'rename 后不应遗留临时文件');
    } finally { fs.renameSync = originalRename; }
  } finally {
    fs.renameSync = originalRename;
  }
});

test('S1 损坏缓存：读取、解析、写入失败均有脱敏诊断，绝不把缓存明文打进日志', async t => {
  const h = await startAuthHarness(t);
  const options = (diag) => ({ accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath, onDiagnostic: diag });
  const notices = [];
  const broken = '{ "secret": "' + h.issuerToken + '", "raw": ' ;
  fs.writeFileSync(h.tokenCachePath, broken, { mode: 0o600 });
  const service = new DreammateSessionAuthService(options(message => notices.push(message)));
  assert.ok(notices.length >= 1, '损坏缓存必须有诊断');
  const defaults = [];
  const previousWarn = console.warn;
  console.warn = message => defaults.push(message);
  try {
    new DreammateSessionAuthService({ ...options(undefined), onDiagnostic: undefined });
  } finally { console.warn = previousWarn; }
  assert.ok(defaults.some(message => /缓存/.test(message)));
  assert.ok(notices.concat(defaults).every(message => /缓存/.test(message) && !message.includes('dmi_') && !message.includes('raw')));
  const failed = [];
  const service2 = new DreammateSessionAuthService(options(message => failed.push(message)));
  fs.writeFileSync(h.tokenCachePath, '{"version":1,"accessUrl":"' + h.controlUrl + '","tokens":{}}', { mode: 0o600 });
  const originalRename = fs.renameSync;
  try {
    fs.renameSync = (from, to) => {
      if (String(to) === h.tokenCachePath) throw new Error(`无法写入 ${h.dmi_warn_secret}=${h.tokenCachePath}`);
      return originalRename(from, to);
    };
    await service2.ensureSessionToken({ sessionId: 'sess-unreachable', roleLayer: 'L2', scope: buildLazySessionScope() });
  } finally {
    fs.renameSync = originalRename;
  }
  assert.ok(failed.some(message => /持久化失败/.test(message)));
  assert.ok(failed.every(message => !message.includes('dmi_warn_secret') && !message.includes('dmi_') && !message.includes(service2.getCachedSessionToken('sess-unreachable').token)));
  assert.equal(typeof service.onDiagnostic, 'function');
});

test('L3 DSH 工具：按 (sessionId, jobId, attemptId) 签发并缓存 dmt_，同一 attempt 复用、不同 attempt / 过期受控重签', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  const exec = {
    agent: { id: 'dsh-l3-session', session: { header: { cwd: '/tmp/dsh-l3-cwd', parentSession: 'dsh-l3-parent' } } },
    traceId: 'trace-from-exec',
    signal: new AbortController().signal,
  };
  const execution = {
    originSessionId: 'dsh-l3-origin', jobId: 'job-dsh-l3-1', attemptId: 'attempt-dsh-l3-1',
    traceId: 'trace-dsh-l3-locked', roleId: 'worker-l3', sandboxMode: 'read-only',
    projectRoot: '/tmp/dsh-l3-project',
    // execution.scope 试图放宽 readOnly —— 必须被 sandboxMode read-only 硬锁覆盖
    scope: { profile: 'trusted-full', allowedServices: ['*'], allowedMethods: ['*'], readOnly: false },
  };

  const grant = await svc.resolveTokenForDshTool(exec, execution);
  assert.match(grant.token, /^dmt_/);
  assert.equal(grant.tokenType, 'task');
  assert.equal(grant.sessionId, 'dsh-l3-session');
  assert.equal(grant.jobId, 'job-dsh-l3-1');
  assert.equal(grant.attemptId, 'attempt-dsh-l3-1');
  assert.equal(grant.traceId, 'trace-dsh-l3-locked');
  assert.ok(Number.isFinite(grant.expiresAtMs) && grant.expiresAtMs > Date.now());

  const rec = h.store.getToken(grant.jti);
  assert.equal(rec.tokenType, 'task');
  assert.equal(rec.claims.sessionId, 'dsh-l3-session');
  assert.equal(rec.claims.jobId, 'job-dsh-l3-1');
  assert.equal(rec.claims.attemptId, 'attempt-dsh-l3-1');
  assert.equal(rec.claims.lockedTraceId, 'trace-dsh-l3-locked');
  assert.equal(rec.claims.roleLayer, 'L3', '未显式 roleLayer 时默认 L3');
  assert.equal(rec.claims.roleId, 'worker-l3');
  assert.equal(rec.claims.originSessionId, 'dsh-l3-origin');
  assert.equal(rec.claims.projectRoot, '/tmp/dsh-l3-project');
  assert.equal(rec.scope.readOnly, true);
  assert.equal(rec.scope.profile, 'restricted');
  assert.equal(Object.hasOwn(rec.scope, 'allowedMethods'), false, 'readOnly 必须剥离通配 allowedMethods');
  assert.equal(execution.scope.readOnly, false, '不得修改调用方传入的 execution.scope');

  const key = taskTokenCacheKey('dsh-l3-session', 'job-dsh-l3-1', 'attempt-dsh-l3-1');
  assert.equal(key, 'dsh-l3-session\0job-dsh-l3-1\0attempt-dsh-l3-1');
  const cached = svc.taskTokenCache.get(key);
  assert.ok(cached, '首次签发必须写入 attempt 级 dmt_ 缓存');
  assert.equal(cached.jti, grant.jti);
  assert.equal(cached.token, grant.token);
  assert.equal(cached.traceId, 'trace-dsh-l3-locked');
  assert.equal(cached.expiresAtMs, grant.expiresAtMs);
  assert.equal(svc.getCachedSessionToken('dsh-l3-session'), undefined, 'L3 不得签发/缓存 L2 dms_');
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'dsh-l3-session' }).length, 0);

  // 同一 attempt 内多次工具调用复用同一枚 dmt_（不重新签发）
  const again = await svc.resolveTokenForDshTool(exec, execution);
  assert.equal(again.token, grant.token);
  assert.equal(again.jti, grant.jti);
  assert.equal(again.traceId, 'trace-dsh-l3-locked');
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-dsh-l3-1' }).length, 1);

  // 不同 attempt 单独签发
  const attempt2 = await svc.resolveTokenForDshTool(exec, { ...execution, attemptId: 'attempt-dsh-l3-2' });
  assert.notEqual(attempt2.jti, grant.jti);
  assert.notEqual(attempt2.token, grant.token);
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-dsh-l3-1' }).length, 2);
  assert.equal(svc.taskTokenCache.size, 2);

  // 过期缓存受控重签（同一个 attempt key，原 token 已过期不再复用）
  svc.taskTokenCache.get(key).expiresAtMs = Date.now() - 1;
  const reissued = await svc.resolveTokenForDshTool(exec, execution);
  assert.notEqual(reissued.jti, grant.jti);
  assert.match(reissued.token, /^dmt_/);
  assert.equal(reissued.traceId, 'trace-dsh-l3-locked');
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-dsh-l3-1' }).length, 3);
  assert.equal(svc.taskTokenCache.get(key).jti, reissued.jti);

  // 默认值：无 roleLayer → L3；projectRoot 回退 header.cwd；无 execution.traceId → exec.traceId 锁为 lockedTraceId
  const defaults = await svc.resolveTokenForDshTool(exec, {
    jobId: 'job-dsh-l3-defaults', originSessionId: 'dsh-l3-default-origin',
  });
  const defaultRec = h.store.getToken(defaults.jti);
  assert.equal(defaultRec.claims.roleLayer, 'L3');
  assert.equal(defaultRec.claims.projectRoot, '/tmp/dsh-l3-cwd');
  assert.equal(defaultRec.claims.lockedTraceId, 'trace-from-exec');
  assert.equal(defaults.traceId, 'trace-from-exec');
  assert.ok(svc.taskTokenCache.has('dsh-l3-session\0job-dsh-l3-defaults\0'));

  // 未传 execution.scope + read-only：默认 lazy Scope 带 deniedMethods，同时剥离通配 allowedMethods
  const readOnlyDefault = await svc.resolveTokenForDshTool(exec, {
    jobId: 'job-dsh-l3-readonly-default', attemptId: 'attempt-default', sandboxMode: 'read-only',
  });
  const readOnlyRec = h.store.getToken(readOnlyDefault.jti);
  assert.equal(readOnlyRec.scope.readOnly, true);
  assert.equal(readOnlyRec.scope.profile, 'restricted');
  assert.equal(Object.hasOwn(readOnlyRec.scope, 'allowedMethods'), false);
  assert.deepEqual([...readOnlyRec.scope.deniedMethods].sort(),
    ['a2a-gateway:execution_submit', 'a2a-gateway:remote_agent_spawn']);
});

test('L3 DSH 工具：并发同一 attempt 的签发 single-flight 只打一次控制面', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  const exec = {
    agent: { id: 'dsh-l3-concurrent', session: { header: { cwd: '/tmp/l3-concurrent' } } },
    signal: new AbortController().signal,
  };
  const execution = {
    jobId: 'job-l3-concurrent', attemptId: 'attempt-c', traceId: 'trace-c', sandboxMode: 'read-only',
  };
  const grants = await Promise.all(Array.from({ length: 6 }, () => svc.resolveTokenForDshTool(exec, execution)));
  assert.equal(new Set(grants.map(item => item.jti)).size, 1);
  assert.equal(new Set(grants.map(item => item.token)).size, 1);
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-l3-concurrent' }).length, 1,
    '并发调用只能签发一枚 dmt_');
  assert.equal(svc.taskTokenCache.size, 1);
  assert.equal(svc.taskTokenFlights.size, 0, 'single-flight 完成后必须释放');
});

test('revokeJob / revokeToken 清 dmt_ 缓存并按 job 本地封禁，之后绝不静默重签', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  const exec = {
    agent: { id: 'dsh-l3-revoke', session: { header: { cwd: '/tmp/l3-revoke' } } },
    signal: new AbortController().signal,
  };
  const execution = {
    jobId: 'job-l3-revoke', attemptId: 'attempt-r1', traceId: 'trace-r', sandboxMode: 'read-only',
  };
  const first = await svc.resolveTokenForDshTool(exec, execution);
  const secondAttempt = await svc.resolveTokenForDshTool(exec, { ...execution, attemptId: 'attempt-r2' });
  const otherJob = await svc.resolveTokenForDshTool(exec, { ...execution, jobId: 'job-l3-other', attemptId: 'attempt-o' });
  const key1 = taskTokenCacheKey('dsh-l3-revoke', 'job-l3-revoke', 'attempt-r1');
  const key2 = taskTokenCacheKey('dsh-l3-revoke', 'job-l3-revoke', 'attempt-r2');
  const otherKey = taskTokenCacheKey('dsh-l3-revoke', 'job-l3-other', 'attempt-o');
  assert.equal(svc.taskTokenCache.size, 3);

  // revokeToken(jti) 只清对应 dmt_ 缓存（不封禁 job，后续允许受控重签）
  const revoked = await svc.revokeToken(first.jti, 'single token revoke');
  assert.equal(revoked.revoked, true);
  assert.equal(svc.taskTokenCache.has(key1), false);
  assert.equal(svc.taskTokenCache.has(key2), true);
  assert.equal(svc.taskTokenCache.has(otherKey), true);
  assert.equal(svc.isJobRevoked('job-l3-revoke'), false);
  const reissued = await svc.resolveTokenForDshTool(exec, execution);
  assert.notEqual(reissued.jti, first.jti);
  assert.equal(h.store.verifyDataToken(reissued.token).ok, true);
  assert.equal(svc.taskTokenCache.has(key1), true);

  // revokeJob 清掉该 job 的全部 attempt 缓存并本地封禁
  const result = await svc.revokeJob('job-l3-revoke', 'completed');
  assert.equal(result.revokedCount, 2, '仍活跃的两次 attempt 都应被控制面吊销');
  assert.equal(svc.isJobRevoked('job-l3-revoke'), true);
  assert.equal(svc.taskTokenCache.has(key1), false);
  assert.equal(svc.taskTokenCache.has(key2), false);
  assert.equal(svc.taskTokenCache.has(otherKey), true, '其他 job 的 dmt_ 缓存不受影响');
  assert.equal(h.store.verifyDataToken(reissued.token).ok, false);
  assert.equal(h.store.verifyDataToken(secondAttempt.token).ok, false);
  assert.equal(h.store.verifyDataToken(otherJob.token).ok, true);

  const before = h.store.listTokens({ tokenType: 'task', jobId: 'job-l3-revoke', includeRevoked: true }).length;
  for (const attempt of [execution, { ...execution, attemptId: 'attempt-r2' }, { ...execution, attemptId: 'attempt-r3' }]) {
    await assert.rejects(
      svc.resolveTokenForDshTool(exec, attempt),
      error => error instanceof DreammateAuthError && error.code === 'TOKEN_REVOKED',
      '终态吊销后本地封禁该 jobId，绝不静默重签（含新 attempt）',
    );
  }
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-l3-revoke', includeRevoked: true }).length, before,
    'revokeJob 之后不得再签发该 job 的 dmt_');
});

test('noteDataPlaneAuthError(jobId)：dmt_ TOKEN_REVOKED 只封禁该 job，不误伤同 sessionId 的 L2 dms_', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  const exec = {
    agent: { id: 'dsh-l3-mixed', session: { header: { cwd: '/tmp/l3-mixed' } } },
    signal: new AbortController().signal,
  };
  const sessionGrant = await svc.resolveTokenForDshTool(exec);
  assert.match(sessionGrant.token, /^dms_/);

  const execution = { jobId: 'job-l3-mixed', attemptId: 'attempt-mixed', traceId: 'trace-mixed', sandboxMode: 'read-only' };
  await svc.resolveTokenForDshTool(exec, execution);
  const taskKey = taskTokenCacheKey('dsh-l3-mixed', 'job-l3-mixed', 'attempt-mixed');
  assert.equal(svc.taskTokenCache.has(taskKey), true);

  svc.noteDataPlaneAuthError('dsh-l3-mixed', 'TOKEN_REVOKED', 'job-l3-mixed');
  assert.equal(svc.isJobRevoked('job-l3-mixed'), true);
  assert.equal(svc.taskTokenCache.has(taskKey), false, 'TOKEN_REVOKED 必须清该 job 的 dmt_ 缓存');
  assert.equal(svc.isSessionRevoked('dsh-l3-mixed'), false, 'task 吊销不得误封禁 sessionId');
  assert.equal(svc.hasSession('dsh-l3-mixed'), true, '同 sessionId 的 L2 dms_ 缓存必须保留');
  assert.equal(svc.getCachedSessionToken('dsh-l3-mixed').token, sessionGrant.token);

  // L2 映射仍可正常使用；被吊销 job 的 L3 直接 TOKEN_REVOKED
  const sessionAgain = await svc.resolveTokenForDshTool(exec);
  assert.equal(sessionAgain.token, sessionGrant.token);
  await assert.rejects(
    svc.resolveTokenForDshTool(exec, execution),
    error => error instanceof DreammateAuthError && error.code === 'TOKEN_REVOKED',
  );

  // TOKEN_EXPIRED / TOKEN_INVALID 只清对应 dmt_ 缓存，不封禁 job，允许受控重签
  const expiring = { jobId: 'job-l3-expire', attemptId: 'attempt-expire', traceId: 'trace-expire' };
  const first = await svc.resolveTokenForDshTool(exec, expiring);
  svc.noteDataPlaneAuthError('dsh-l3-mixed', 'TOKEN_EXPIRED', 'job-l3-expire');
  assert.equal(svc.isJobRevoked('job-l3-expire'), false);
  assert.equal(svc.taskTokenCache.has(taskTokenCacheKey('dsh-l3-mixed', 'job-l3-expire', 'attempt-expire')), false);
  const second = await svc.resolveTokenForDshTool(exec, expiring);
  assert.notEqual(second.jti, first.jti);
  svc.noteDataPlaneAuthError('dsh-l3-mixed', 'TOKEN_INVALID', 'job-l3-expire');
  assert.equal(svc.taskTokenCache.has(taskTokenCacheKey('dsh-l3-mixed', 'job-l3-expire', 'attempt-expire')), false);
  const third = await svc.resolveTokenForDshTool(exec, expiring);
  assert.notEqual(third.jti, second.jti);
  assert.equal(svc.hasSession('dsh-l3-mixed'), true, 'task 级过期/无效同样不得清掉 L2 dms_');
});

test('revokeJob 与在途 dmt_ 签发竞态：不写缓存、作废刚签出的 Token 并返回 TOKEN_REVOKED', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  const originalRequest = svc.requestControl.bind(svc);
  let releaseIssue;
  let markStarted;
  const started = new Promise(resolve => { markStarted = resolve; });
  const gate = new Promise(resolve => { releaseIssue = resolve; });
  let gateFirstIssue = true;
  svc.requestControl = async (method, pathname, body) => {
    if (gateFirstIssue && method === 'POST' && pathname === '/auth/tokens') {
      gateFirstIssue = false;
      markStarted();
      await gate;
    }
    return originalRequest(method, pathname, body);
  };

  const exec = {
    agent: { id: 'dsh-l3-race', session: { header: { cwd: '/tmp/l3-race' } } },
    signal: new AbortController().signal,
  };
  const execution = { jobId: 'job-l3-race', attemptId: 'attempt-race', traceId: 'trace-race', sandboxMode: 'read-only' };
  const pending = svc.resolveTokenForDshTool(exec, execution);
  await started;

  // 签发请求尚未返回时任务进入终态
  await svc.revokeJob('job-l3-race', 'canceled');
  releaseIssue();
  await assert.rejects(pending, error => error instanceof DreammateAuthError && error.code === 'TOKEN_REVOKED');
  assert.equal(svc.isJobRevoked('job-l3-race'), true);
  assert.equal(svc.taskTokenCache.size, 0, '在途签发完成时已被吊销，绝不能写入 dmt_ 缓存');
  assert.equal(svc.taskTokenFlights.size, 0);

  const records = h.store.listTokens({ tokenType: 'task', jobId: 'job-l3-race', includeRevoked: true });
  assert.equal(records.length, 1);
  assert.ok(records[0].revoked_at, '竞态中签出的 dmt_ 必须被立即作废');
  await assert.rejects(svc.resolveTokenForDshTool(exec, execution),
    error => error instanceof DreammateAuthError && error.code === 'TOKEN_REVOKED');
  assert.equal(h.store.listTokens({ tokenType: 'task', jobId: 'job-l3-race', includeRevoked: true }).length, 1);
});

test('无 jobId 的 execution 仍经 resolveForAcpContext 走 readOnly 硬锁（dms_ 可用 grant）', async t => {
  const h = await startAuthHarness(t);
  const svc = new DreammateSessionAuthService({
    accessUrl: h.controlUrl, issuerToken: h.issuerToken, sessionTokenCachePath: h.tokenCachePath,
  });
  const exec = {
    agent: { id: 'dsh-exec-readonly', session: { header: { cwd: '/tmp/exec-ro' } } },
    signal: new AbortController().signal,
  };
  const attackerScope = {
    profile: 'trusted-full', allowedServices: ['*'], allowedMethods: ['*'], readOnly: false,
  };
  const execution = { sandboxMode: 'read-only', scope: attackerScope };
  const grant = await svc.resolveTokenForDshTool(exec, execution);
  assert.match(grant.token, /^dms_/, '无 jobId 时仍返回可用的 dms_');
  assert.equal(grant.tokenType, 'session');
  assert.equal(grant.sessionId, 'dsh-exec-readonly');
  const rec = h.store.getToken(grant.jti);
  assert.equal(rec.scope.readOnly, true, 'sandboxMode read-only 必须硬锁');
  assert.equal(rec.scope.profile, 'restricted');
  assert.equal(Object.hasOwn(rec.scope, 'allowedMethods'), false);
  assert.equal(attackerScope.readOnly, false, '不得修改调用方传入的 execution.scope');

  const again = await svc.resolveTokenForDshTool(exec, execution);
  assert.equal(again.token, grant.token);
  assert.equal(h.store.listTokens({ tokenType: 'session', sessionId: 'dsh-exec-readonly' }).length, 1);

  // 未传 execution.scope：默认 lazy scope 也要硬锁并剥离 allowedMethods 通配
  const defaulted = await svc.resolveTokenForDshTool(
    { agent: { id: 'dsh-exec-readonly-default', session: { header: { cwd: '/tmp/exec-ro-default' } } } },
    { sandboxMode: 'read-only' },
  );
  const rec2 = h.store.getToken(defaulted.jti);
  assert.equal(rec2.scope.readOnly, true);
  assert.equal(rec2.scope.profile, 'restricted');
  assert.equal(Object.hasOwn(rec2.scope, 'allowedMethods'), false);
});
