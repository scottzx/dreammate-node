import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, request as httpRequest } from 'node:http';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';
import {
  DEFAULT_SLIM_CONFIG,
  apply,
  inject,
  isProxiedRemoteMuxPath,
  loadWsModule,
  matchSlimHttpRoute,
  name,
  rewriteFollowOpenPayload,
  slimCommandsListResponse,
  slimFollowFrame,
  slimSessionEvent,
  slimSessionListResponse,
  transformMuxFrame,
  unwrapProxiedPath,
} from '../yima-shared-loopback.mjs';

// Stripped tool arguments must stay a non-JSON scalar so the UI card falls back
// to the localized tool title instead of rendering the raw placeholder as a summary.
const SLIM_ARGS_PLACEHOLDER = '\n';

function assertDshWireEventValid(event) {
  const allowedKeys = new Set(['type', 'seq', 'time', 'data', 'ignorable', 'surfaceOp', 'sourceEventSeqs']);
  for (const key of Object.keys(event)) {
    assert.ok(allowedKeys.has(key), `unexpected envelope key: ${key}`);
  }
  assert.equal(typeof event.type, 'string');
  assert.ok(Number.isSafeInteger(event.seq) && event.seq >= 0);
  if (event.type === 'request/header' && Array.isArray(event.data.header?.tools)) {
    assert.ok(event.data.header.tools.length > 0, 'request/header must omit empty tools');
  }
  if (event.type === 'tool/result' && event.data.error !== undefined) {
    assert.equal(event.data.message?.isError, true, 'tool/result error requires message.isError === true');
  }
}

test('ships the loader contract of the standalone profile adapter', () => {
  assert.equal(name, 'yima-shared-loopback');
  assert.deepEqual(inject, ['connection', 'connection.authentication', 'webServer', 'typertGateway']);
  assert.equal(typeof apply, 'function');
});

test('refuses non-loopback hosts and invalid ports', () => {
  const ctx = {
    connection: { trustedHosts: [], admit: () => ({ peer: { id: 'p1' } }) },
    webServer: { protocol: 'http:', server: { emit() {} } },
    effect: (fn) => fn(),
  };
  assert.throws(() => apply(ctx, { host: '0.0.0.0', port: 3466 }), /loopback address/);
  assert.throws(() => apply(ctx, { host: '127.0.0.1', port: 0 }), /valid port/);
  assert.throws(() => apply(ctx, { host: '127.0.0.1', port: 70000 }), /valid port/);
});

test('rewriteFollowOpenPayload clamps session/follow window without mutating input', () => {
  const original = {
    args: {
      request: {
        address: { kind: 'session', sessionId: 'sess-1' },
        activate: true,
        assistantStream: true,
        maxMessages: 500,
        turnWindow: { minMessages: 50, minTurns: 2 },
      },
    },
  };
  const next = rewriteFollowOpenPayload(original, DEFAULT_SLIM_CONFIG);
  assert.deepEqual(Object.keys(next), ['args']);
  assert.equal(next.args.request.maxMessages, 200);
  assert.deepEqual(next.args.request.turnWindow, { minMessages: 50, minTurns: 1 });
  assert.equal(original.args.request.maxMessages, 500);
});

