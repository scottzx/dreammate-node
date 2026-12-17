import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AUTH_ERROR_HTTP_STATUS,
  TASK_TOKEN_DEFAULT_TTL_SEC,
  TASK_TOKEN_MAX_TTL_SEC,
  authErrorStatus,
  isDataToken,
  isIssuerToken,
  isTokenType,
  isValidTokenFormat,
  isValidTraceId,
  matchesScopePattern,
  normalizeTokenScope,
  resolveTokenTtlSec,
  scopeNarrowingViolations,
  sha256Hex,
  tokenHint,
  tokenKindOf,
  tokenPrefixForType,
  validateTokenClaims,
  validateTokenScope,
  validateTtlSec,
  type TokenScope,
} from '../src/auth-types.js';

test('Token 前缀、类型与错误码映射', () => {
  assert.equal(tokenPrefixForType('client'), 'dmc_');
  assert.equal(tokenPrefixForType('session'), 'dms_');
  assert.equal(tokenPrefixForType('task'), 'dmt_');
  assert.equal(tokenKindOf('dmi_abcdefghijklmnopqrstuvwxyz'), 'issuer');
  assert.equal(tokenKindOf('dmc_abcdefghijklmnopqrstuvwxyz'), 'client');
  assert.equal(tokenKindOf('dms_abcdefghijklmnopqrstuvwxyz'), 'session');
  assert.equal(tokenKindOf('dmt_abcdefghijklmnopqrstuvwxyz'), 'task');
  assert.equal(tokenKindOf('dmk_abcdefghijklmnopqrstuvwxyz'), undefined);
  assert.equal(isIssuerToken('dmi_abcdefghijklmnopqrstuvwxyz'), true);
  assert.equal(isIssuerToken('dmc_abcdefghijklmnopqrstuvwxyz'), false);
  assert.equal(isDataToken('dmi_abcdefghijklmnopqrstuvwxyz'), false);
  assert.equal(isDataToken('dmt_abcdefghijklmnopqrstuvwxyz'), true);
  assert.equal(isTokenType('client'), true);
  assert.equal(isTokenType('issuer'), false);
  assert.equal(isValidTokenFormat('dmc_' + 'a'.repeat(43)), true);
  assert.equal(isValidTokenFormat('dmc_short'), false);
  assert.equal(isValidTokenFormat('nope_aaaaaaaaaaaaaaaaaaaaaaaaaaaa'), false);
  assert.equal(authErrorStatus('TOKEN_MISSING'), 401);
  assert.equal(authErrorStatus('SCOPE_DENIED'), 403);
  assert.equal(AUTH_ERROR_HTTP_STATUS.TOKEN_REVOKED, 401);
});

test('tokenHint 只漏前缀与尾 4 位，不包含完整明文', () => {
  const token = 'dmc_' + 'x'.repeat(40) + 'abcd';
  const hint = tokenHint(token);
  assert.equal(hint.includes(token), false);
  assert.equal(hint.startsWith('dmc_'), true);
  assert.equal(hint.endsWith('abcd'), true);
  assert.equal(sha256Hex('x').length, 64);
});

test('validateTokenScope 拒绝非法 profile / 非字符串数组 / 非法 allowedScopes', () => {
  assert.deepEqual(validateTokenScope({ profile: 'trusted-full' }), []);
  assert.deepEqual(validateTokenScope({ profile: 'restricted', readOnly: true }), []);
  assert.match(validateTokenScope({ profile: 'god' })[0] ?? '', /profile/);
  assert.match(validateTokenScope({ profile: 'restricted', allowedServices: [1] })[0] ?? '', /allowedServices/);
  assert.match(validateTokenScope({ profile: 'restricted', readOnly: 'yes' })[0] ?? '', /readOnly/);
  assert.match(validateTokenScope({ profile: 'restricted', skillScope: { allowedScopes: ['nope'] } })[0] ?? '', /allowedScopes/);
  assert.equal(validateTokenScope(null).length > 0, true);
});

test('validateTokenClaims 按类型检查必填身份字段', () => {
  assert.deepEqual(validateTokenClaims({ clientId: 'codex-cli' }, 'client'), []);
  assert.match(validateTokenClaims({}, 'client').join(), /clientId/);
  assert.match(validateTokenClaims({}, 'session').join(), /sessionId/);
  assert.deepEqual(validateTokenClaims({ sessionId: 's', jobId: 'j', lockedTraceId: 't' }, 'task'), []);
  assert.match(validateTokenClaims({ sessionId: 's' }, 'task').join(), /jobId/);
  assert.match(validateTokenClaims({ sessionId: 's', jobId: 'j' }, 'task').join(), /lockedTraceId/);
  assert.match(validateTokenClaims({ clientId: 'c', roleLayer: 'L9' }, 'client').join(), /roleLayer/);
  assert.match(validateTokenClaims({ clientId: 'c', tokenType: 'task' }, 'client').join(), /tokenType/);
  assert.equal(validateTokenClaims({ clientId: 'c', lockedTraceId: '' }, 'client').length > 0, true);
});

