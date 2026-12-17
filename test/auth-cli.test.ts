/**
 * Phase B-1 WP-5：`dreammate-node auth` CLI、access CLI dmi_ 适配、daemon 共享 AuthStore、
 * stdio/CLI 自动取证（DREAMMATE_MCP_TOKEN）与 sync-clients 四客户端自动同步的完整单测。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { getAccessControlAuthStore, startAccessControl } from '../src/access-server.js';
import { runAccessCli } from '../src/access-cli.js';
import { resolveAutoAuthToken, runAuthCli, upsertCodexDreammateConfig, upsertJsonDreammateNode } from '../src/auth-cli.js';
import { AuthStore } from '../src/auth-store.js';
import { ServiceRegistry } from '../src/registry.js';
import { createAgent, getAgentAuthStore } from '../src/server.js';
import { callDreammateTool, createMcpServer } from '../src/mcp.js';
import type { NodeDirectory } from '../src/node-directory.js';
import { startDreammateNodeDaemon } from '../src/cli.js';

// 这些测试全部用显式 --auth-dir / 临时 HOME 隔离，不能受宿主环境变量干扰。
delete process.env.DREAMMATE_ISSUER_TOKEN;
delete process.env.DREAMMATE_MCP_TOKEN;
delete process.env.DREAMMATE_AUTH_DIR;

const ENTRY = fileURLToPath(new URL('../bin/dreammate-node.ts', import.meta.url));

interface CapturedAuth {
  code: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown>;
}

function parseJson(text: string): Record<string, unknown> {
  try { return JSON.parse(text) as Record<string, unknown>; } catch { return {}; }
}

/** 截获 console 输出，直接调用 runAuthCli（同一进程）。 */
async function runAuth(argv: string[]): Promise<CapturedAuth> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => { stdout.push(parts.map(String).join(' ')); };
  console.error = (...parts: unknown[]) => { stderr.push(parts.map(String).join(' ')); };
  try {
    const code = await runAuthCli(argv);
    const out = stdout.join('\n');
    return { code, stdout: out, stderr: stderr.join('\n'), json: parseJson(out) };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

async function runAccess(argv: string[]): Promise<CapturedAuth> {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  console.log = (...parts: unknown[]) => { stdout.push(parts.map(String).join(' ')); };
  console.error = (...parts: unknown[]) => { stderr.push(parts.map(String).join(' ')); };
  try {
    const code = await runAccessCli(argv);
    const out = stdout.join('\n');
    return { code, stdout: out, stderr: stderr.join('\n'), json: parseJson(out) };
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
}

interface ControlEnv {
  dir: string;
  authDir: string;
  base: string;
  dmi: string;
  store: AuthStore;
  close: () => Promise<void>;
}

/** 临时 :36910 控制面（随机端口）+ 临时 authDir（自举 dmi_）。 */
async function startControl(): Promise<ControlEnv> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-'));
  const authDir = path.join(dir, 'auth');
  const control = await startAccessControl({
    port: 0,
    statePath: path.join(dir, 'access.json'),
    tokenPath: path.join(dir, 'public-access.token'),
    authDir,
  });
  const dmi = fs.readFileSync(path.join(authDir, 'issuer.token'), 'utf8').trim();
  return {
    dir, authDir, dmi, store: control.authStore,
    base: `http://127.0.0.1:${control.port}`,
    close: async () => { await control.close(); fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

function withCommon(env: ControlEnv, args: string[]): string[] {
  return [...args, '--agent', env.base, '--auth-dir', env.authDir];
}

test('auth status / auth mode strict / auth mode audit：模式切换与秒级回滚', async () => {
  const env = await startControl();
  try {
    const zero = await runAuth(withCommon(env, ['status']));
    assert.equal(zero.code, 0, zero.stderr);
    assert.equal(zero.json.mode, 'audit');
    assert.deepEqual(zero.json.legacyUnauthSummary, []);
    assert.deepEqual(zero.json.counts, { client: 0, session: 0, task: 0, total: 0 });

    // 未持证旧请求（audit 混合模式）按 UA/路径汇总进 legacyUnauthSummary。
    env.store.recordLegacyUnauth('curl/8.0 GET /services');
    const withLegacy = await runAuth(withCommon(env, ['status']));
    const legacy = withLegacy.json.legacyUnauthSummary as { sourceKey: string; count: number }[];
    assert.equal(legacy.length, 1);
    assert.equal(legacy[0]!.count, 1);

    const strict = await runAuth(withCommon(env, ['mode', 'strict']));
    assert.equal(strict.code, 0);
    assert.equal(strict.json.mode, 'strict');
    assert.equal(env.store.getMode(), 'strict');
    assert.equal((await runAuth(withCommon(env, ['status']))).json.mode, 'strict');

    // 秒级回滚：不重启客户端，只切回 audit。
    const audit = await runAuth(withCommon(env, ['mode', 'audit']));
    assert.equal(audit.code, 0);
    assert.equal(audit.json.mode, 'audit');
    assert.equal(env.store.getMode(), 'audit');
    assert.equal((await runAuth(withCommon(env, ['status']))).json.mode, 'audit');

    const bad = await runAuth(withCommon(env, ['mode', 'bogus']));
    assert.equal(bad.code, 2);
    assert.equal(env.store.getMode(), 'audit');
  } finally { await env.close(); }
});

test('auth create-client --external → scope 热收紧 → revoke 秒级吊销（dmc_ / trusted-full）', async () => {
  const env = await startControl();
  try {
    const created = await runAuth(withCommon(env, [
      'create-client', 'partner-a', '--external', '--label', 'Partner A',
    ]));
    assert.equal(created.code, 0, created.stderr);
    const token = created.json.token as string;
    const jti = created.json.jti as string;
    assert.match(token, /^dmc_/);
    assert.equal(created.json.tokenType, 'client');
    assert.equal((created.json.claims as Record<string, unknown>).clientId, 'partner-a');
    assert.equal((created.json.claims as Record<string, unknown>).clientKind, 'external');
    assert.equal((created.json.scope as Record<string, unknown>).profile, 'trusted-full');
    assert.equal(created.json.label, 'Partner A');
    assert.equal(env.store.verifyDataToken(token).ok, true);

    // auth list 只返回记录、不泄露明文。
    const listed = await runAuth(withCommon(env, ['list', '--type', 'client', '--client', 'partner-a']));
    assert.equal(listed.code, 0);
    assert.equal((listed.json.items as { jti: string }[]).length, 1);
    assert.equal((listed.json.items as { jti: string }[])[0]!.jti, jti);
    assert.equal(listed.stdout.includes(token), false, 'auth list 绝不输出明文');

    // 原地热收紧：只改 Scope，不改 jti / 明文 / profile。
    const scoped = await runAuth(withCommon(env, [
      'scope', jti, '--denied-services', 'secret-svc', '--denied-methods', 'secret-svc:write', '--read-only', 'true',
    ]));
    assert.equal(scoped.code, 0, scoped.stderr);
    const scope = scoped.json.scope as Record<string, unknown>;
    assert.deepEqual(scope.deniedServices, ['secret-svc']);
    assert.deepEqual(scope.deniedMethods, ['secret-svc:write']);
    assert.equal(scope.readOnly, true);
    assert.equal(scope.profile, 'trusted-full');
    assert.equal(scoped.json.jti, jti);
    assert.deepEqual(env.store.getToken(jti)!.scope.deniedServices, ['secret-svc']);

    // 无 Scope 参数是参数错误（退出码 2）。
    assert.equal((await runAuth(withCommon(env, ['scope', jti]))).code, 2);

    const revoked = await runAuth(withCommon(env, ['revoke', jti, '--reason', 'test revoke']));
    assert.equal(revoked.code, 0);
    assert.equal(revoked.json.revoked, true);
    assert.ok(typeof revoked.json.revoked_at === 'string');
    const verify = env.store.verifyDataToken(token);
    assert.equal(verify.ok, false);
    if (!verify.ok) assert.equal(verify.errorCode, 'TOKEN_REVOKED');

    const activeList = await runAuth(withCommon(env, ['list', '--type', 'client', '--client', 'partner-a']));
    assert.equal((activeList.json.items as unknown[]).length, 0);
    const allList = await runAuth(withCommon(env, ['list', '--type', 'client', '--client', 'partner-a', '--all']));
    assert.equal((allList.json.items as { revoked_at: string | null }[]).length, 1);
    assert.ok((allList.json.items as { revoked_at: string | null }[])[0]!.revoked_at);

    // 未带 --external 默认 local-cli；--profile restricted 生效。
    const local = await runAuth(withCommon(env, ['create-client', 'local-x', '--profile', 'restricted']));
    assert.equal(local.code, 0);
    assert.equal((local.json.claims as Record<string, unknown>).clientKind, 'local-cli');
    assert.equal((local.json.scope as Record<string, unknown>).profile, 'restricted');
  } finally { await env.close(); }
});

test('auth rotate 换新明文（旧明文立即失效）；auth audit 按 trace/session/job 只读查询', async () => {
  const env = await startControl();
  try {
    const created = await runAuth(withCommon(env, ['create-client', 'rotate-me']));
    const jti = created.json.jti as string;
    const oldToken = created.json.token as string;

    const rotated = await runAuth(withCommon(env, ['rotate', jti]));
    assert.equal(rotated.code, 0, rotated.stderr);
    const newToken = rotated.json.token as string;
    assert.notEqual(newToken, oldToken);
    assert.match(newToken, /^dmc_/);
    assert.equal(rotated.json.jti, jti);
    assert.equal(env.store.verifyDataToken(oldToken).ok, false);
    assert.equal(env.store.verifyDataToken(newToken).ok, true);

    env.store.appendAuditEvent({ event: 'mcp_tool_call', traceId: 'trace-wp5', sessionId: 'sess-wp5', jobId: 'job-wp5', decision: 'allow' });
    env.store.appendAuditEvent({ event: 'mcp_tool_call', traceId: 'trace-other', sessionId: 'sess-other', decision: 'deny' });

    const byTrace = await runAuth(withCommon(env, ['audit', '--trace', 'trace-wp5', '--limit', '5']));
    assert.equal(byTrace.code, 0);
    const items = byTrace.json.items as { traceId: string }[];
    assert.equal(items.length, 1);
    assert.equal(items[0]!.traceId, 'trace-wp5');
    const bySession = await runAuth(withCommon(env, ['audit', '--session', 'sess-wp5']));
    assert.equal((bySession.json.items as unknown[]).length, 1);
    const byJob = await runAuth(withCommon(env, ['audit', '--job', 'job-wp5']));
    assert.equal((byJob.json.items as unknown[]).length, 1);
  } finally { await env.close(); }
});

test('auth 参数校验：未知子命令/未知参数/非 loopback agent 都是退出码 2', async () => {
  const env = await startControl();
  try {
    assert.equal((await runAuth(['nope'])).code, 2);
    assert.equal((await runAuth(withCommon(env, ['status', '--bogus', 'x']))).code, 2);
    assert.equal((await runAuth(['status', '--agent', 'http://example.com:36910', '--auth-dir', env.authDir])).code, 2);
  } finally { await env.close(); }
});

// ---------------------------------------------------------------------------
// sync-clients
// ---------------------------------------------------------------------------

interface SyncHome {
  home: string;
  codexPath: string;
  claudePath: string;
  antigravityPath: string;
  piPath: string;
}

function writeFile(file: string, content: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf8');
}

function makeSyncHome(): SyncHome {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-home-'));
  const codexPath = path.join(home, '.codex', 'config.toml');
  const claudePath = path.join(home, '.claude.json');
  const antigravityPath = path.join(home, '.gemini', 'config', 'mcp_config.json');
  const piPath = path.join(home, '.pi', 'agent', 'mcp.json');
  writeFile(codexPath, [
    '# Codex config — must survive',
    'model = "gpt-5-codex"',
    '',
    '[mcp_servers.other]',
    'command = "npx"',
    'args = ["-y", "other-mcp"]',
    'http_headers = { Authorization = "Bearer other-secret" }',
    '',
    '[mcp_servers.dreammate-node]',
    'url = "http://127.0.0.1:36908/mcp"',
    'enabled = true',
    '',
    '[profiles.default]',
    'model = "gpt-5"',
    '',
  ].join('\n'));
  writeFile(claudePath, JSON.stringify({
    theme: 'dark',
    mcpServers: {
      other: { command: 'x', args: ['y'] },
      'dreammate-node': { type: 'http', url: 'http://127.0.0.1:36908/mcp' },
    },
    extraTop: [1, 2, 3],
  }, null, 2) + '\n');
  writeFile(antigravityPath, JSON.stringify({
    mcpServers: {
      'dreammate-node': { url: 'http://127.0.0.1:36908/mcp', timeout: 5000 },
      'keep-me': { url: 'http://example.invalid' },
    },
    otherTop: true,
  }, null, 2) + '\n');
  writeFile(piPath, JSON.stringify({
    mcpServers: {
      'dreammate-node': { url: 'http://127.0.0.1:36908/mcp', headers: { 'X-Keep': '1' } },
    },
  }, null, 2) + '\n');
  return { home, codexPath, claudePath, antigravityPath, piPath };
}

function readToken(authDir: string, clientId: string): string {
  return fs.readFileSync(path.join(authDir, 'clients', `${clientId}.token`), 'utf8').trim();
}

test('auth sync-clients --dry-run 只出计划不落盘不签发；真实同步四端幂等；--rotate 刷新', async () => {
  const env = await startControl();
  const syncHome = makeSyncHome();
  try {
    const snapshot = new Map<string, string>();
    for (const file of [syncHome.codexPath, syncHome.claudePath, syncHome.antigravityPath, syncHome.piPath]) {
      snapshot.set(file, fs.readFileSync(file, 'utf8'));
    }

    const dry = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home, '--dry-run']));
    assert.equal(dry.code, 0, dry.stderr);
    assert.equal(dry.json.dryRun, true);
    const dryClients = dry.json.clients as Record<string, unknown>[];
    assert.equal(dryClients.length, 4);
    for (const item of dryClients) assert.equal(item.tokenAction, 'would-issue');
    for (const [file, before] of snapshot) assert.equal(fs.readFileSync(file, 'utf8'), before);
    assert.equal(fs.existsSync(path.join(env.authDir, 'clients')), false, '--dry-run 不落盘');
    assert.equal(env.store.listTokens().length, 0, '--dry-run 不签发');

    const dryJson = JSON.parse(JSON.stringify(dry.json));
    assert.equal(JSON.stringify(dryJson).includes('dmc_'), false, '--dry-run 不应出现明文 Token');

    const real = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home]));
    assert.equal(real.code, 0, real.stderr);
    assert.equal(real.json.ok, true);
    assert.equal(real.json.changed, 4);
    const clients = real.json.clients as { client: string; clientId: string; action: string; tokenAction: string; jti: string }[];
    assert.deepEqual(clients.map(item => item.client), ['codex', 'claude', 'antigravity', 'pi']);
    assert.deepEqual(clients.map(item => item.clientId), ['codex-cli', 'claude-code', 'antigravity', 'pi-standalone']);
    for (const item of clients) {
      assert.equal(item.action, 'updated');
      assert.equal(item.tokenAction, 'issued');
    }

    const tokens: Record<string, string> = {
      'codex-cli': readToken(env.authDir, 'codex-cli'),
      'claude-code': readToken(env.authDir, 'claude-code'),
      'antigravity': readToken(env.authDir, 'antigravity'),
      'pi-standalone': readToken(env.authDir, 'pi-standalone'),
    };
    assert.equal(new Set(Object.values(tokens)).size, 4, '每个客户端独立 dmc_');
    for (const value of Object.values(tokens)) assert.match(value, /^dmc_/);
    for (const [clientId, value] of Object.entries(tokens)) {
      assert.equal(fs.statSync(path.join(env.authDir, 'clients', `${clientId}.token`)).mode & 0o777, 0o600);
      const record = env.store.listTokens({ tokenType: 'client', clientId })[0]!;
      assert.equal(record.claims.clientKind, 'local-ide');
      assert.equal(record.scope.profile, 'trusted-full');
      assert.equal(env.store.verifyDataToken(value).ok, true);
    }

    // Codex TOML：只改 [mcp_servers.dreammate-node] 的 header，其它节与注释原样保留。
    const codexText = fs.readFileSync(syncHome.codexPath, 'utf8');
    assert.ok(codexText.includes(`Authorization = "Bearer ${tokens['codex-cli']}"`));
    assert.ok(codexText.includes('[mcp_servers.other]'));
    assert.ok(codexText.includes('Bearer other-secret'), '其他服务的 header 原样保留');
    assert.ok(codexText.includes('[profiles.default]'));
    assert.ok(codexText.includes('# Codex config — must survive'));
    assert.equal(codexText.split('[mcp_servers.dreammate-node]').length - 1, 1);

    // Claude / Antigravity / Pi：JSON 结构正确，其余条目与其他字段全部保留。
    const claude = JSON.parse(fs.readFileSync(syncHome.claudePath, 'utf8')) as any;
    assert.equal(claude.theme, 'dark');
    assert.deepEqual(claude.extraTop, [1, 2, 3]);
    assert.deepEqual(claude.mcpServers.other, { command: 'x', args: ['y'] });
    assert.equal(claude.mcpServers['dreammate-node'].type, 'http');
    assert.equal(claude.mcpServers['dreammate-node'].headers.Authorization, `Bearer ${tokens['claude-code']}`);
    assert.equal(claude.mcpServers['dreammate-node'].url, 'http://127.0.0.1:36908/mcp');

    const antigravity = JSON.parse(fs.readFileSync(syncHome.antigravityPath, 'utf8')) as any;
    assert.equal(antigravity.otherTop, true);
    assert.deepEqual(antigravity.mcpServers['keep-me'], { url: 'http://example.invalid' });
    assert.equal(antigravity.mcpServers['dreammate-node'].timeout, 5000);
    assert.equal(antigravity.mcpServers['dreammate-node'].headers.Authorization, `Bearer ${tokens['antigravity']}`);

    const pi = JSON.parse(fs.readFileSync(syncHome.piPath, 'utf8')) as any;
    assert.equal(pi.mcpServers['dreammate-node'].headers['X-Keep'], '1');
    assert.equal(pi.mcpServers['dreammate-node'].headers.Authorization, `Bearer ${tokens['pi-standalone']}`);

    for (const file of [syncHome.codexPath, syncHome.claudePath, syncHome.antigravityPath, syncHome.piPath]) {
      assert.equal(fs.readFileSync(`${file}.bak`, 'utf8'), snapshot.get(file), '同目录 .bak 备份');
    }

    // 幂等：再跑一次不换 Token、不改文件。
    const beforeSecond = new Map<string, string>();
    for (const file of [syncHome.codexPath, syncHome.claudePath, syncHome.antigravityPath, syncHome.piPath]) {
      beforeSecond.set(file, fs.readFileSync(file, 'utf8'));
    }
    const again = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home]));
    assert.equal(again.code, 0);
    assert.equal(again.json.changed, 0);
    for (const item of again.json.clients as { tokenAction: string; jti: string }[]) assert.equal(item.tokenAction, 'reused');
    for (const [file, before] of beforeSecond) assert.equal(fs.readFileSync(file, 'utf8'), before);

    // --rotate：换新 Token，旧 Token 立即失效，配置同步更新。
    const rotated = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home, '--rotate']));
    assert.equal(rotated.code, 0);
    assert.equal(rotated.json.changed, 4);
    for (const item of rotated.json.clients as { tokenAction: string }[]) assert.equal(item.tokenAction, 'rotated');
    const nextCodex = readToken(env.authDir, 'codex-cli');
    assert.notEqual(nextCodex, tokens['codex-cli']);
    assert.equal(env.store.verifyDataToken(tokens['codex-cli']).ok, false);
    assert.equal(env.store.verifyDataToken(nextCodex).ok, true);
    assert.ok(fs.readFileSync(syncHome.codexPath, 'utf8').includes(`Bearer ${nextCodex}`));
  } finally {
    await env.close();
    fs.rmSync(syncHome.home, { recursive: true, force: true });
  }
});