test('slimSessionEvent keeps user/assistant text blocks and trims tool payloads safely', () => {
  const userEv = Object.freeze({
    type: 'user/message',
    seq: 0,
    time: 1000,
    surfaceOp: 'append',
    data: Object.freeze({ role: 'user', id: 'u1', content: [{ type: 'text', text: 'hello' }] }),
  });
  assert.equal(slimSessionEvent(userEv), userEv);

  const assistantEv = Object.freeze({
    type: 'assistant/message',
    seq: 1,
    time: 1001,
    surfaceOp: 'append',
    data: Object.freeze({
      turn: 1,
      step: 1,
      message: Object.freeze({
        role: 'assistant',
        id: 'a1',
        content: [
          { type: 'reasoning', text: 'step by step' },
          { type: 'text', text: 'final answer' },
          { type: 'tool-call', id: 'c1', name: 'bash', arguments: '{"cmd":"cat big"}' },
        ],
      }),
      stream: [{ type: 'chunk', text: 'x'.repeat(20_000) }],
    }),
  });
  const slimAssistant = slimSessionEvent(assistantEv);
  assertDshWireEventValid(slimAssistant);
  assert.deepEqual(slimAssistant.data.stream, []);
  assert.equal(slimAssistant.data.message.content[0].text, 'step by step');
  assert.equal(slimAssistant.data.message.content[1].text, 'final answer');
  assert.equal(slimAssistant.data.message.content[2].name, 'bash');
  assert.equal(slimAssistant.data.message.content[2].arguments, SLIM_ARGS_PLACEHOLDER);

  const attemptEv = {
    type: 'assistant/attempt',
    seq: 11,
    time: 1001,
    data: { turn: 1, step: 1, stream: [{ type: 'chunk', payload: 'x'.repeat(50_000) }] },
  };
  const slimAttempt = slimSessionEvent(attemptEv);
  assert.deepEqual(slimAttempt.data.stream, []);

  const acpAssistantEv = {
    type: 'assistant/message',
    seq: 12,
    time: 1001,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      stream: [{ type: 'chunk', time: 1 }],
      message: {
        role: 'assistant',
        id: 'a2',
        content: [
          { type: 'text', text: 'visible reply' },
          {
            type: 'text',
            text: '',
            acpTool: {
              turn: 1,
              step: 1,
              tool: {
                toolCallId: 'call_1',
                name: 'Edit',
                title: 'Edit foo.js',
                status: 'completed',
                rawInput: { huge: 'x'.repeat(30_000) },
                rawOutput: { out: 'y'.repeat(30_000) },
                content: [{ type: 'text', text: 'z'.repeat(30_000) }],
              },
            },
          },
        ],
      },
    },
  };
  const slimAcp = slimSessionEvent(acpAssistantEv);
  assert.deepEqual(slimAcp.data.stream, []);
  assert.equal(slimAcp.data.message.content[0].text, 'visible reply');
  assert.equal(slimAcp.data.message.content[1].acpTool.tool.name, 'Edit');
  assert.equal(slimAcp.data.message.content[1].acpTool.tool.title, 'Edit foo.js');
  assert.deepEqual(slimAcp.data.message.content[1].acpTool.tool.rawInput, {});
  assert.deepEqual(slimAcp.data.message.content[1].acpTool.tool.rawOutput, {});
  assert.deepEqual(slimAcp.data.message.content[1].acpTool.tool.content, []);

  const callEv = {
    type: 'tool/call',
    seq: 2,
    time: 1002,
    data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: '{"cmd":"' + 'a'.repeat(5000) + '"}' },
  };
  const slimCall = slimSessionEvent(callEv);
  assertDshWireEventValid(slimCall);
  assert.equal(slimCall.data.name, 'bash');
  assert.equal(slimCall.data.arguments, SLIM_ARGS_PLACEHOLDER);

  const resultEv = {
    type: 'tool/result',
    seq: 3,
    time: 1003,
    surfaceOp: 'append',
    data: {
      turn: 1,
      step: 1,
      message: {
        role: 'tool',
        toolCallId: 'c1',
        source: { callId: 'c1' },
        isError: false,
        content: [{ type: 'text', text: 'y'.repeat(50_000) }],
      },
      meta: { lines: ['a', 'b'] },
    },
  };
  const slimResult = slimSessionEvent(resultEv);
  assertDshWireEventValid(slimResult);
  assert.deepEqual(slimResult.data.message.content, []);
  assert.equal(Object.hasOwn(slimResult.data, 'meta'), false);

  const errorResultEv = {
    type: 'tool/result',
    seq: 4,
    time: 1004,
    surfaceOp: 'append',
    data: {
      error: { code: 'ERR', message: 'failed' },
      message: {
        role: 'tool',
        source: { callId: 'c2' },
        isError: true,
        content: [{ type: 'text', text: 'boom: ' + 'z'.repeat(400) }],
      },
    },
  };
  const slimError = slimSessionEvent(errorResultEv);
  assertDshWireEventValid(slimError);
  assert.equal(slimError.data.message.isError, true);
  assert.ok(slimError.data.message.content[0].text.length <= 241);

  const headerEv = {
    type: 'request/header',
    seq: 5,
    time: 1005,
    data: { header: { config: {}, tools: [{ name: 'bash' }] } },
  };
  const slimHeader = slimSessionEvent(headerEv);
  assertDshWireEventValid(slimHeader);
  assert.equal(Object.hasOwn(slimHeader.data.header, 'tools'), false);
});

test('stripped tool arguments keep the tool name readable on the UI card', () => {
  // The DSH card builds its text from the first line of the raw arguments. A
  // literal '{}' parses as an empty object and the row then renders "{}" in
  // place of the tool title, which is exactly the regression this guards.
  const call = {
    type: 'tool/call',
    seq: 1,
    time: 1000,
    data: { turn: 1, step: 1, callId: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'ls -la' }) },
  };
  const slim = slimSessionEvent(call);
  assert.equal(slim.data.name, 'bash');
  assert.equal(slim.data.arguments, SLIM_ARGS_PLACEHOLDER);
  // A single newline splits to an empty first line, so the card falls back to
  // the localized title instead of printing the placeholder itself.
  assert.equal(slim.data.arguments.split('\n')[0], '');
  // The placeholder must never parse as JSON: '{}' would.
  assert.equal((() => { try { JSON.parse(slim.data.arguments); return true } catch { return false } })(), false);

  // Re-slimming an already stripped event must be a no-op (idempotent).
  const again = slimSessionEvent(slim);
  assert.equal(again.data.arguments, SLIM_ARGS_PLACEHOLDER);

  // The paired assistant block carries the same value, so the session format
  // check that compares them cannot reject the pair.
  const assistant = {
    type: 'assistant/message',
    seq: 2,
    time: 1001,
    data: {
      turn: 1,
      step: 1,
      message: { role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'bash', arguments: JSON.stringify({ command: 'ls -la' }) }] },
      stream: [],
    },
  };
  const slimAssistant = slimSessionEvent(assistant);
  assert.equal(slimAssistant.data.message.content[0].arguments, slim.data.arguments);
});

