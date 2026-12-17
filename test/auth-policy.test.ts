import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  applySkillHints,
  evaluateMcpTool,
  evaluateMethodInvoke,
  evaluateServiceAccess,
  evaluateSkillAccess,
  isPathWithinRoot,
  resolveTraceId,
} from '../src/auth-policy.js';
import type { TokenRecord, TokenScope } from '../src/auth-types.js';

const FULL: TokenScope = { profile: 'trusted-full' };

test('入口硬红线：HTTP / DSH 入口永远禁用 dreammate_access（即使 trusted-full）', () => {
  for (const transport of ['http', 'mcp-http', 'dsh', undefined]) {
    const decision = evaluateMcpTool({ scope: FULL, tool: 'dreammate_access', transport });
    assert.equal(decision.allow, false);
    assert.equal(decision.errorCode, 'SCOPE_DENIED');
  }
  assert.equal(evaluateMcpTool({ scope: FULL, tool: 'dreammate_access', transport: 'stdio' }).allow, true);
  assert.equal(evaluateMcpTool({ scope: FULL, tool: 'dreammate_search_tools', transport: 'http' }).allow, true);
  // 显式 denied 优先于 trusted-full
  assert.equal(evaluateMcpTool({
    scope: { profile: 'trusted-full', deniedMcpTools: ['dreammate_search_tools'] },
    tool: 'dreammate_search_tools', transport: 'http',
  }).allow, false);
});

test('restricted 白名单 + fail-closed：未配置 allowedMcpTools 时全拒，配置后按通配放行', () => {
  const noWhitelist: TokenScope = { profile: 'restricted' };
  assert.equal(evaluateMcpTool({ scope: noWhitelist, tool: 'dreammate_search_tools', transport: 'stdio' }).allow, false);
  const scoped: TokenScope = { profile: 'restricted', allowedMcpTools: ['dreammate_search_*'] };
  assert.equal(evaluateMcpTool({ scope: scoped, tool: 'dreammate_search_tools', transport: 'stdio' }).allow, true);
  assert.equal(evaluateMcpTool({ scope: scoped, tool: 'dreammate_invoke', transport: 'stdio' }).allow, false);
});

test('readOnly: true fail-closed —— 拒管理工具、拒写管理动作，invoke 仅在 readOnly 声明或 allowedMethods 时放行', () => {
  const scope: TokenScope = {
    profile: 'restricted',
    readOnly: true,
    allowedMcpTools: ['dreammate_invoke', 'dreammate_search_tools', 'dreammate_manage_service', 'dreammate_download_skill'],
    allowedServices: ['svc'],
    allowedNodes: ['localhost'],
    allowedMethods: ['svc:read_method'],
  };
  assert.equal(evaluateMcpTool({ scope, tool: 'dreammate_manage_service', transport: 'stdio' }).allow, false);
  assert.equal(evaluateMcpTool({ scope, tool: 'dreammate_download_skill', transport: 'stdio' }).allow, false);
  assert.equal(evaluateMcpTool({ scope, tool: 'dreammate_invoke', transport: 'stdio' }).allow, true);

  // 精确命中 allowedMethods → 放行
  assert.equal(evaluateMethodInvoke({ scope, serviceId: 'svc', method: 'read_method' }).allow, true);
  // 服务契约显式声明 readOnly: true → 放行
  assert.equal(evaluateMethodInvoke({ scope, serviceId: 'svc', method: 'any_read', methodReadOnly: true }).allow, true);
  // 未声明又不在 allowedMethods → 默认 SCOPE_DENIED（fail-closed）
  const denied = evaluateMethodInvoke({ scope, serviceId: 'svc', method: 'mutate' });
  assert.equal(denied.allow, false);
  assert.equal(denied.errorCode, 'SCOPE_DENIED');
  // deniedMethods 优先级高于 methodReadOnly
  assert.equal(evaluateMethodInvoke({
    scope: { ...scope, deniedMethods: ['svc:any_read'] }, serviceId: 'svc', method: 'any_read', methodReadOnly: true,
  }).allow, false);
  // readOnly 下写管理动作被拒
  assert.equal(evaluateServiceAccess({ scope, serviceId: 'svc', action: 'start', node: 'localhost' }).allow, false);
  assert.equal(evaluateServiceAccess({ scope, serviceId: 'svc', action: 'list', node: 'localhost' }).allow, true);
});