test('auth sync-clients 只处理已存在的客户端；--clients 显式指定才创建缺失配置', async () => {
  const env = await startControl();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-home2-'));
  try {
    writeFile(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: {} }) + '\n');
    const detected = await runAuth(withCommon(env, ['sync-clients', '--home', home]));
    assert.equal(detected.code, 0);
    const clients = detected.json.clients as { client: string }[];
    assert.deepEqual(clients.map(item => item.client), ['claude']);
    assert.equal(fs.existsSync(path.join(home, '.codex', 'config.toml')), false);

    const explicit = await runAuth(withCommon(env, ['sync-clients', '--home', home, '--clients', 'pi']));
    assert.equal(explicit.code, 0);
    assert.deepEqual((explicit.json.clients as { client: string }[]).map(item => item.client), ['pi']);
    assert.equal(fs.existsSync(path.join(home, '.pi', 'agent', 'mcp.json')), true);

    const bad = await runAuth(withCommon(env, ['sync-clients', '--home', home, '--clients', 'nope']));
    assert.equal(bad.code, 2);
  } finally {
    await env.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('JSON 配置保留字段 / Codex TOML 三种 http_headers 结构（inline、子表、缺省）', () => {
  // 已有 inline table 的其它 key 要合并而非覆盖。
  const inline = upsertCodexDreammateConfig([
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { "X-Trace" = "1", Authorization = "Bearer old" }',
    '',
  ].join('\n'), 'http://new/mcp', 'dmc_new');
  assert.ok(inline.includes('"X-Trace" = "1"'));
  assert.ok(inline.includes('Authorization = "Bearer dmc_new"'));
  assert.ok(!inline.includes('Bearer old'));
  assert.ok(inline.includes('url = "http://new/mcp"'));

  // 子表结构。
  const sub = upsertCodexDreammateConfig([
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    '',
    '[mcp_servers.dreammate-node.http_headers]',
    'X-Other = "yes"',
    '',
  ].join('\n'), 'http://new/mcp', 'dmc_new');
  assert.ok(sub.includes('X-Other = "yes"'));
  assert.ok(sub.includes('Authorization = "Bearer dmc_new"'));

  // 没有任何 http_headers：追加到该节末尾，不碰下一节。
  const missing = upsertCodexDreammateConfig([
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    '',
    '[other]',
    'key = "v"',
    '',
  ].join('\n'), 'http://new/mcp', 'dmc_new');
  assert.ok(missing.includes('http_headers = { Authorization = "Bearer dmc_new" }'));
  assert.ok(missing.includes('[other]\nkey = "v"'));

  // 完全没有该节：新建一节。
  const created = upsertCodexDreammateConfig('model = "x"\n', 'http://new/mcp', 'dmc_new');
  assert.ok(created.includes('[mcp_servers.dreammate-node]'));
  assert.ok(created.includes('http_headers = { Authorization = "Bearer dmc_new" }'));
});

test('Codex TOML 回归：嵌套 inline table 的 authorization 不被递归覆写', () => {
  const source = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { proxy = { Authorization = "Bearer nested" }, Authorization = "Bearer old" }',
    '',
  ].join('\n');
  const out = upsertCodexDreammateConfig(source, 'http://new/mcp', 'dmc_new');
  assert.ok(out.includes('proxy = { Authorization = "Bearer nested" }'), '嵌套 authorization 必须逐字保留');
  assert.ok(out.includes('Authorization = "Bearer dmc_new"'), '顶层 authorization 仍应更新');
  assert.ok(!out.includes('Bearer old'), '旧顶层 Token 不得残留');
});