test('gentle slimming preserves task, plan, todo, and goal tool content', () => {
  const taskCall = {
    type: 'event',
    event: {
      type: 'tool/call', seq: 1, time: 1,
      data: { turn: 1, step: 1, callId: 'plan-1', name: 'exit_plan_mode', arguments: '{"plan":"1. 修复登录\\n2. 补测试"}' },
    },
  };
  const taskResult = {
    type: 'event',
    event: {
      type: 'tool/result', seq: 2, time: 2, surfaceOp: 'append',
      data: { message: { role: 'tool', source: { callId: 'plan-1' }, isError: false, content: [{ type: 'text', text: '计划已确认，共 2 步' }] }, meta: { accepted: true } },
    },
  };
  const bashCall = {
    type: 'event',
    event: { type: 'tool/call', seq: 3, time: 3, data: { turn: 1, step: 2, callId: 'bash-1', name: 'bash', arguments: '{"cmd":"' + 'x'.repeat(5000) + '"}' } },
  };
  const bashResult = {
    type: 'event',
    event: { type: 'tool/result', seq: 4, time: 4, surfaceOp: 'append', data: { message: { role: 'tool', source: { callId: 'bash-1' }, isError: false, content: [{ type: 'text', text: 'y'.repeat(5000) }] } } },
  };
  const frame = { type: 'snapshot', records: [taskCall, taskResult, bashCall, bashResult] };
  const slimmed = slimFollowFrame(frame);
  assert.equal(slimmed.records[0], taskCall);
  assert.equal(slimmed.records[1], taskResult);
  assert.equal(slimmed.records[2].event.data.arguments, SLIM_ARGS_PLACEHOLDER);
  assert.deepEqual(slimmed.records[3].event.data.message.content, []);
});

test('slimFollowFrame keeps live text deltas and trims tool argument deltas', () => {
  const textDelta = {
    type: 'assistant-stream',
    frame: { revision: 1, type: 'chunk', chunk: { type: 'text-delta', index: 0, text: 'hi' } },
  };
  assert.equal(slimFollowFrame(textDelta), textDelta);

  const toolDelta = {
    type: 'assistant-stream',
    frame: {
      revision: 2,
      type: 'chunk',
      chunk: { type: 'tool-call-delta', index: 1, id: 'c1', name: 'edit_file', argumentsDelta: 'large payload' },
    },
  };
  const slimmed = slimFollowFrame(toolDelta);
  assert.equal(slimmed.frame.chunk.name, 'edit_file');
  assert.equal(slimmed.frame.chunk.argumentsDelta, '');
});

test('slimSessionListResponse drops the configured projection values and keeps the rest', () => {
  const body = {
    type: 'server-response',
    rpcId: 'rpc-1',
    result: {
      ok: true,
      value: {
        items: [
          {
            sessionId: 'session-1',
            updatedAt: 1,
            cwd: '/tmp/one',
            projections: {
              kind: 'cached',
              asOfSeq: 3,
              values: {
                title: 'kept title',
                tokenUsage: { uncachedInputTokens: 123456 },
                workingDirectory: '/tmp/one',
                modelSelection: { lastUsed: { provider: 'magpie', model: 'group/daily-choice' } },
                permissions: { currentValue: 'workspace-write' },
              },
            },
          },
        ],
      },
    },
  };

  const { body: slimmed, changed } = slimSessionListResponse(body);
  assert.equal(changed, true);
  const values = slimmed.result.value.items[0].projections.values;
  assert.equal(values.title, 'kept title');
  assert.equal(values.permissions.currentValue, 'workspace-write');
  assert.equal(Object.hasOwn(values, 'tokenUsage'), false);
  assert.equal(Object.hasOwn(values, 'workingDirectory'), false);
  assert.equal(Object.hasOwn(values, 'modelSelection'), false);
  assert.equal(slimmed.result.value.items[0].sessionId, 'session-1');
  // The original payload stays untouched.
  assert.equal(body.result.value.items[0].projections.values.tokenUsage.uncachedInputTokens, 123456);

  const untouched = slimSessionListResponse({ result: { ok: true, value: { items: [] } } });
  assert.equal(untouched.changed, false);
});

test('slimCommandsListResponse trims prose but keeps command identity', () => {
  const body = {
    type: 'server-response',
    rpcId: 'rpc-1',
    result: {
      ok: true,
      value: [
        {
          definitionId: '@deepseek-ai/dsh-command-compact',
          name: 'compact',
          description: 'x'.repeat(500),
          input: { hint: 'y'.repeat(500), attachments: false },
        },
      ],
    },
  };

  const { body: slimmed, changed } = slimCommandsListResponse(body);
  assert.equal(changed, true);
  const entry = slimmed.result.value[0];
  assert.equal(entry.name, 'compact');
  assert.equal(entry.definitionId, '@deepseek-ai/dsh-command-compact');
  assert.equal(entry.description.length, DEFAULT_SLIM_CONFIG.maxCommandDescriptionChars + 1);
  assert.equal(entry.input.hint.length, DEFAULT_SLIM_CONFIG.maxCommandHintChars + 1);
  assert.equal(entry.input.attachments, false);
});

