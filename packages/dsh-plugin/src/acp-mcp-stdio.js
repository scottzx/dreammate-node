/** Dedicated ACP stdio entry for DSH sessions: always disables dreammate_access and private mcp-client.json. */
import { parseArgs } from 'node:util';
import { runMcpServer } from '@1agents/dreammate-node';

const LOOPBACK_HOSTNAMES = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/**
 * Phase B-1 WP-4：stdio MCP 兜底 —— dreammateSessionAuth 通过 env 注入 DREAMMATE_MCP_TOKEN。
 * 该入口把 token 自动带到本机 :36908 的每次数据面请求（Authorization: Bearer <dms_|dmt_>）。
 */
function installBearerFetch(token, agentOrigin) {
  const original = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    let url;
    try {
      url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    } catch {
      url = undefined;
    }
    if (url && url.origin === agentOrigin) {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
      if (!headers.has('authorization')) headers.set('authorization', `Bearer ${token}`);
      return original(input, { ...(init ?? {}), headers });
    }
    return original(input, init);
  };
}

try {
  const { values } = parseArgs({
    args: process.argv.slice(2),
    strict: true,
    options: {
      agent: { type: 'string' },
    },
  });

  const agentUrl = values.agent ?? (process.env.DREAMMATE_AGENT_URL?.trim() || 'http://127.0.0.1:36908');
  const parsed = new URL(agentUrl);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('agentUrl must use http or https');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new Error('agentUrl must not contain credentials, query or fragment');
  }

  const mcpToken = process.env.DREAMMATE_MCP_TOKEN?.trim();
  // M9：只有回环 hostname 才把本地 DREAMMATE_MCP_TOKEN 透传给请求，绝不能被发往远端节点。
  if (mcpToken && LOOPBACK_HOSTNAMES.has(parsed.hostname.toLowerCase())) {
    installBearerFetch(mcpToken, parsed.origin);
  }

  await runMcpServer({
    agentUrl: parsed.href.replace(/\/+$/, ''),
    mcpConfig: 'none',
    exposeAccessControl: false,
  });
} catch (error) {
  console.error(`dreammate-node acp-mcp-stdio: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
