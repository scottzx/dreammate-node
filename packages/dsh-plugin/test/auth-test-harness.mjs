/**
 * WP-4 测试夹具：用真实 TS 源码启动临时 :36910 控制面 + :36908 数据面。
 *
 * dsh-plugin 的测试默认用 `node --test test/*.test.mjs` 跑（没有 `--import tsx`），
 * 这里通过 tsx 的编程式 register 在进程内加载 `src/auth-store.ts` / `src/access-server.ts` /
 * `src/server.ts`，从而实现全链路的真实签发、Scope 过滤与审计断言。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { register } from 'tsx/esm/api';

let loaded;

export async function loadAuthSource() {
  if (loaded) return loaded;
  register();
  const authStore = await import(new URL('../../../src/auth-store.ts', import.meta.url).href);
  const accessServer = await import(new URL('../../../src/access-server.ts', import.meta.url).href);
  const registry = await import(new URL('../../../src/registry.ts', import.meta.url).href);
  const server = await import(new URL('../../../src/server.ts', import.meta.url).href);
  const authPolicy = await import(new URL('../../../src/auth-policy.ts', import.meta.url).href);
  loaded = { ...authStore, ...accessServer, ...registry, ...server, ...authPolicy };
  return loaded;
}

/**
 * 启动一组隔离的真实鉴权基础设施：
 *   - 临时 authDir（AuthStore） + `dmi_` 根凭据自举
 *   - 临时 `:36910` 控制面（startAccessControl，绑定 127.0.0.1:0）
 *   - 临时 `:36908` 数据面（createAgent(server.ts)，绑定 127.0.0.1:0，带同一 authStore）
 */
export async function startAuthHarness(t, options = {}) {
  const src = await loadAuthSource();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dreammate-session-auth-'));
  const store = new src.AuthStore({ authDir: dir });
  const issuerToken = store.ensureIssuerToken().token;
  store.setMode(options.mode ?? 'strict');
  const control = await src.startAccessControl({
    port: 0,
    authStore: store,
    statePath: path.join(dir, 'access.json'),
    tokenPath: path.join(dir, 'public-access.token'),
  });
  const registry = new src.ServiceRegistry({ storagePath: false });
  const agent = src.createAgent({ registry, authStore: store, mcpSources: { storagePath: false } });
  await new Promise(resolve => agent.server.listen(0, '127.0.0.1', resolve));
  const controlUrl = `http://127.0.0.1:${control.port}`;
  const dataUrl = `http://127.0.0.1:${agent.server.address().port}`;
  const tokenCachePath = path.join(dir, 'dsh-session-tokens.json');

  t.after(async () => {
    await new Promise(resolve => {
      agent.server.close(() => resolve());
      agent.server.closeAllConnections();
    });
    await agent.mcpSources.stop();
    await control.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  return { src, dir, store, issuerToken, controlUrl, dataUrl, tokenCachePath, registry, agent, close: async () => undefined };
}