function requestRaw(port, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: pathname,
      method,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on('error', reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}

test('apply slims the list routes, serves brotli and caches the command table', async (t) => {
  const upstreamServer = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/api/session/list') {
        const body = Buffer.from(JSON.stringify({
          type: 'server-response',
          rpcId: 'rpc-1',
          result: {
            ok: true,
            value: {
              items: [
                {
                  sessionId: 'session-1',
                  cwd: '/tmp/one',
                  projections: {
                    kind: 'cached',
                    asOfSeq: 1,
                    values: {
                      title: 'kept title',
                      tokenUsage: { uncachedInputTokens: 123456 },
                      workingDirectory: '/tmp/one',
                      permissions: { currentValue: 'workspace-write', note: 'n'.repeat(600) },
                    },
                  },
                },
              ],
            },
          },
        }), 'utf8');
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) });
        res.end(body);
        return;
      }
      if (req.url === '/api/commands/list') {
        upstreamHits.commands += 1;
        const body = Buffer.from(JSON.stringify({
          type: 'server-response',
          rpcId: 'rpc-1',
          result: {
            ok: true,
            value: Array.from({ length: 5 }, (_, index) => ({
              definitionId: `d${index}`,
              name: `command-${index}`,
              description: 'z'.repeat(400),
            })),
          },
        }), 'utf8');
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) });
        res.end(body);
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  const upstreamHits = { commands: 0 };
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));

  const ctx = {
    logger: { info() {}, warn() {} },
    connection: {
      trustedHosts: [],
      admit() {
        return { peer: { id: 'p1', ctx: { effect: () => () => {} } } };
      },
    },
    webServer: { protocol: 'http:', server: upstreamServer },
    typertGateway: {},
    effect: (fn) => fn(),
  };

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const dispose = await apply(ctx, { host: '127.0.0.1', port, logStats: false });
  try {
    const listRes = await requestRaw(port, '/api/session/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
      body: '{"type":"client-request","rpcId":"1","method":"session/list","payload":{"args":{"_request":{}}}}',
    });
    assert.equal(listRes.headers['content-encoding'], 'br');
    const listJson = JSON.parse(brotliDecompressSync(listRes.body).toString('utf8'));
    const values = listJson.result.value.items[0].projections.values;
    assert.equal(values.title, 'kept title');
    assert.equal(Object.hasOwn(values, 'tokenUsage'), false);
    assert.equal(Object.hasOwn(values, 'workingDirectory'), false);

    const commandBody = '{"type":"client-request","rpcId":"1","method":"commands/list","payload":{"args":{"agentId":"session-1"}}}';
    const commandHeaders = { 'content-type': 'application/json', 'accept-encoding': 'gzip' };
    const first = await requestRaw(port, '/api/commands/list', { method: 'POST', headers: commandHeaders, body: commandBody });
    const firstBody = gunzipSync(first.body).toString('utf8');
    assert.equal(first.headers['content-encoding'], 'gzip');
    assert.equal(JSON.parse(firstBody).result.value[0].description.length, 201);
    assert.equal(upstreamHits.commands, 1);

    // A repeated identical pull inside the cache window costs no upstream work.
    const second = await requestRaw(port, '/api/commands/list', { method: 'POST', headers: commandHeaders, body: commandBody });
    const secondBody = gunzipSync(second.body).toString('utf8');
    assert.equal(secondBody, firstBody);
    assert.equal(upstreamHits.commands, 1);
  } finally {
    await dispose();
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
});

test('apply slims /api/remote.mux WS and /api/session/page HTTP, and respects slim: false', async (t) => {
  const wsMod = await loadWsModule();
  if (!wsMod) {
    t.skip('ws module unavailable in this environment');
    return;
  }
  const { WebSocket } = wsMod;

  const upstreamServer = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/session/page') {
      const body = Buffer.from(JSON.stringify({
        type: 'server-response',
        rpcId: 'rpc-1',
        result: {
          ok: true,
          value: {
            cursor: 1,
            hasMore: false,
            records: [
              { type: 'event', event: { type: 'tool/call', seq: 0, time: 1, data: { callId: 'c1', name: 'bash', arguments: '{"cmd":"' + 'x'.repeat(5000) + '"}' } } },
              { type: 'event', event: { type: 'tool/result', seq: 1, time: 2, surfaceOp: 'append', data: { message: { role: 'tool', source: { callId: 'c1' }, content: [{ type: 'text', text: 'y'.repeat(10_000) }] }, meta: { lines: ['a'] } } } },
            ],
          },
        },
      }), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) });
      res.end(body);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));

  let capturedOpen = null;
  const ctx = {
    logger: { info() {}, warn() {} },
    connection: {
      trustedHosts: [],
      admit(req) {
        if (req.headers['x-reject']) return { rejection: 401 };
        return {
          peer: { id: 'p1', ctx: { effect: () => () => {} } },
        };
      },
    },
    webServer: { protocol: 'http:', server: upstreamServer },
    typertGateway: {
      wireStream: {
        async open(endpoint, payload) {
          capturedOpen = { endpoint, payload };
          return (async function* () {
            yield {
              type: 'snapshot',
              cursor: 2,
              hasMore: true,
              records: [
                { type: 'event', event: { type: 'user/message', seq: 0, time: 1, surfaceOp: 'append', data: { role: 'user', content: [{ type: 'text', text: 'hello' }] } } },
                { type: 'event', event: { type: 'tool/call', seq: 1, time: 2, data: { callId: 'c1', name: 'read_file', arguments: '{"path":"/a","junk":"' + 'z'.repeat(4000) + '"}' } } },
                { type: 'event', event: { type: 'tool/result', seq: 2, time: 3, surfaceOp: 'append', data: { message: { role: 'tool', source: { callId: 'c1' }, content: [{ type: 'text', text: 'huge'.repeat(5000) }] }, meta: { lines: ['l1'] } } } },
              ],
            };
          })();
        },
        failure(err) {
          return { code: 'gateway/internal', message: String(err), details: {} };
        },
      },
    },
    effect: (fn) => fn(),
  };

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const dispose = await apply(ctx, { host: '127.0.0.1', port, logStats: false });
  try {
    assert.ok(ctx.connection.trustedHosts.includes(`127.0.0.1:${port}`));

    const pageRes = await fetch(`http://127.0.0.1:${port}/api/session/page`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      body: '{}',
    });
    const pageJson = await pageRes.json();
    assert.equal(pageJson.result.value.records[0].event.data.arguments, SLIM_ARGS_PLACEHOLDER);
    assert.deepEqual(pageJson.result.value.records[1].event.data.message.content, []);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/remote.mux`, { perMessageDeflate: true });
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });
    const frames = [];
    const done = new Promise((resolve) => {
      ws.on('message', (data) => {
        const parsed = JSON.parse(data.toString('utf8'));
        frames.push(parsed);
        if (parsed.type === 'end') resolve();
      });
    });
    ws.send(JSON.stringify({
      type: 'open',
      streamId: 's1',
      endpoint: 'session/follow',
      payload: {
        args: {
          request: {
            address: { kind: 'session', sessionId: 'sess-1' },
            maxMessages: 500,
            turnWindow: { minMessages: 50, minTurns: 2 },
          },
        },
      },
    }));
    await done;
    ws.close();

    assert.equal(capturedOpen.payload.args.request.maxMessages, 200);
    assert.deepEqual(capturedOpen.payload.args.request.turnWindow, { minMessages: 50, minTurns: 1 });
    const snap = frames[0].value;
    assert.equal(snap.records[0].event.data.content[0].text, 'hello');
    assert.equal(snap.records[1].event.data.name, 'read_file');
    assert.equal(snap.records[1].event.data.arguments, SLIM_ARGS_PLACEHOLDER);
    assert.deepEqual(snap.records[2].event.data.message.content, []);
    assert.equal(Object.hasOwn(snap.records[2].event.data, 'meta'), false);
  } finally {
    await dispose();
  }
  assert.equal(ctx.connection.trustedHosts.includes(`127.0.0.1:${port}`), false);

  const probe2 = createServer();
  await new Promise((resolve) => probe2.listen(0, '127.0.0.1', resolve));
  const port2 = probe2.address().port;
  await new Promise((resolve) => probe2.close(resolve));

  const disposePlain = await apply(ctx, { host: '127.0.0.1', port: port2, slim: false });
  try {
    const rawPage = await fetch(`http://127.0.0.1:${port2}/api/session/page`, { method: 'POST', body: '{}' });
    const rawJson = await rawPage.json();
    assert.ok(rawJson.result.value.records[0].event.data.arguments.length > 4000);
    assert.equal(rawJson.result.value.records[1].event.data.message.content[0].text.length, 10_000);
  } finally {
    await disposePlain();
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
});