test('TTL 校验：dmt_ 默认 7200s、上限 86400s', () => {
  assert.equal(resolveTokenTtlSec('task', undefined), TASK_TOKEN_DEFAULT_TTL_SEC);
  assert.equal(resolveTokenTtlSec('client', undefined), null);
  assert.equal(resolveTokenTtlSec('session', undefined), null);
  assert.deepEqual(validateTtlSec('task', undefined), []);
  assert.deepEqual(validateTtlSec('task', TASK_TOKEN_MAX_TTL_SEC), []);
  assert.match(validateTtlSec('task', TASK_TOKEN_MAX_TTL_SEC + 1).join(), /86400/);
  assert.match(validateTtlSec('client', 0).join(), /正整数/);
  assert.match(validateTtlSec('client', 1.5).join(), /正整数/);
});

test('normalizeTokenScope 去重去空白，不改变授权语义', () => {
  const scope: TokenScope = {
    profile: 'restricted',
    allowedServices: [' a ', 'a', 'b', ''],
    skillScope: { allowedScopes: ['global', 'global', 'shared'] },
  };
  assert.deepEqual(normalizeTokenScope(scope), {
    profile: 'restricted',
    allowedServices: ['a', 'b'],
    skillScope: { allowedScopes: ['global', 'shared'] },
  });
});

test('matchesScopePattern / isValidTraceId 基础行为', () => {
  assert.equal(matchesScopePattern('dreammate_*', 'dreammate_invoke'), true);
  assert.equal(matchesScopePattern('a2a-gateway:execution_*', 'a2a-gateway:execution_get'), true);
  assert.equal(matchesScopePattern('a2a-gateway:execution_get', 'a2a-gateway:execution_list'), false);
  assert.equal(isValidTraceId('trace-abc_123'), true);
  assert.equal(isValidTraceId(''), false);
  assert.equal(isValidTraceId('a'.repeat(129)), false);
  assert.equal(isValidTraceId('含中文'), false);
  assert.equal(isValidTraceId('\n'), false);
});

test('scopeNarrowingViolations：dmt_ 禁止 readOnly 放宽与任一 allowed 扩容', () => {
  const previous: TokenScope = {
    profile: 'restricted',
    readOnly: true,
    allowedNodes: ['localhost'],
    allowedServices: ['svc-a'],
    allowedMethods: ['svc-a:get'],
    allowedMcpTools: ['dreammate_invoke'],
    skillScope: { allowedScopes: ['global'], allowedProjectRoots: ['/tmp/proj-a'], allowedSkillIds: ['skill-1'] },
  };
  // 完全相等 → 合法
  assert.deepEqual(scopeNarrowingViolations(previous, previous), []);
  // readOnly true → false
  assert.match(scopeNarrowingViolations(previous, { ...previous, readOnly: false }).join(), /readOnly/);
  // allowedServices 扩容
  assert.match(scopeNarrowingViolations(previous, { ...previous, allowedServices: ['svc-a', 'svc-b'] }).join(), /allowedServices/);
  // allowedNodes 扩容（restricted 默认 localhost）
  assert.match(scopeNarrowingViolations(previous, { ...previous, allowedNodes: ['localhost', 'remote'] }).join(), /allowedNodes/);
  // allowedMethods 扩容
  assert.match(scopeNarrowingViolations(previous, { ...previous, allowedMethods: ['svc-a:get', 'svc-a:set'] }).join(), /allowedMethods/);
  // allowedMcpTools 扩容
  assert.match(scopeNarrowingViolations(previous, { ...previous, allowedMcpTools: ['dreammate_invoke', 'dreammate_inspect'] }).join(), /allowedMcpTools/);
  // restricted → trusted-full
  assert.match(scopeNarrowingViolations(previous, { profile: 'trusted-full' }).join(), /profile/);
  // 收窄：删掉白名单项 → 合法
  assert.deepEqual(scopeNarrowingViolations(previous, {
    ...previous,
    allowedServices: [],
    allowedMethods: ['svc-a:get'],
    allowedMcpTools: [],
  }), []);
  // 缩减 denied* 黑名单 → 等同提权
  assert.match(scopeNarrowingViolations(
    { ...previous, deniedServices: ['secret'] },
    { ...previous, deniedServices: [] },
  ).join(), /deniedServices/);
  // 扩大 allowedProjectRoots → 违规
  assert.match(scopeNarrowingViolations(previous, {
    ...previous, skillScope: { allowedScopes: ['global'], allowedProjectRoots: ['/tmp/proj-a', '/tmp/proj-b'], allowedSkillIds: ['skill-1'] },
  }).join(), /allowedProjectRoots/);
});