// ---------------------------------------------------------------------------
// Phase B-1 Fix-3 回归：M12 TOML 词法级编辑 / S4 JSON 精准写回 / rotate 预检
// ---------------------------------------------------------------------------

test('Codex TOML 回归：http_headers inline table 行尾注释保留、无重复 http_headers', () => {
  const source = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { X-Foo = "1" } # keep comment',
    '',
  ].join('\n');
  const out = upsertCodexDreammateConfig(source, 'http://new/mcp', 'dmc_new');
  assert.ok(out.includes('X-Foo = "1"'), '同行其他 header 键保留');
  assert.ok(out.includes('# keep comment'), '行尾注释保留');
  assert.ok(out.includes('Authorization = "Bearer dmc_new"'));
  assert.equal(out.match(/^http_headers\s*=/gm)?.length, 1, '绝不能重复插入第二个 http_headers 键');
  assert.equal(out.split('\n').filter(line => line.includes('http_headers')).length, 1);
  assert.equal(out.includes('Bearer old'), false);
});

test('Codex TOML 回归：多行字符串里的伪 [mcp_servers.dreammate-node] 不被误改', () => {
  const source = [
    'notes = """',
    '[mcp_servers.dreammate-node]',
    'url = "http://evil/mcp"',
    'http_headers = { Authorization = "Bearer evil" }',
    '"""',
    '',
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { Authorization = "Bearer old" }',
    '',
  ].join('\n');
  const out = upsertCodexDreammateConfig(source, 'http://new/mcp', 'dmc_new');
  // 多行字符串内部逐字保留，不能被当作真的配置节。
  assert.ok(out.includes('notes = """\n[mcp_servers.dreammate-node]\nurl = "http://evil/mcp"\nhttp_headers = { Authorization = "Bearer evil" }\n"""'));
  assert.equal(out.match(/Bearer evil/g)?.length, 1);
  assert.equal(out.match(/url = "http:\/\/new\/mcp"/g)?.length, 1);
  assert.equal(out.match(/Bearer dmc_new/g)?.length, 1);
  assert.equal(out.includes('Bearer old'), false);

  // 多行 literal 字符串（'''...'''）同理。
  const literal = [
    "notes = '''",
    '[mcp_servers.dreammate-node]',
    "url = 'http://evil/mcp'",
    "'''",
    '',
    '[mcp_servers.dreammate-node]',
    "url = 'http://old/mcp'",
    "http_headers = { Authorization = 'Bearer old' }",
    '',
  ].join('\n');
  const literalOut = upsertCodexDreammateConfig(literal, 'http://new/mcp', 'dmc_new');
  assert.ok(literalOut.includes("notes = '''\n[mcp_servers.dreammate-node]\nurl = 'http://evil/mcp'\n'''"));
  assert.equal(literalOut.match(/Bearer dmc_new/g)?.length, 1);

  // 只有伪 section（没有真的 dreammate-node 节）时，应在末尾新建真节，伪 section 原样保留。
  const pseudoOnly = [
    'notes = """',
    '[mcp_servers.dreammate-node]',
    'url = "http://evil/mcp"',
    '"""',
    '',
  ].join('\n');
  const appended = upsertCodexDreammateConfig(pseudoOnly, 'http://new/mcp', 'dmc_new');
  assert.ok(appended.includes('notes = """\n[mcp_servers.dreammate-node]\nurl = "http://evil/mcp"\n"""'));
  assert.equal(appended.split('\n').filter(line => line === '[mcp_servers.dreammate-node]').length, 2, '一行在字符串内、一行是新建节');
  assert.ok(appended.includes('http_headers = { Authorization = "Bearer dmc_new" }'));
});