test('loopback cache isolates encodings, enforces admit auth, bumps upstream keepAliveTimeout, and handles asset ETag/no-store', async () => {
  const hits = { commands: 0, immutableAsset: 0, noStoreAsset: 0 };
  const upstreamServer = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url === '/api/commands/list') {
        hits.commands += 1;
        const body = Buffer.from(JSON.stringify({
          type: 'server-response',
          rpcId: 'rpc-1',
          result: {
            ok: true,
            value: Array.from({ length: 4 }, (_, i) => ({
              definitionId: `d${i}`,
              name: `cmd-${i}`,
              description: 'a'.repeat(400),
            })),
          },
        }), 'utf8');
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(body.length) });
        res.end(body);
        return;
      }
      if (req.url === '/assets/app-123.js') {
        hits.immutableAsset += 1;
        const body = Buffer.from(`console.log(${JSON.stringify('x'.repeat(2000))});`, 'utf8');
        res.writeHead(200, {
          'content-type': 'application/javascript',
          'cache-control': 'no-cache',
          etag: 'W/"abc123"',
          'content-length': String(body.length),
        });
        res.end(body);
        return;
      }
      if (req.url === '/plugins/live/client.js') {
        hits.noStoreAsset += 1;
        const body = Buffer.from(`window.__v=${hits.noStoreAsset};${'y'.repeat(1000)}`, 'utf8');
        res.writeHead(200, {
          'content-type': 'application/javascript',
          'cache-control': 'no-store',
          'content-length': String(body.length),
        });
        res.end(body);
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const initialKeepAlive = upstreamServer.keepAliveTimeout;

  const ctx = {
    logger: { info() {}, warn() {} },
    connection: {
      trustedHosts: [],
      admit(req) {
        if (req.headers.cookie !== 'dsh-auth=ok') return { rejection: 401 };
        return { peer: { id: 'p1', ctx: { effect: () => () => {} } } };
      },
    },
    webServer: { protocol: 'http:', server: upstreamServer },
    typertGateway: {},
    effect: (fn) => fn(),
  };

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const dispose = await apply(ctx, { host: '127.0.0.1', port, logStats: false });
  try {
    // Shared upstream keepAliveTimeout is raised above Node's 5s default.
    assert.ok(upstreamServer.keepAliveTimeout >= 65_000);

    const cmdBody = '{"type":"client-request","rpcId":"1","method":"commands/list","payload":{"args":{}}}';
    // Prime cache with gzip (authenticated).
    const gzRes = await requestRaw(port, '/api/commands/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip', cookie: 'dsh-auth=ok' },
      body: cmdBody,
    });
    assert.equal(gzRes.status, 200);
    assert.equal(gzRes.headers['content-encoding'], 'gzip');
    assert.match(String(gzRes.headers.vary ?? ''), /Accept-Encoding/i);
    assert.equal(hits.commands, 1);

    // Unauthenticated caller must NOT receive the cached response.
    const unauthRes = await requestRaw(port, '/api/commands/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'gzip' },
      body: cmdBody,
    });
    assert.equal(unauthRes.status, 401);
    assert.equal(hits.commands, 1);

    // A brotli client must not receive the cached gzip entry.
    const brRes = await requestRaw(port, '/api/commands/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'br', cookie: 'dsh-auth=ok' },
      body: cmdBody,
    });
    assert.equal(brRes.status, 200);
    assert.equal(brRes.headers['content-encoding'], 'br');
    const brJson = JSON.parse(brotliDecompressSync(brRes.body).toString('utf8'));
    assert.equal(brJson.result.value[0].description.length, 201);
    assert.equal(hits.commands, 2);

    // Asset brotli caching + ETag 304 fast-path.
    const asset1 = await requestRaw(port, '/assets/app-123.js', { headers: { 'accept-encoding': 'br' } });
    assert.equal(asset1.status, 200);
    assert.equal(asset1.headers['content-encoding'], 'br');
    assert.equal(hits.immutableAsset, 1);
    const asset304 = await requestRaw(port, '/assets/app-123.js', {
      headers: { 'accept-encoding': 'br', 'if-none-match': 'W/"abc123"' },
    });
    assert.equal(asset304.status, 304);
    assert.equal(hits.immutableAsset, 1);

    // Cache-Control: no-store assets must never be served stale from memory.
    const live1 = await requestRaw(port, '/plugins/live/client.js', { headers: { 'accept-encoding': 'br' } });
    const live2 = await requestRaw(port, '/plugins/live/client.js', { headers: { 'accept-encoding': 'br' } });
    assert.equal(hits.noStoreAsset, 2);
    assert.notEqual(
      brotliDecompressSync(live1.body).toString('utf8'),
      brotliDecompressSync(live2.body).toString('utf8'),
    );
  } finally {
    await dispose();
    assert.equal(upstreamServer.keepAliveTimeout, initialKeepAlive);
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
});