test('restricted 非 readOnly：allowedMethods 白名单生效；allowedNodes 默认仅 localhost；denied 优先', () => {
  const scope: TokenScope = { profile: 'restricted', allowedServices: ['svc'], allowedMethods: ['svc:get'] };
  assert.equal(evaluateMethodInvoke({ scope, serviceId: 'svc', method: 'get' }).allow, true);
  assert.equal(evaluateMethodInvoke({ scope, serviceId: 'svc', method: 'set' }).allow, false);
  assert.equal(evaluateServiceAccess({ scope, serviceId: 'svc', node: 'localhost' }).allow, true);
  assert.equal(evaluateServiceAccess({ scope, serviceId: 'svc', node: 'remote' }).allow, false);
  assert.equal(evaluateServiceAccess({ scope: { profile: 'trusted-full', deniedServices: ['svc'] }, serviceId: 'svc' }).allow, false);
  assert.equal(evaluateServiceAccess({ scope: { profile: 'restricted' }, serviceId: 'svc' }).allow, false);
});

test('Skill 判定：allowedProjectRoots 热变更、路径逃逸（.. / 前缀 / symlink）防护', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-policy-skill-'));
  const rootA = path.join(base, 'proj-a');
  const rootB = path.join(base, 'proj-b');
  fs.mkdirSync(rootA);
  fs.mkdirSync(rootB);
  fs.symlinkSync(rootB, path.join(rootA, 'link'));
  try {
    const scope = (roots: string[]): TokenScope => ({
      profile: 'restricted',
      skillScope: { allowedScopes: ['project'], allowedProjectRoots: roots },
    });
    const skillA = { skillId: 'skill-a', visibilityScope: 'project' as const, projectRoot: rootA };
    const skillB = { skillId: 'skill-b', visibilityScope: 'project' as const, projectRoot: rootB };

    assert.equal(evaluateSkillAccess({ scope: scope([rootA]), skill: skillA }).allow, true);
    assert.equal(evaluateSkillAccess({ scope: scope([rootA]), skill: skillB }).allow, false);
    // 热变更：同一 Scope 变量结构换成 rootB 后立即生效（判定始终以可变字段为权威）
    assert.equal(evaluateSkillAccess({ scope: scope([rootB]), skill: skillA }).allow, false);
    assert.equal(evaluateSkillAccess({ scope: scope([rootB]), skill: skillB }).allow, true);

    // 路径逃逸
    const escape = { ...skillA, projectRoot: path.join(rootA, '..', 'proj-b') };
    assert.equal(evaluateSkillAccess({ scope: scope([rootA]), skill: escape }).allow, false);
    assert.equal(evaluateSkillAccess({
      scope: scope([rootA]), skill: { ...skillA, projectRoot: `${rootA}-evil` },
    }).allow, false);
    assert.equal(evaluateSkillAccess({
      scope: scope([rootA]), skill: { ...skillA, projectRoot: path.join(rootA, 'link') },
    }).allow, false, 'symlink 指向 rootB 必须被 realpath 拦住');
    assert.equal(evaluateSkillAccess({
      scope: scope([rootA]), skill: { ...skillA, projectRoot: 'relative/path' },
    }).allow, false);
    assert.equal(isPathWithinRoot(rootA, path.join(rootA, 'nested', 'deep')), true);
    assert.equal(isPathWithinRoot(rootA, rootB), false);
    assert.equal(isPathWithinRoot(rootA, `${rootA}-evil`), false);

    // restricted 省略 allowedScopes 时默认仅 global/shared，project 被拒
    assert.equal(evaluateSkillAccess({
      scope: { profile: 'restricted', skillScope: { allowedProjectRoots: [rootA] } }, skill: skillA,
    }).allow, false);
    // 无 allowedProjectRoots 时 project 级 fail-closed
    assert.equal(evaluateSkillAccess({
      scope: { profile: 'restricted', skillScope: { allowedScopes: ['project'], allowedProjectRoots: [] } }, skill: skillA,
    }).allow, false);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('Skill allowedSkillIds 通配 / deniedSkillIds / tags / sources，以及 hintSkillIds 绝不越界', () => {
  const scope: TokenScope = {
    profile: 'restricted',
    skillScope: {
      allowedScopes: ['global'],
      allowedSkillIds: ['skills-*'],
      allowedSkillTags: ['backend'],
      allowedSkillSources: ['skills-src'],
      hintSkillIds: ['secret-project-skill'],
    },
  };
  const ok = { skillId: 'skills-a', visibilityScope: 'global' as const, tags: ['backend'], sourceId: 'skills-src' };
  assert.equal(evaluateSkillAccess({ scope, skill: ok }).allow, true);
  assert.equal(evaluateSkillAccess({ scope, skill: { ...ok, skillId: 'other' } }).allow, false);
  assert.equal(evaluateSkillAccess({ scope, skill: { ...ok, tags: ['none'] } }).allow, false);
  assert.equal(evaluateSkillAccess({ scope, skill: { ...ok, sourceId: 'other' } }).allow, false);
  assert.equal(evaluateSkillAccess({ scope, skill: { ...ok, skillId: 'secret-project-skill', visibilityScope: 'project', projectRoot: '/tmp/x' } }).allow, false);
  assert.equal(evaluateSkillAccess({
    scope: { ...scope, skillScope: { ...scope.skillScope, deniedSkillIds: ['skills-a'] } }, skill: ok,
  }).allow, false);

  // hint 只做排序：不增加集合，不改变边界
  const allowed = ['a', 'b', 'c'];
  const ordered = applySkillHints(allowed, ['c', 'not-in-set'], value => value);
  assert.deepEqual(ordered, ['c', 'a', 'b']);
  assert.equal(ordered.length, allowed.length);
  // readOnly 下 download 被拒
  assert.equal(evaluateSkillAccess({
    scope: { profile: 'restricted', readOnly: true, skillScope: { allowedScopes: ['global'] } },
    skill: { skillId: 'g', visibilityScope: 'global' }, action: 'download',
  }).allow, false);
});

test('resolveTraceId：dmt_ 强锁 lockedTraceId 并标 traceOverrideIgnored；dms_/dmc_ 请求头优先再回退再生成', () => {
  const task: Pick<TokenRecord, 'tokenType' | 'claims'> = {
    tokenType: 'task',
    claims: { jti: 'j', tokenType: 'task', lockedTraceId: 'locked-trace', issuer: 'x' },
  };
  assert.deepEqual(resolveTraceId(task, 'attacker-trace'), { traceId: 'locked-trace', traceOverrideIgnored: true });
  assert.deepEqual(resolveTraceId(task, 'locked-trace'), { traceId: 'locked-trace', traceOverrideIgnored: false });
  assert.deepEqual(resolveTraceId(task, undefined), { traceId: 'locked-trace', traceOverrideIgnored: false });

  const session = { tokenType: 'session' as const, claims: { lockedTraceId: 'fallback-trace' } };
  assert.equal(resolveTraceId(session, 'header-trace').traceId, 'header-trace');
  assert.equal(resolveTraceId(session, undefined).traceId, 'fallback-trace');
  assert.equal(resolveTraceId({ tokenType: 'session' as const, claims: {} }, undefined).traceId.startsWith('dmtr_'), true);
  const client = { tokenType: 'client' as const, claims: {} };
  assert.equal(resolveTraceId(client, 'h').traceId, 'h');
  assert.equal(resolveTraceId(client, undefined).traceOverrideIgnored, false);
  // 非法请求头（过长）等同未传 → 回退 lockedTraceId
  assert.equal(resolveTraceId(session, 'x'.repeat(200)).traceId, 'fallback-trace');
});