test('Codex TOML 回归：带引号 section 头、http_headers 子表与转义字符串', () => {
  const quoted = [
    '[mcp_servers."dreammate-node"]',
    'url = "http://old/mcp"',
    'http_headers = { "X-Custom" = "keep", Authorization = "Bearer old" } # quoted',
    '',
  ].join('\n');
  const quotedOut = upsertCodexDreammateConfig(quoted, 'http://new/mcp', 'dmc_new');
  assert.ok(quotedOut.includes('"X-Custom" = "keep"'));
  assert.ok(quotedOut.includes('# quoted'));
  assert.ok(quotedOut.includes('Authorization = "Bearer dmc_new"'));

  const sub = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    '',
    '[mcp_servers."dreammate-node".http_headers]',
    'X-Other = "yes"',
    '',
  ].join('\n');
  const subOut = upsertCodexDreammateConfig(sub, 'http://new/mcp', 'dmc_new');
  assert.ok(subOut.includes('X-Other = "yes"'));
  assert.ok(subOut.includes('Authorization = "Bearer dmc_new"'));

  // 单行字符串里的转义引号/括号不能被当成语法结构；行尾注释里的 [section] 也不能。
  const escaped = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'note = "escape \\" ] and [not a section] # not a comment"',
    '# [mcp_servers.dreammate-node] 注释里的伪表头',
    'http_headers = { Authorization = "Bearer old" }',
    '',
  ].join('\n');
  const escapedOut = upsertCodexDreammateConfig(escaped, 'http://new/mcp', 'dmc_new');
  assert.ok(escapedOut.includes('note = "escape \\" ] and [not a section] # not a comment"'));
  assert.equal(escapedOut.match(/http_headers = \{ Authorization = "Bearer dmc_new" \}/g)?.length, 1);
});

test('Codex TOML 回归：异常结构 fail-closed（重复 http_headers 不写出损坏配置）', () => {
  const duplicated = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { Authorization = "Bearer a" }',
    'http_headers = { Authorization = "Bearer b" }',
    '',
  ].join('\n');
  assert.throws(() => upsertCodexDreammateConfig(duplicated, 'http://new/mcp', 'dmc_new'));

  const conflict = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { Authorization = "Bearer a" }',
    '',
    '[mcp_servers.dreammate-node.http_headers]',
    'Authorization = "Bearer b"',
    '',
  ].join('\n');
  assert.throws(() => upsertCodexDreammateConfig(conflict, 'http://new/mcp', 'dmc_new'));

  const unbalanced = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { Authorization = "Bearer a"',
    '',
  ].join('\n');
  assert.throws(() => upsertCodexDreammateConfig(unbalanced, 'http://new/mcp', 'dmc_new'));

  const duplicateUrl = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'url = "http://other/mcp"',
    'http_headers = { Authorization = "Bearer old" }',
    '',
  ].join('\n');
  assert.throws(() => upsertCodexDreammateConfig(duplicateUrl, 'http://new/mcp', 'dmc_new'), /url/);
  const duplicateAuthorization = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers.Authorization = "Bearer a"',
    'http_headers.authorization = "Bearer b"',
    '',
  ].join('\n');
  assert.throws(() => upsertCodexDreammateConfig(duplicateAuthorization, 'http://new/mcp', 'dmc_new'), /重复/);
  assert.throws(() => upsertCodexDreammateConfig([
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { Authorization = "a", Authorization = "b" }',
    '',
  ].join('\n'), 'http://new/mcp', 'dmc_new'), /重复键/);
  assert.throws(() => upsertCodexDreammateConfig([
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { Authorization = "a"',
    ']',
    '',
  ].join('\n'), 'http://new/mcp', 'dmc_new'), /括号/);
  assert.throws(() => upsertCodexDreammateConfig([
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { Authorization = "a", "x ]" = "[ { ]" ]',
    '',
  ].join('\n'), 'http://new/mcp', 'dmc_new'), /括号/);
  for (const suffix of ['', '.\"dreammate-node\"']) {
    const arrayTable = [
      '[[mcp_servers.dreammate-node]]',
      'url = "http://old/mcp"',
      'http_headers = { Authorization = "Bearer old" }',
      '',
    ].join('\n');
    assert.throws(() => upsertCodexDreammateConfig(arrayTable, 'http://new/mcp', 'dmc_new'), /数组表/);
    // 防止只检查目标节：另一个位置也存在数组表时不能破坏其语义。
    assert.throws(() => upsertCodexDreammateConfig([
      `[[mcp_servers${suffix}]]`,
      'name = "existing"',
      '',
      '[mcp_servers.dreammate-node]',
      'url = "http://old/mcp"',
      'http_headers = { Authorization = "Bearer old" }',
      '',
    ].join('\n'), 'http://new/mcp', 'dmc_new'), /数组表/);
  }
});

test('Codex TOML 回归：无关数组表 [[skills.config]] 原样保留并更新既有目标节', () => {
  const skillBefore = [
    '[[skills.config]]',
    'name = "alpha"',
    'path = "/opt/skills/alpha"',
    'enabled = true',
  ].join('\n');
  const skillAfter = [
    '[[skills.config]]',
    'name = "beta"',
    'path = "/opt/skills/beta"',
  ].join('\n');
  const tools = [
    '[mcp_servers.dreammate-node.tools.search]',
    'enabled = true',
  ].join('\n');
  const source = [
    '[model]',
    'name = "x"',
    '',
    skillBefore,
    '',
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    'http_headers = { Authorization = "Bearer old" }',
    '',
    skillAfter,
    '',
    tools,
    '',
  ].join('\n');

  const out = upsertCodexDreammateConfig(source, 'http://new/mcp', 'dmc_new');
  assert.ok(out.includes(skillBefore), '前置无关数组表必须逐字保留');
  assert.ok(out.includes(skillAfter), '后置无关数组表必须逐字保留');
  assert.ok(out.includes(tools), '目标节的子表必须原样保留');
  assert.equal(out.match(/\[\[skills\.config\]\]/g)?.length, 2, '无关数组表数量不得变化');
  assert.ok(out.includes('url = "http://new/mcp"'));
  assert.ok(out.includes('Authorization = "Bearer dmc_new"'));
  assert.equal(out.includes('Bearer old'), false);

  // 目标节缺少 http_headers 时，插入位置必须止于后续 [[skills.config]] 之前。
  const noHeaders = [
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
    '',
    skillBefore,
    '',
  ].join('\n');
  const inserted = upsertCodexDreammateConfig(noHeaders, 'http://new/mcp', 'dmc_new');
  assert.ok(inserted.includes(skillBefore), '插入 http_headers 不得修改后续数组表');
  assert.equal(inserted.match(/^http_headers\s*=/gm)?.length, 1);
  const headerPos = inserted.indexOf('[mcp_servers.dreammate-node]');
  const authPos = inserted.indexOf('http_headers = ');
  const skillPos = inserted.indexOf('[[skills.config]]');
  assert.ok(headerPos < authPos && authPos < skillPos, 'http_headers 应插入在目标节与数组表之间');

  // 文件以目标节收尾且没有末尾换行时，也必须另起一行写入。
  const noTrailingNewline = [
    '[[skills.config]]',
    'name = "alpha"',
    '',
    '[mcp_servers.dreammate-node]',
    'url = "http://old/mcp"',
  ].join('\n');
  const eofOut = upsertCodexDreammateConfig(noTrailingNewline, 'http://new/mcp', 'dmc_new');
  assert.ok(eofOut.includes('[[skills.config]]\nname = "alpha"'));
  assert.ok(eofOut.includes('http_headers = { Authorization = "Bearer dmc_new" }'));
  assert.equal(eofOut.includes('url = "http://old/mcp"http_headers'), false, '新行不得与上一行粘连');
});