test('formats IPv6 loopback authority with brackets in trustedHosts', async (t) => {
  const upstreamServer = createServer((_req, res) => { res.end('ok'); });
  try {
    await new Promise((resolve, reject) => {
      upstreamServer.once('error', reject);
      upstreamServer.listen(0, '::1', resolve);
    });
  } catch {
    t.skip('IPv6 loopback unavailable in this environment');
    return;
  }
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '::1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const ctx = {
    logger: { info() {}, warn() {} },
    connection: { trustedHosts: [], admit: () => ({ peer: { id: 'p1' } }) },
    webServer: { protocol: 'http:', server: upstreamServer },
    typertGateway: {},
    effect: (fn) => fn(),
  };

  const dispose = await apply(ctx, { host: '::1', port, logStats: false });
  try {
    assert.ok(ctx.connection.trustedHosts.includes(`[::1]:${port}`));
  } finally {
    await dispose();
    assert.equal(ctx.connection.trustedHosts.includes(`[::1]:${port}`), false);
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
});

test('recognizes Host Switcher proxied paths for unified HTTP and WS slimming', () => {
  assert.equal(unwrapProxiedPath('/api/session/page'), '/api/session/page');
  assert.equal(unwrapProxiedPath('/__dreammate/proxy/iclaw-1/api/session/page'), '/api/session/page');
  assert.equal(unwrapProxiedPath('/__dreammate/proxy/windows/api/commands/list'), '/api/commands/list');

  assert.equal(matchSlimHttpRoute('/api/session/page')?.transform, 'rpcRecords');
  assert.equal(matchSlimHttpRoute('/__dreammate/proxy/iclaw-1/api/session/page')?.transform, 'rpcRecords');
  assert.equal(matchSlimHttpRoute('/__dreammate/proxy/windows/api/session/list')?.transform, 'sessionList');
  assert.equal(matchSlimHttpRoute('/__dreammate/proxy/windows/api/commands/list')?.transform, 'commandList');
  assert.equal(matchSlimHttpRoute('/__dreammate/proxy/windows/api/other'), undefined);

  assert.equal(isProxiedRemoteMuxPath('/api/remote.mux'), false);
  assert.equal(isProxiedRemoteMuxPath('/__dreammate/proxy/iclaw-1/api/remote.mux'), true);
  assert.equal(isProxiedRemoteMuxPath('/__dreammate/proxy/iclaw-1/sidebar/ws/terminal'), false);
});

