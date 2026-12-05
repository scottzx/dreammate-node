import { MCP_TOOLS, createMcpServer } from '@1agents/dreammate-node';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolResultSchema } from '@modelcontextprotocol/sdk/types.js';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { acquireService, resolveServiceOptions } from './service-process.js';
import { registerRowConfigRpc } from './row-config.js';

export const name = 'dreammate-node';
export const inject = ['tools'];
export const ACP_MCP_SERVICE = 'oneagentsAcpMcp';
export const ACP_MCP_SERVER_NAME = 'dreammate-node';
const ACP_MCP_STDIO_ENTRY = fileURLToPath(new URL('./acp-mcp-stdio.js', import.meta.url));

// Keep the complete MCP envelope, including structuredContent and non-text blocks.
// DSH's native tool output is JSON; nothing is silently flattened or discarded.
// dreammate_access 只属于本机 stdio / `dreammate-node access`。DSH 会话可以被远程接着用，
// 不能从工具列表里开关公网访问或读出明文 token。
export const DSH_TOOLS = MCP_TOOLS.filter(tool => tool.name !== 'dreammate_access');
const render = (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }];
const nodePackage = createRequire(import.meta.url)('@1agents/dreammate-node/package.json');
const legacyInvoke = nodePackage.version === '0.7.1';

function normalizeResult(name, result) {
  // 0.7.1 wraps successful HTTP JSON in a text block, even when that JSON is an
  // MCP error. Restore only its known invoke wrapper; newer gateways fix this.
  if (legacyInvoke && name === 'dreammate_invoke' && !result.isError
    && result.content.length === 1 && result.content[0].type === 'text') {
    try {
      const value = JSON.parse(result.content[0].text);
      const parsed = CallToolResultSchema.safeParse(value);
      if (parsed.success) return parsed.data;
    } catch { /* Ordinary non-MCP business output keeps its original envelope. */ }
  }
  return result;
}

/** Build the ACP MCP descriptor. HTTP is opt-in and only valid for a loopback gateway. */
export function buildAcpMcpServer(options, entry = ACP_MCP_STDIO_ENTRY) {
  if (options.acpMcpTransport === 'http') {
    const url = new URL(options.serviceUrl);
    if (['127.0.0.1', 'localhost', '::1', '[::1]'].includes(url.hostname)) {
      url.pathname = '/mcp';
      url.search = '';
      url.hash = '';
      return {
        type: 'http',
        name: ACP_MCP_SERVER_NAME,
        url: url.href,
        headers: [],
      };
    }
  }
  return {
    name: ACP_MCP_SERVER_NAME,
    command: process.execPath,
    args: [entry, '--agent', options.serviceUrl],
    env: [
      { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
      { name: 'DREAMMATE_EXPOSE_ACCESS_CONTROL', value: '0' },
    ],
  };
}

/** Optionally register DreamMate progressive-discovery MCP into 1ACP's Cordis registry. */
export function registerAcpMcp(ctx, options, entry = ACP_MCP_STDIO_ENTRY) {
  if (typeof ctx?.inject !== 'function') return;
  ctx.inject([ACP_MCP_SERVICE], (acpCtx) => {
    const registry = acpCtx?.[ACP_MCP_SERVICE];
    if (typeof registry?.register !== 'function') return;
    acpCtx.effect(() => registry.register({
      id: ACP_MCP_SERVER_NAME,
      resolve: () => buildAcpMcpServer(options, entry),
    }));
  });
}

export async function apply(ctx, input = {}) {
  const options = resolveServiceOptions(input);
  registerRowConfigRpc(ctx);
  await ctx.effect(() => acquireService(options));
  // Use the published gateway API rather than duplicating its routing or relying
  // on an unpublished callDreammateTool export. No extra MCP process is needed.
  const client = new Client({ name: nodePackage.name, version: nodePackage.version });
  await ctx.effect(async () => {
    const server = createMcpServer({ agentUrl: options.serviceUrl, exposeAccessControl: false });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
    } catch (error) {
      await Promise.allSettled([client.close(), server.close()]);
      throw error;
    }
    return async () => { await Promise.allSettled([client.close(), server.close()]); };
  });
  for (const tool of DSH_TOOLS) {
    ctx.effect(() => ctx.tools.register({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      output: { schema: { type: 'object' }, render },
      async execute(args, exec) {
        exec?.signal?.throwIfAborted();
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          throw new TypeError('DreamMate tool arguments must be an object');
        }
        // The upstream gateway owns request timeouts. Await settlement rather than
        // abandoning a write and giving the caller a false cancellation guarantee.
        const result = normalizeResult(tool.name,
          await client.callTool({ name: tool.name, arguments: args }, undefined, { timeout: 180_000 }));
        exec?.signal?.throwIfAborted();
        // Returning isError:true as a normal value would look successful to DSH.
        if (result.isError) throw new Error(JSON.stringify(result));
        return result;
      },
    }));
  }
  registerAcpMcp(ctx, options);
}