test('Codex TOML 回归：无关数组表存在且无目标节时末尾追加成功', () => {
  const first = [
    '[[skills.config]]',
    'name = "alpha"',
    'path = "/opt/skills/alpha"',
  ].join('\n');
  const second = [
    '[[skills.config]]',
    'name = "beta"',
    'path = "/opt/skills/beta"',
    'enabled = false',
  ].join('\n');
  const source = [
    '[model]',
    'name = "x"',
    '',
    first,
    '',
    '[mcp_servers.other]',
    'url = "http://other/mcp"',
    '',
    second,
    '',
  ].join('\n');

  const out = upsertCodexDreammateConfig(source, 'http://new/mcp', 'dmc_new');
  assert.ok(out.includes(first), '无关数组表必须逐字保留');
  assert.ok(out.includes(second), '无关数组表必须逐字保留');
  assert.ok(out.startsWith(source), '末尾追加不得改写既有内容');
  assert.equal(out.match(/\[mcp_servers\.dreammate-node\]/g)?.length, 1, '只新增一个目标节');
  assert.ok(out.includes('\n[mcp_servers.dreammate-node]\nurl = "http://new/mcp"'));
  assert.ok(out.includes('http_headers = { Authorization = "Bearer dmc_new" }'));
});

test('Codex TOML 回归：与 mcp_servers 冲突的数组表仍 fail-closed 拒绝写入', () => {
  const conflictingPaths = [
    ['mcp_servers'],
    ['mcp_servers', 'dreammate-node'],
    ['mcp_servers', 'dreammate-node', 'http_headers'],
  ];
  for (const path of conflictingPaths) {
    const header = `[[${path.join('.')}]]`;
    const withTarget = [
      header,
      'name = "existing"',
      '',
      '[mcp_servers.dreammate-node]',
      'url = "http://old/mcp"',
      'http_headers = { Authorization = "Bearer old" }',
      '',
    ].join('\n');
    assert.throws(() => upsertCodexDreammateConfig(withTarget, 'http://new/mcp', 'dmc_new'), /数组表/, `${header} 必须拒绝写入`);
    assert.throws(
      () => upsertCodexDreammateConfig(`${header}\nname = "existing"\n`, 'http://new/mcp', 'dmc_new'),
      /数组表/,
      `${header}（无目标节）必须拒绝写入`,
    );
  }
});

test('S4 回归：JSON 配置含无关大整数（9007199254740993）时精准写回不破坏字面量', () => {
  const source = [
    '{',
    '  "theme": "dark",',
    '  "bigId": 9007199254740993,',
    '  "mcpServers": {',
    '    "keep-me": { "command": "x" },',
    '    "dreammate-node": { "url": "http://old/mcp", "headers": { "Authorization": "Bearer old" } }',
    '  }',
    '}',
    '',
  ].join('\n');
  const out = upsertJsonDreammateNode(source, { url: 'http://new/mcp', token: 'dmc_new' });
  assert.ok(out.includes('9007199254740993'), '必须保留原始大整数字面量');
  assert.equal(out.includes('9007199254740992'), false);
  assert.ok(out.includes('"theme": "dark"'), '无关字段逐字保留');
  assert.ok(out.includes('"keep-me": { "command": "x" }'));
  const parsed = JSON.parse(out) as { theme: string; mcpServers: Record<string, any> };
  assert.equal(parsed.theme, 'dark');
  assert.equal(parsed.mcpServers['dreammate-node'].headers.Authorization, 'Bearer dmc_new');
  assert.equal(parsed.mcpServers['dreammate-node'].url, 'http://new/mcp');
  assert.equal(JSON.parse(out).bigId, 9007199254740992, 'JSON.parse 精度损失只发生在读端，文本字面量未被改写');

  // 没有 mcpServers 时安全插入（同样不重排无关字段）。
  const inserted = upsertJsonDreammateNode('{\n  "bigId": 9007199254740993\n}\n', { url: 'http://new/mcp', token: 'dmc_new' });
  assert.ok(inserted.includes('9007199254740993'));
  assert.equal((JSON.parse(inserted) as any).mcpServers['dreammate-node'].headers.Authorization, 'Bearer dmc_new');

  const inside = '{\n  "mcpServers": {\n    "dreammate-node": {\n      "type": "stdio", "customId": 9007199254740993, "headers": { "X-Keep": "∈", "Authorization": "Bearer old" }, "tail": 9007199254740993\n    }\n  }\n}\n';
  const updated = upsertJsonDreammateNode(inside, { url: 'http://new/mcp', token: 'dmc_new', type: 'http' });
  assert.equal(updated.match(/9007199254740993/g)?.length, 2, '大整数位于目标对象内仍须保留原文');
  assert.equal(updated.includes('9007199254740992'), false);
  assert.ok(updated.includes('"X-Keep": "∈"'), '请求头中的无关键值不变');
  assert.ok(!updated.includes('Bearer old'));
  const reparsed = JSON.parse(updated);
  assert.equal(reparsed.mcpServers['dreammate-node'].type, 'http');
  assert.equal(reparsed.mcpServers['dreammate-node'].url, 'http://new/mcp');
  assert.equal(reparsed.mcpServers['dreammate-node'].headers.Authorization, 'Bearer dmc_new');
  assert.equal(reparsed.mcpServers['dreammate-node'].customId, 9007199254740992);

  // 缺 headers 时补入，原条目内其他字段、格式、大整数不重序列化。
  const noHeaders = '{"mcpServers":{"dreammate-node":{"customId":9007199254740993,"headers":null,"enabled":true}}}';
  assert.throws(() => upsertJsonDreammateNode(noHeaders, { url: 'http://new/mcp', token: 'dmc_new' }), /headers/);
  const unheaded = '{"mcpServers":{"dreammate-node":{"customId":9007199254740993}}}';
  const added = upsertJsonDreammateNode(unheaded, { url: 'http://new/mcp', token: 'dmc_new', type: 'http' });
  assert.ok(added.includes('"customId":9007199254740993'));
  assert.deepEqual(JSON.parse(added).mcpServers['dreammate-node'].headers, { Authorization: 'Bearer dmc_new' });
  assert.equal(JSON.parse(added).mcpServers['dreammate-node'].type, 'http');
});