test('applies unified HTTP slimming and per-device cache isolation to Host Switcher proxied routes', async () => {
  const hits = { localCmd: 0, remoteCmd: 0, remotePage: 0 };
  const upstreamServer = createServer((req, res) => {
    if (req.url === '/api/commands/list' && req.method === 'POST') {
      hits.localCmd += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: { ok: true, value: [{ name: 'local-only', description: 'L'.repeat(400) }] } }));
      return;
    }
    if (req.url === '/__dreammate/proxy/iclaw/api/commands/list' && req.method === 'POST') {
      hits.remoteCmd += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: { ok: true, value: [{ name: 'iclaw-only', description: 'R'.repeat(400) }] } }));
      return;
    }
    if (req.url === '/__dreammate/proxy/iclaw/api/session/page' && req.method === 'POST') {
      hits.remotePage += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        result: {
          ok: true,
          value: {
            records: [
              {
                type: 'event',
                seq: 0,
                event: {
                  type: 'user/message',
                  seq: 0,
                  time: 999,
                  data: { role: 'user', id: 'u1', content: [{ type: 'text', text: 'kept '.repeat(150) }] },
                },
              },
              {
                type: 'event',
                seq: 1,
                event: {
                  type: 'tool/result',
                  seq: 1,
                  time: 1000,
                  data: {
                    turn: 1,
                    step: 1,
                    message: { role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'x'.repeat(20_000) }] },
                    meta: { big: 'drop-me' },
                  },
                },
              },
            ],
          },
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));

  const ctx = {
    logger: { info() {}, warn() {} },
    connection: {
      trustedHosts: [],
      admit: () => ({ peer: { id: 'p1', ctx: { effect: () => () => {} } } }),
    },
    webServer: { protocol: 'http:', server: upstreamServer },
    typertGateway: {},
    effect: (fn) => fn(),
  };

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const dispose = await apply(ctx, { host: '127.0.0.1', port, logStats: false });
  try {
    // 1. Proxied /api/session/page is slimmed and brotli-compressed identically to local.
    const pageRes = await requestRaw(port, '/__dreammate/proxy/iclaw/api/session/page', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
      body: '{}',
    });
    assert.equal(pageRes.status, 200);
    assert.equal(pageRes.headers['content-encoding'], 'br');
    const pageJson = JSON.parse(brotliDecompressSync(pageRes.body).toString('utf8'));
    assert.equal(pageJson.result.value.records[0].event.data.content[0].text, 'kept '.repeat(150));
    assert.deepEqual(pageJson.result.value.records[1].event.data.message.content, []);
    assert.equal(Object.hasOwn(pageJson.result.value.records[1].event.data, 'meta'), false);
    assert.equal(hits.remotePage, 1);

    // 2. Proxied /api/commands/list is slimmed and cached independently of the local Host.
    const cmdBody = '{"type":"client-request","rpcId":"1","method":"commands/list","payload":{"args":{}}}';
    const localCmd = await requestRaw(port, '/api/commands/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
      body: cmdBody,
    });
    const remoteCmd = await requestRaw(port, '/__dreammate/proxy/iclaw/api/commands/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
      body: cmdBody,
    });
    const remoteCmd2 = await requestRaw(port, '/__dreammate/proxy/iclaw/api/commands/list', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'accept-encoding': 'br' },
      body: cmdBody,
    });
    const decode = (res) => JSON.parse(
      (res.headers['content-encoding'] === 'br' ? brotliDecompressSync(res.body) : res.body).toString('utf8'),
    );
    const localParsed = decode(localCmd);
    const remoteParsed = decode(remoteCmd);
    assert.equal(localParsed.result.value[0].name, 'local-only');
    assert.equal(remoteParsed.result.value[0].name, 'iclaw-only');
    assert.equal(remoteParsed.result.value[0].description.length, 201);
    assert.equal(remoteCmd2.status, 200);
    assert.equal(hits.localCmd, 1);
    assert.equal(hits.remoteCmd, 1);
  } finally {
    await dispose();
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
});

