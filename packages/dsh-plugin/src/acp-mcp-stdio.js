/** Dedicated ACP stdio entry for DSH sessions: always disables dreammate_access and private mcp-client.json. */
import { parseArgs } from 'node:util';
import { runMcpServer } from '@1agents/dreammate-node';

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

  await runMcpServer({
    agentUrl: parsed.href.replace(/\/+$/, ''),
    mcpConfig: 'none',
    exposeAccessControl: false,
  });
} catch (error) {
  console.error(`dreammate-node acp-mcp-stdio: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