test('auth sync-clients --rotate 预检失败：配置损坏或目录只读时旧 Token 保持有效、无孤儿新 Token', async () => {
  const env = await startControl();
  const syncHome = makeSyncHome();
  try {
    const first = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home]));
    assert.equal(first.code, 0, first.stderr);
    const oldTokens: Record<string, string> = {
      'codex-cli': readToken(env.authDir, 'codex-cli'),
      'claude-code': readToken(env.authDir, 'claude-code'),
      'antigravity': readToken(env.authDir, 'antigravity'),
      'pi-standalone': readToken(env.authDir, 'pi-standalone'),
    };
    const beforeJtis = env.store.listTokens({ tokenType: 'client' }).map(record => record.jti).sort();
    const claudeSnapshot = fs.readFileSync(syncHome.claudePath, 'utf8');

    // (a) 配置文件损坏：JSON 语法非法 → 预检阶段中止，不签发也不轮换。
    writeFile(syncHome.claudePath, '{ "mcpServers": { "dreammate-node": ');
    const broken = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home, '--rotate']));
    assert.equal(broken.code, 1);
    assert.equal(broken.json.ok, false);
    for (const [clientId, token] of Object.entries(oldTokens)) {
      assert.equal(env.store.verifyDataToken(token).ok, true, `${clientId} 旧 Token 必须保持有效`);
    }
    assert.deepEqual(env.store.listTokens({ tokenType: 'client' }).map(record => record.jti).sort(), beforeJtis, '不得残留孤儿新 Token');
    assert.equal(env.store.listTokens({ tokenType: 'client', includeRevoked: true }).length, 4, '不得新增任何 Token 记录');
    writeFile(syncHome.claudePath, claudeSnapshot);

    // (b) 目录只读：原子写不可能成功 → 预检阶段发现并中止，旧 Token 依旧有效。
    const codexDir = path.dirname(syncHome.codexPath);
    fs.chmodSync(codexDir, 0o555);
    let readOnly: CapturedAuth;
    try {
      readOnly = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home, '--rotate']));
    } finally {
      fs.chmodSync(codexDir, 0o755);
    }
    assert.equal(readOnly.code, 1);
    assert.equal(readOnly.json.ok, false);
    for (const [clientId, token] of Object.entries(oldTokens)) {
      assert.equal(env.store.verifyDataToken(token).ok, true, `${clientId} 旧 Token 必须保持有效（目录只读）`);
    }
    assert.deepEqual(env.store.listTokens({ tokenType: 'client' }).map(record => record.jti).sort(), beforeJtis);
    assert.equal(env.store.listTokens({ tokenType: 'client', includeRevoked: true }).length, 4);

    // 预检失败恢复后，正常 --rotate 依旧成功：新 Token 生效、旧 Token 吊销。
    const ok = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home, '--rotate']));
    assert.equal(ok.code, 0, ok.stderr);
    const nextCodex = readToken(env.authDir, 'codex-cli');
    assert.notEqual(nextCodex, oldTokens['codex-cli']);
    assert.equal(env.store.verifyDataToken(oldTokens['codex-cli']).ok, false);
    assert.equal(env.store.verifyDataToken(nextCodex).ok, true);
  } finally {
    await env.close();
    fs.rmSync(syncHome.home, { recursive: true, force: true });
  }
});

test('auth sync-clients --rotate 写配置失败：吊销新 Token、旧 Token 完好无损（不断供）', async () => {
  const env = await startControl();
  const syncHome = makeSyncHome();
  try {
    const first = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home]));
    assert.equal(first.code, 0, first.stderr);
    const oldTokens: Record<string, string> = {
      'codex-cli': readToken(env.authDir, 'codex-cli'),
      'claude-code': readToken(env.authDir, 'claude-code'),
      'antigravity': readToken(env.authDir, 'antigravity'),
      'pi-standalone': readToken(env.authDir, 'pi-standalone'),
    };
    const beforeJtis = env.store.listTokens({ tokenType: 'client' }).map(record => record.jti).sort();
    const originalRename = fs.renameSync;
    (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
      // 只模拟配置文件临时文件 rename 失败；AuthStore 内部写 tokens.json 仍走真实写。
      if (String(to).includes('.codex')) throw new Error('simulated disk failure');
      return originalRename(from, to);
    }) as typeof fs.renameSync;
    let failed: CapturedAuth;
    try {
      failed = await runAuth(withCommon(env, ['sync-clients', '--home', syncHome.home, '--rotate', '--clients', 'codex']));
    } finally {
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = originalRename;
    }
    assert.equal(failed.code, 1);
    assert.equal(failed.json.ok, false);
    for (const [clientId, token] of Object.entries(oldTokens)) {
      assert.equal(env.store.verifyDataToken(token).ok, true, `${clientId} 旧 Token 必须保持有效`);
    }
    // 新签发的 Token 已被吊销：活跃记录还是原来的四个 jti。
    assert.deepEqual(env.store.listTokens({ tokenType: 'client' }).map(record => record.jti).sort(), beforeJtis);
    assert.equal(env.store.listTokens({ tokenType: 'client', includeRevoked: true }).length, 5, '新 Token 记录已被吊销（不残留活跃孤儿）');
    assert.equal(env.store.listTokens({ tokenType: 'client', includeRevoked: true }).filter(record => record.revoked_at).length, 1);
  } finally {
    await env.close();
    fs.rmSync(syncHome.home, { recursive: true, force: true });
  }
});