test('applies unified WS mux slimming and history window to Host Switcher proxied /api/remote.mux', async (t) => {
  const wsMod = await loadWsModule();
  if (!wsMod) {
    t.skip('ws module unavailable in this environment');
    return;
  }
  const { WebSocket, WebSocketServer } = wsMod;
  const upstreamWss = new WebSocketServer({ noServer: true });
  const receivedOpens = [];
  const upstreamServer = createServer((_req, res) => { res.writeHead(404); res.end(); });
  upstreamServer.on('upgrade', (req, socket, head) => {
    if (req.url !== '/__dreammate/proxy/iclaw/api/remote.mux') {
      socket.destroy();
      return;
    }
    upstreamWss.handleUpgrade(req, socket, head, (ws) => {
      ws.on('message', (data) => {
        const msg = JSON.parse(data.toString('utf8'));
        if (msg.type === 'open') {
          receivedOpens.push(msg);
          if (msg.endpoint === 'session/follow') {
            ws.send(JSON.stringify({
              type: 'item',
              streamId: msg.streamId,
              value: {
                type: 'snapshot',
                records: [
                  {
                    type: 'event',
                    seq: 1,
                    event: {
                      type: 'tool/result',
                      seq: 1,
                      time: 1000,
                      data: {
                        turn: 1,
                        step: 1,
                        message: { role: 'tool', toolCallId: 't1', isError: false, content: [{ type: 'text', text: 'y'.repeat(10_000) }] },
                        meta: { drop: true },
                      },
                    },
                  },
                ],
              },
            }));
          }
        }
      });
    });
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));

  const ctx = {
    logger: { info() {}, warn() {} },
    connection: {
      trustedHosts: [],
      admit: () => ({ peer: { id: 'p1', ctx: { effect: () => () => {} } } }),
    },
    webServer: { protocol: 'http:', server: upstreamServer },
    typertGateway: {},
    effect: (fn) => fn(),
  };

  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const dispose = await apply(ctx, {
    host: '127.0.0.1',
    port,
    logStats: false,
    slim: { maxMessages: 40, minMessages: 15, minTurns: 1 },
  });
  try {
    const client = new WebSocket(`ws://127.0.0.1:${port}/__dreammate/proxy/iclaw/api/remote.mux`);
    await new Promise((resolve, reject) => {
      client.once('open', resolve);
      client.once('error', reject);
    });
    const reply = new Promise((resolve) => {
      client.once('message', (data) => resolve(JSON.parse(data.toString('utf8'))));
    });
    client.send(JSON.stringify({
      type: 'open',
      streamId: 's1',
      endpoint: 'session/follow',
      payload: {
        args: {
          request: {
            address: { kind: 'session', sessionId: 'sess-1' },
            maxMessages: 500,
            turnWindow: { minMessages: 50, minTurns: 2 },
          },
        },
      },
    }));
    const frame = await reply;
    assert.equal(receivedOpens.length, 1);
    assert.equal(receivedOpens[0].payload.args.request.maxMessages, 40);
    assert.deepEqual(receivedOpens[0].payload.args.request.turnWindow, { minMessages: 15, minTurns: 1 });
    assert.deepEqual(frame.value.records[0].event.data.message.content, []);
    assert.equal(Object.hasOwn(frame.value.records[0].event.data, 'meta'), false);
    client.close();
  } finally {
    await dispose();
    for (const c of upstreamWss.clients) c.terminate();
    await new Promise((resolve) => upstreamWss.close(resolve));
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
});

test('isolates commandList and asset caches by dsh_dreammate_host cookie and passes /orchestrator untouched', async () => {
  const hits = { cmdDesk: 0, cmdSa: 0, assetDesk: 0, assetSa: 0, orch: 0 };
  const targetOf = (req) => String(req.headers.cookie ?? '').includes('mac--superagent') ? 'sa' : 'desk';
  const upstreamServer = createServer((req, res) => {
    const target = targetOf(req);
    if (req.url === '/api/commands/list' && req.method === 'POST') {
      if (target === 'sa') hits.cmdSa += 1; else hits.cmdDesk += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        type: 'result',
        result: { value: [{ name: target === 'sa' ? 'sa-cmd' : 'desk-cmd', description: 'd'.repeat(300) }] },
      }));
      return;
    }
    if (req.url === '/assets/app.js' && req.method === 'GET') {
      if (target === 'sa') hits.assetSa += 1; else hits.assetDesk += 1;
      res.writeHead(200, { 'content-type': 'application/javascript', 'cache-control': 'public, max-age=3600' });
      res.end(target === 'sa' ? 'console.log("superagent-bundle");'.repeat(40) : 'console.log("desk-bundle");'.repeat(40));
      return;
    }
    if (req.url === '/orchestrator/api/state' && req.method === 'GET') {
      hits.orch += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ target, runtime: 'ready', payload: 'x'.repeat(2000) }));
      return;
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise((resolve) => upstreamServer.listen(0, '127.0.0.1', resolve));
  const ctx = {
    logger: { info() {}, warn() {} },
    connection: {
      trustedHosts: [],
      admit: () => ({ peer: { id: 'p1', ctx: { effect: () => () => {} } } }),
    },
    webServer: { protocol: 'http:', server: upstreamServer },
    typertGateway: {},
    effect: (fn) => fn(),
  };
  const probe = createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));

  const dispose = await apply(ctx, { host: '127.0.0.1', port, logStats: false });
  const decode = (res) => (res.headers['content-encoding'] === 'br' ? brotliDecompressSync(res.body) : res.body).toString('utf8');
  try {
    const cmdBody = '{"type":"client-request","rpcId":"1","method":"commands/list","payload":{"args":{}}}';
    const cDesk = JSON.parse(decode(await requestRaw(port, '/api/commands/list', {
      method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'br', cookie: 'dsh_dreammate_host=mac--desk' }, body: cmdBody,
    })));
    const cSa = JSON.parse(decode(await requestRaw(port, '/api/commands/list', {
      method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'br', cookie: 'dsh_dreammate_host=mac--superagent' }, body: cmdBody,
    })));
    const cSaCached = JSON.parse(decode(await requestRaw(port, '/api/commands/list', {
      method: 'POST', headers: { 'content-type': 'application/json', 'accept-encoding': 'br', cookie: 'dsh_dreammate_host=mac--superagent' }, body: cmdBody,
    })));
    assert.equal(cDesk.result.value[0].name, 'desk-cmd');
    assert.equal(cSa.result.value[0].name, 'sa-cmd');
    assert.equal(cSaCached.result.value[0].name, 'sa-cmd');
    assert.equal(hits.cmdDesk, 1);
    assert.equal(hits.cmdSa, 1);

    const aDesk = decode(await requestRaw(port, '/assets/app.js', {
      headers: { 'accept-encoding': 'br', cookie: 'dsh_dreammate_host=mac--desk' },
    }));
    const aSa = decode(await requestRaw(port, '/assets/app.js', {
      headers: { 'accept-encoding': 'br', cookie: 'dsh_dreammate_host=mac--superagent' },
    }));
    assert.match(aDesk, /desk-bundle/);
    assert.match(aSa, /superagent-bundle/);
    assert.equal(hits.assetDesk, 1);
    assert.equal(hits.assetSa, 1);

    const oSa = await requestRaw(port, '/orchestrator/api/state', {
      headers: { 'accept-encoding': 'br', cookie: 'dsh_dreammate_host=mac--superagent' },
    });
    assert.equal(oSa.status, 200);
    assert.equal(oSa.headers['content-encoding'], undefined);
    const orchJson = JSON.parse(oSa.body.toString('utf8'));
    assert.equal(orchJson.target, 'sa');
    assert.equal(orchJson.payload.length, 2000);
    assert.equal(hits.orch, 1);
  } finally {
    await dispose();
    await new Promise((resolve) => upstreamServer.close(resolve));
  }
});
