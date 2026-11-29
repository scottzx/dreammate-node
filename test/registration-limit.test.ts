import assert from 'node:assert/strict';
import test from 'node:test';
import type { AddressInfo } from 'node:net';
import { createAgent } from '../src/server.js';
import { ServiceRegistry } from '../src/registry.js';
import { reportToAgent } from '../src/client.js';

/** 起在临时端口上，测试之间不会抢 36908。 */
async function withAgent<T>(body: (base: string) => Promise<T>): Promise<T> {
  const { server } = createAgent({ registry: new ServiceRegistry() });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await body(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

/** 造一个方法数够多、把报备体撑到指定字节数的 service entry。 */
function bigEntry(id: string, methodCount: number, pad = 400): Record<string, unknown> {
  const methods: Record<string, unknown> = {};
  for (let i = 0; i < methodCount; i++) {
    methods[`m_${i}`] = {
      description: `方法 ${i}`,
      parameters: {
        type: 'object',
        properties: { p: { type: 'string', description: 'x'.repeat(pad) } },
        required: ['p'],
      },
    };
  }
  return {
    id,
    port: 36999,
    execution: 'http',
    reachability: 'localhost',
    lifecycle: { status: 'running' },
    capabilities: [],
    methods,
  };
}

test('限内的报备正常成功', async () => {
  await withAgent(async (base) => {
    const res = await fetch(`${base}/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bigEntry('limit-ok', 5)),
    });
    assert.equal(res.status, 201);
  });
});

test('超限的报备回 413，而不是把连接撕断', async () => {
  await withAgent(async (base) => {
    // 旧实现在这里直接 req.destroy()：客户端只会看到 ECONNRESET，
    // 分不清「报备体太大」和「agent 没运行」。
    const res = await fetch(`${base}/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bigEntry('limit-too-big', 2000)),
    });
    assert.equal(res.status, 413, `期望 413，实际 ${res.status}`);
    const body = await res.json() as { error?: string };
    assert.match(body.error ?? '', /exceeds/i, '413 的错误消息要说清是超限');
  });
});

test('超过 512 KiB 的报备同样回 413（上限本身也够用）', async () => {
  await withAgent(async (base) => {
    const res = await fetch(`${base}/services`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(bigEntry('limit-way-too-big', 8000)),
    });
    assert.equal(res.status, 413, `期望 413，实际 ${res.status}`);
  });
});

test('客户端把「报备体超限」和「agent 未运行」分开报', async () => {
  await withAgent(async (base) => {
    const result = await reportToAgent(bigEntry('limit-client-reason', 2000) as never, { baseUrl: base });
    assert.equal(result.ok, false);
    assert.doesNotMatch(result.reason ?? '', /agent 未运行/);
    assert.match(result.reason ?? '', /413/);
  });
});