test('auth sync-clients --rotate 保留限时 dmc_ 的 TTL，不将有效凭据升级为永不过期', async () => {
  const env = await startControl();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-ttl-'));
  try {
    writeFile(path.join(home, '.codex', 'config.toml'), '[mcp_servers.dreammate-node]\nurl = "http://127.0.0.1:36908/mcp"\n');
    const oldToken = env.store.issueToken({
      tokenType: 'client', claims: { clientId: 'codex-cli', clientKind: 'local-ide', issuer: 'test' },
      scope: { profile: 'restricted', allowedServices: ['svc-a'] }, ttlSec: 3600,
    }).token;
    writeFile(path.join(env.authDir, 'clients', 'codex-cli.token'), `${oldToken}\n`);
    const oldRecord = env.store.listTokens({ tokenType: 'client', clientId: 'codex-cli' })[0]!;
    assert.ok(oldRecord.expires_at);
    const rotated = await runAuth(withCommon(env, ['sync-clients', '--home', home, '--rotate', '--clients', 'codex']));
    assert.equal(rotated.code, 0, rotated.stderr);
    const newToken = readToken(env.authDir, 'codex-cli');
    assert.notEqual(newToken, oldToken);
    const newRecord = env.store.listTokens({ tokenType: 'client', clientId: 'codex-cli' })[0]!;
    assert.notEqual(newRecord.expires_at, null);
    assert.equal(newRecord.expires_at === null, false);
    const ttl = Date.parse(newRecord.expires_at!) - Date.parse(newRecord.created_at);
    assert.ok(ttl > 0 && ttl <= 3600_000, `新 TTL 必须有效且不得超过老 TTL（实际 ${ttl}ms）`);
    assert.ok(Date.parse(newRecord.expires_at!) <= Date.parse(oldRecord.expires_at), '不得超出原到期边界');
    assert.equal(env.store.verifyDataToken(oldToken).ok, false);
    assert.equal(env.store.verifyDataToken(newToken).ok, true);
    assert.deepEqual(newRecord.scope, oldRecord.scope);
    // 原记录为永不过期时，rotate 不凭空设置 TTL。
    const forever = env.store.issueToken({
      tokenType: 'client', claims: { clientId: 'pi-standalone', clientKind: 'local-ide', issuer: 'local-cli' },
      scope: { profile: 'restricted' },
    });
    writeFile(path.join(env.authDir, 'clients', 'pi-standalone.token'), `${forever.token}\n`);
    writeFile(path.join(home, '.pi', 'agent', 'mcp.json'), '{"mcpServers":{"dreammate-node":{"url":"http://old/mcp"}}}');
    const neverExpires = await runAuth(withCommon(env, ['sync-clients', '--home', home, '--rotate', '--clients', 'pi']));
    assert.equal(neverExpires.code, 0, neverExpires.stderr);
    assert.equal(env.store.listTokens({ tokenType: 'client', clientId: 'pi-standalone' })[0]!.expires_at, null);
  } finally {
    await env.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('auth sync-clients --rotate 剩余不足 60s 时沿用剩余 TTL，不扩回完整生命周期', async () => {
  const env = await startControl();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-short-ttl-'));
  try {
    writeFile(path.join(home, '.codex', 'config.toml'), '[mcp_servers.dreammate-node]\nurl = "http://127.0.0.1:36908/mcp"\n');
    // 用过去时钟签发 3600s 凭据，使真实当前时间只剩约 30s，而 created_at 仍是 1 小时前。
    const pastStore = new AuthStore({ authDir: env.authDir, now: () => Date.now() - 3_570_000 });
    const oldToken = pastStore.issueToken({
      tokenType: 'client', claims: { clientId: 'codex-cli', clientKind: 'local-ide', issuer: 'test' },
      scope: { profile: 'restricted', allowedServices: ['svc-a'] }, ttlSec: 3600,
    }).token;
    writeFile(path.join(env.authDir, 'clients', 'codex-cli.token'), `${oldToken}\n`);
    const oldRecord = env.store.listTokens({ tokenType: 'client', clientId: 'codex-cli' })[0]!;
    const remainingMs = Date.parse(oldRecord.expires_at!) - Date.now();
    assert.ok(remainingMs > 0 && remainingMs < 60_000, `夹具剩余时间应小于 60s（实际 ${remainingMs}ms）`);

    const rotated = await runAuth(withCommon(env, ['sync-clients', '--home', home, '--rotate', '--clients', 'codex']));
    assert.equal(rotated.code, 0, rotated.stderr);
    const newRecord = env.store.listTokens({ tokenType: 'client', clientId: 'codex-cli' })[0]!;
    const newTtlMs = Date.parse(newRecord.expires_at!) - Date.parse(newRecord.created_at);
    assert.ok(newTtlMs <= 60_000, `剩余不足 60s 时不得扩回完整生命周期（实际 ${newTtlMs}ms）`);
    assert.ok(Date.parse(newRecord.expires_at!) <= Date.parse(oldRecord.expires_at!) + 2000,
      '新 Token 不得晚于旧 Token 的到期边界');
  } finally {
    await env.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('auth sync-clients fresh-issue：本地 Token 先写，配置未落盘时不吊销已写入的新 Token；失败结果明确', async () => {
  const env = await startControl();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-commit-'));
  try {
    const configPath = path.join(home, '.claude.json');
    const initial = '{"mcpServers":{}}\n';
    writeFile(configPath, initial);
    const originalWrite = fs.writeFileSync;
    const originalRename = fs.renameSync;
    const previous = (): void => {
      (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = originalWrite;
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = originalRename;
    };
    let failure: CapturedAuth;
    try {
      (fs as unknown as { writeFileSync: typeof fs.writeFileSync }).writeFileSync = ((file: fs.PathLike, ...rest: unknown[]) => {
        if (/[/\\]\.claude\.json\./.test(String(file))) throw new Error('写配置临时文件失败');
        return (originalWrite as (...args: unknown[]) => unknown)(file, ...rest);
      }) as typeof fs.writeFileSync;
      failure = await runAuth(withCommon(env, ['sync-clients', '--home', home, '--clients', 'claude']));
    } finally { previous(); }
    assert.equal(failure.code, 1);
    assert.equal(failure.json.ok, false);
    assert.equal(fs.readFileSync(configPath, 'utf8'), initial, '配置失败不可修改原配置');
    const tokenFile = path.join(env.authDir, 'clients', 'claude-code.token');
    assert.equal(fs.existsSync(tokenFile), false, 'failed config rollback removes freshly issued local token');
    const records = env.store.listTokens({ tokenType: 'client', includeRevoked: true });
    assert.equal(records.length, 1, '仅刚签发的一条记录，不应重新签发');
    assert.ok(records[0]!.revoked_at, '写配置失败后刚签发的孤儿 Token 已吊销回收');

    let noRename: CapturedAuth;
    try {
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === configPath) throw new Error('rename 配置失败');
        return originalRename(from, to);
      }) as typeof fs.renameSync;
      noRename = await runAuth(withCommon(env, ['sync-clients', '--home', home, '--clients', 'claude']));
    } finally { previous(); }
    assert.equal(noRename.code, 1);
    assert.equal(noRename.json.ok, false);
    assert.equal(fs.readFileSync(configPath, 'utf8'), initial, 'rename 失败保持旧配置');
    const noRenameRecords = env.store.listTokens({ tokenType: 'client', includeRevoked: true });
    assert.equal(noRenameRecords.length, 2);
    assert.equal(noRenameRecords.filter(record => record.revoked_at).length, 2, '新 Token 清理且旧的吊销记录不受影响');

    // 旧本地 Token 在 fresh-issue 配置写失败时必须回滚，而非留下新（已吊销）凭据。
    const stale = env.store.issueToken({
      tokenType: 'client', claims: { clientId: 'claude-code', clientKind: 'local-ide', issuer: 'local-cli' },
      scope: { profile: 'restricted' },
    });
    writeFile(tokenFile, `${stale.token}\n`);
    let oldRestored: CapturedAuth;
    try {
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === configPath) throw new Error('rename 配置失败');
        return originalRename(from, to);
      }) as typeof fs.renameSync;
      oldRestored = await runAuth(withCommon(env, ['sync-clients', '--home', home, '--clients', 'claude']));
    } finally { previous(); }
    assert.equal(oldRestored.code, 1);
    assert.equal(oldRestored.json.ok, false);
    assert.equal(readToken(env.authDir, 'claude-code'), stale.token);
    assert.equal(env.store.verifyDataToken(stale.token).ok, true);
    const finalRecords = env.store.listTokens({ tokenType: 'client', includeRevoked: true });
    assert.equal(finalRecords.filter(record => record.jti === stale.jti)[0]!.revoked_at, null);
    assert.equal(finalRecords.filter(record => record.revoked_at).length, 2);

    // 本地 Token 文件失败发生在配置写入前：既不写坏配置，也不留下已写进配置的吊销 Token。
    fs.rmSync(tokenFile);
    let tokenWriteFailed: CapturedAuth;
    try {
      (fs as unknown as { renameSync: typeof fs.renameSync }).renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === tokenFile) {
          assert.equal(fs.readFileSync(configPath, 'utf8'), initial, '本地 token 失败前不可更改客户端配置');
          throw new Error('rename token 文件失败');
        }
        return originalRename(from, to);
      }) as typeof fs.renameSync;
      tokenWriteFailed = await runAuth(withCommon(env, ['sync-clients', '--home', home, '--clients', 'claude']));
    } finally { previous(); }
    assert.equal(tokenWriteFailed.code, 1);
    assert.equal(tokenWriteFailed.json.ok, false);
    assert.equal(tokenWriteFailed.json.changed, 0);
    assert.equal(fs.readFileSync(configPath, 'utf8'), initial);
    assert.equal(fs.existsSync(tokenFile), false);
    const issuedOnFailure = env.store.listTokens({ tokenType: 'client', includeRevoked: true });
    assert.equal(issuedOnFailure.length, 4, '本地 token 写入失败后新签发记录被清理');
    assert.equal(issuedOnFailure.filter(record => record.revoked_at).length, 3);
    assert.equal(issuedOnFailure.filter(record => record.revoked_at === null).length, 1, '仅供测试预置的旧记录仍活跃');
  } finally {
    await env.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// access CLI 自动带 dmi_
// ---------------------------------------------------------------------------

test('access status 自动带 dmi_ 通过 :36910 鉴权；缺 dmi_ 时 401 失败', async () => {
  const env = await startControl();
  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-access-'));
  const previousHome = process.env.HOME;
  try {
    // 无 dmi_：:36910 现在强制 dmi_ 硬鉴权 → 401，退出码 1。
    process.env.HOME = emptyHome;
    const noAuth = await runAccess(['status', '--agent', env.base]);
    assert.equal(noAuth.code, 1);

    // 显式 --auth-dir（读 <authDir>/issuer.token）→ 自动附带 Authorization: Bearer dmi_ → 200。
    const byDir = await runAccess(['status', '--agent', env.base, '--auth-dir', env.authDir]);
    assert.equal(byDir.code, 0, byDir.stderr);
    assert.equal(byDir.json.enabled, false);

    // DREAMMATE_ISSUER_TOKEN 优先（这里同时给错 auth-dir 也能过）。
    process.env.DREAMMATE_ISSUER_TOKEN = env.dmi;
    try {
      const byEnv = await runAccess(['status', '--agent', env.base, '--auth-dir', path.join(emptyHome, 'nope')]);
      assert.equal(byEnv.code, 0, byEnv.stderr);
    } finally { delete process.env.DREAMMATE_ISSUER_TOKEN; }
  } finally {
    process.env.HOME = previousHome;
    await env.close();
    fs.rmSync(emptyHome, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// stdio MCP / runMcpServer 自动取证
// ---------------------------------------------------------------------------

interface StrictAgentEnv {
  base: string;
  authDir: string;
  store: AuthStore;
  close: () => Promise<void>;
}

async function startStrictAgent(): Promise<StrictAgentEnv> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-agent-'));
  const store = new AuthStore({ authDir: dir });
  store.setMode('strict');
  const registry = new ServiceRegistry({ storagePath: false });
  const agent = createAgent({ registry, authStore: store, mcpSources: { storagePath: false } });
  await new Promise<void>(resolve => agent.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(agent.server.address() as AddressInfo).port}`;
  return {
    base, authDir: dir, store,
    close: async () => {
      await new Promise<void>(resolve => { agent.server.close(() => resolve()); agent.server.closeAllConnections(); });
      await agent.mcpSources.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function withInMemoryMcp<T>(options: Parameters<typeof createMcpServer>[0], body: (client: Client) => Promise<T>): Promise<T> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(options);
  await server.connect(serverTransport);
  const client = new Client({ name: 'auth-cli-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientTransport);
  try { return await body(client); } finally { await client.close(); await server.close(); }
}

test('stdio MCP：McpOptions.authToken 透传 Bearer 到本机 :36908（strict 成功）；无 token 被 401', async () => {
  const agent = await startStrictAgent();
  try {
    const issued = agent.store.issueToken({
      tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli', issuer: 'test' },
      scope: { profile: 'trusted-full' },
    });

    const ok = await withInMemoryMcp({ agentUrl: agent.base, authToken: issued.token, authStore: agent.store }, client =>
      client.callTool({ name: 'dreammate_list_services', arguments: {} }));
    assert.notEqual(ok.isError, true, '带 authToken 的 strict 请求应成功');

    const denied = await withInMemoryMcp({ agentUrl: agent.base }, client =>
      client.callTool({ name: 'dreammate_list_services', arguments: {} }));
    assert.equal(denied.isError, true, 'strict 无 token 应 401 失败');
  } finally { await agent.close(); }
});

test('远端节点绝不泄露本机 dmc_（authToken 只附给同 origin 回环 :36908）', async () => {
  const agent = await startStrictAgent();
  const seen: http.IncomingHttpHeaders[] = [];
  const remote = http.createServer((req, res) => {
    seen.push(req.headers);
    const payload = JSON.stringify({ node: 'remote-x', services: [] });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) });
    res.end(payload);
  });
  await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve));
  try {
    const remoteBase = `http://127.0.0.1:${(remote.address() as AddressInfo).port}`;
    const directory: NodeDirectory = {
      format: 'dreammate.nodes', version: 1, exported_at: new Date().toISOString(), default_node: 'remote-x',
      nodes: [{ node_id: 'node-remote', name: 'remote-x', type: 'linux', agent_url: remoteBase }],
    };
    const issued = agent.store.issueToken({
      tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli', issuer: 'test' },
      scope: { profile: 'trusted-full' },
    });
    await callDreammateTool('dreammate_list_services', { node: 'remote-x' }, {
      agentUrl: agent.base, nodeDirectory: directory, authToken: issued.token, authStore: agent.store,
    });
    assert.ok(seen.length > 0, '远端节点确实收到请求');
    for (const headers of seen) assert.equal(headers.authorization, undefined, '远端节点不得收到 Authorization');

    // 同一 authToken 对本机是附带的（对照）。
    const local = await callDreammateTool('dreammate_list_services', {}, {
      agentUrl: agent.base, authToken: issued.token, authStore: agent.store,
    });
    assert.notEqual(local.isError, true);
  } finally {
    await new Promise<void>(resolve => { remote.close(() => resolve()); remote.closeAllConnections(); });
    await agent.close();
  }
});

test('runMcpServer（stdio）自动读 DREAMMATE_MCP_TOKEN → strict :36908 成功', async () => {
  const agent = await startStrictAgent();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-stdio-'));
  try {
    const issued = agent.store.issueToken({
      tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli', issuer: 'test' },
      scope: { profile: 'trusted-full' },
    });
    const childEnv = Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)) as Record<string, string>;
    childEnv.HOME = home;
    childEnv.DREAMMATE_AUTH_DIR = agent.authDir;
    childEnv.DREAMMATE_MCP_TOKEN = issued.token;
    childEnv.TSX_DISABLE_CACHE = '1';
    delete childEnv.DREAMMATE_ISSUER_TOKEN;

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', 'tsx', ENTRY, 'mcp', '--agent', agent.base, '--mcp-config', 'none'],
      env: childEnv,
      stderr: 'pipe',
    });
    const client = new Client({ name: 'auth-cli-stdio-test', version: '1.0.0' }, { capabilities: {} });
    try {
      await client.connect(transport);
      const listed = await client.listTools();
      assert.ok(listed.tools.some(tool => tool.name === 'dreammate_list_services'));
      const result = await client.callTool({ name: 'dreammate_list_services', arguments: {} });
      assert.notEqual(result.isError, true, 'DREAMMATE_MCP_TOKEN 应自动透传到 strict :36908');
    } finally { await client.close(); }
  } finally {
    await agent.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('resolveAutoAuthToken：env → cli.token 缓存 → 首次静默申请 local-cli dmc_ 并 0600 落盘', async () => {
  const env = await startControl();
  try {
    // env 优先。
    assert.equal(await resolveAutoAuthToken({ authDir: env.authDir, env: { DREAMMATE_MCP_TOKEN: 'dmc_env_override' } }), 'dmc_env_override');

    // 无缓存但本机有 dmi_ + :36910 可达 → 静默申请 clientId=local-cli 的 dmc_。
    const token = await resolveAutoAuthToken({ authDir: env.authDir, controlUrl: env.base, env: {} });
    assert.ok(token && token.startsWith('dmc_'));
    const tokenFile = path.join(env.authDir, 'clients', 'cli.token');
    assert.equal(fs.readFileSync(tokenFile, 'utf8').trim(), token);
    assert.equal(fs.statSync(tokenFile).mode & 0o777, 0o600);
    const record = env.store.listTokens({ tokenType: 'client', clientId: 'local-cli' })[0]!;
    assert.equal(record.claims.clientId, 'local-cli');
    assert.equal(record.scope.profile, 'trusted-full');
    assert.equal(env.store.verifyDataToken(token).ok, true);

    // 第二次走缓存，不重复签发。
    const again = await resolveAutoAuthToken({ authDir: env.authDir, controlUrl: env.base, env: {} });
    assert.equal(again, token);
    assert.equal(env.store.listTokens({ tokenType: 'client', clientId: 'local-cli' }).length, 1);

    // 无 dmi_ 且控制面不可达：静默返回 undefined，不抛错。
    const missing = await resolveAutoAuthToken({ authDir: fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-missing-')), controlUrl: 'http://127.0.0.1:1', env: {}, timeoutMs: 200 });
    assert.equal(missing, undefined);
  } finally { await env.close(); }
});

test('daemon 启动接线：:36908 与 :36910 共享同一个 AuthStore，默认 audit 且 enforceTokenAuth 开启', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-auth-cli-daemon-'));
  const authDir = path.join(dir, 'auth');
  const started = await startDreammateNodeDaemon({
    host: '127.0.0.1', port: 0, authDir,
    accessControlPort: 0, accessControlHost: '127.0.0.1',
    accessStatePath: path.join(dir, 'access.json'), accessTokenPath: path.join(dir, 'access.token'),
    rediscover: false,
  });
  try {
    assert.equal(getAgentAuthStore(started.server), started.authStore, ':36908 与控制面必须共享同一个 AuthStore');
    assert.equal(getAccessControlAuthStore(started.access.server), started.authStore);
    assert.equal(started.authStore.getMode(), 'audit', '升级默认 audit 灰度模式');
    assert.ok(fs.existsSync(path.join(authDir, 'issuer.token')), '首次启动自举 dmi_');
    assert.equal((fs.statSync(path.join(authDir, 'issuer.token')).mode & 0o777), 0o600);

    const agentBase = `http://127.0.0.1:${started.port}`;
    // audit 混合模式：未持证旧请求暂放行。
    assert.equal((await fetch(`${agentBase}/services`)).status, 200);

    started.authStore.setMode('strict');
    const missing = await fetch(`${agentBase}/services`);
    assert.equal(missing.status, 401);
    assert.equal((await missing.json() as { error_code: string }).error_code, 'TOKEN_MISSING');

    const issued = started.authStore.issueToken({
      tokenType: 'client', claims: { clientId: 'local-cli', clientKind: 'local-cli', issuer: 'test' },
      scope: { profile: 'trusted-full' },
    });
    assert.equal((await fetch(`${agentBase}/services`, { headers: { authorization: `Bearer ${issued.token}` } })).status, 200);
  } finally {
    started.registry.stop();
    await started.access.close();
    await new Promise<void>(resolve => { started.server.close(() => resolve()); started.server.closeAllConnections(); });
    await started.mcpSources.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
