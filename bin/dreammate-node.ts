#!/usr/bin/env node
/**
 * DreamMate Network 本机 node agent。
 *
 *   dreammate-node                前台跑
 *   dreammate-node install        装成开机自启的常驻服务
 *   dreammate-node status         看服务与端口状态
 *   dreammate-node uninstall      卸载
 */
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DEFAULT_PORTS } from '@1agents/dreammate-network';

const NODE_AGENT_PORT = DEFAULT_PORTS['node-agent'];

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('-') ? argv[0] : 'run';
const flag = (name: string): string | undefined => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 ? argv[i + 1] : undefined;
};

const USAGE = `dreammate-node — DreamMate Network 本机 node agent

  dreammate-node [--host 0.0.0.0] [--port ${NODE_AGENT_PORT}]   前台跑
  dreammate-node cli <nodes|search|search-skills|read-skill|services|inspect|invoke|manage|tools>  一次性调用（cli --help）
  dreammate-node mcp [--agent http://127.0.0.1:${NODE_AGENT_PORT}] [--mcp-config PATH|none] [--no-access-control]
                                                           MCP Stdio；私有配置默认 ~/.1agents/mcp-client.json
  dreammate-node mcp --transport http [--port 8787] [--agent URL] --api-key TOKEN
                                                           本机回环 Streamable HTTP，无会话；不监听公网
  dreammate-node mcp add --config JSON | --file PATH|-        添加本地/远程 MCP，自动发现工具
  dreammate-node mcp list|remove ID|refresh ID                管理本机自定义 MCP 数据源
  dreammate-node mcp share ID --scope local|network           单独修改共享范围（默认 network）
  dreammate-node install [--host ...] [--port ...]          装成常驻服务（开机自启）
  dreammate-node status                                     服务与端口状态
  dreammate-node uninstall                                  卸载
  dreammate-node access <status|enable|disable|rotate|show-token|forget-token|zones>
                                                           管理本机公网访问开关（仅本机回环可用）
  dreammate-node auth <status|mode|create-client|sync-clients|list|scope|rotate|revoke|audit>
                                                           Phase B-1 Token 控制面（dreammate-node auth --help）
  dreammate-node tunnel [--url http://127.0.0.1:8787]      用可选依赖 cloudflared 临时公开本机回环服务
  dreammate-node embedding install|status|config|uninstall   管理按需本地向量模型（macOS）
  dreammate-node host <list|add|remove|local>               管理 DSH Host 切换器的设备列表（host --help）
  dreammate-node skills install [--profile auto|ish|terminal]  安装/更新对应环境的 skill
  dreammate-node skills add --name NAME --project PATH|--dir PATH  登记本机 Skill 来源
  dreammate-node skills list|remove ID|refresh [ID]          管理来源与检索索引（skills --help）

  GET  /manifest    本机聚合视图：节点身份 + 当前调用方可见的服务
  GET  /health
  GET  /services    各服务的存活与可达性
  POST /services    服务报备（仅接受 localhost）
  DELETE /services/:id
  POST /services/:id/invoke  调用指定服务的方法/能力

端口 ${NODE_AGENT_PORT} 是协议固定的：外部节点靠探这一个端口，就能知道这台机器上有什么。
install 在 macOS 上装 launchd LaunchAgent、Linux 上装 systemd user unit，都不需要 sudo。`;

const sourceCommand = command === 'mcp' && ['add', 'list', 'remove', 'refresh', 'share'].includes(argv[1] ?? '');
if (!['cli', 'skills', 'embedding', 'access', 'auth', 'tunnel', 'host'].includes(command) && !sourceCommand && (argv.includes('--help') || argv.includes('-h') || command === 'help')) {
  console.log(USAGE);
  process.exit(0);
}

const port = Number(flag('port') ?? NODE_AGENT_PORT);
const host = flag('host') ?? '0.0.0.0';
// 装进服务的必须是编译产物；用 tsx 跑源码时这里会是 .ts，installService 会拦住。
const entry = fileURLToPath(import.meta.url);

try {
  switch (command) {
    case 'embedding': {
      const managerUrl = new URL(entry.endsWith('.ts') ? '../scripts/local-embeddings/manage.mjs' : '../../scripts/local-embeddings/manage.mjs', import.meta.url);
      const { main } = await import(managerUrl.href);
      const code = await main(argv.slice(1));
      if (typeof code === 'number') process.exitCode = code;
      break;
    }

    case 'skills': {
      if (argv[1] !== 'install') {
        const { runSkillSourceCli } = await import('../src/skill-source-cli.js');
        process.exitCode = await runSkillSourceCli(argv.slice(1));
        break;
      }
      // The explicit skill installer runs from a built package and an unbuilt source checkout.
      const installerUrl = new URL(entry.endsWith('.ts') ? '../scripts/install-skills.mjs' : '../../scripts/install-skills.mjs', import.meta.url);
      const { runInstaller } = await import(installerUrl.href);
      process.exitCode = runInstaller(argv.slice(2));
      break;
    }

    case 'cli': {
      const { runCliProcess } = await import('../src/cli-process.js');
      await runCliProcess(argv.slice(1));
      break;
    }

    case 'access': {
      const { runAccessCli } = await import('../src/access-cli.js');
      process.exitCode = await runAccessCli(argv.slice(1));
      break;
    }

    case 'auth': {
      const { runAuthCli } = await import('../src/auth-cli.js');
      process.exitCode = await runAuthCli(argv.slice(1));
      break;
    }

    case 'tunnel': {
      const { runTunnelCli } = await import('../src/tunnel-cli.js');
      process.exitCode = await runTunnelCli(argv.slice(1));
      break;
    }

    case 'host': {
      const { runHostSwitcherCli } = await import('../src/host-switcher-cli.js');
      process.exitCode = await runHostSwitcherCli(argv.slice(1));
      break;
    }

    case 'mcp': {
      if (sourceCommand) {
        const { runMcpSourceCli } = await import('../src/mcp-source-cli.js');
        process.exitCode = await runMcpSourceCli(argv.slice(1));
        break;
      }
      if (argv[1] && !argv[1].startsWith('-')) {
        throw new Error('MCP 子命令必须是 add、list、remove、refresh 或 share；不带子命令启动 MCP 网关');
      }
      const { values } = parseArgs({ args: argv.slice(1), strict: true, options: {
        agent: { type: 'string' },
        port: { type: 'string' },
        host: { type: 'string' },
        'mcp-config': { type: 'string' },
        transport: { type: 'string' },
        'api-key': { type: 'string' },
        'no-access-control': { type: 'boolean' },
      } });
      const transport = values.transport ?? 'stdio';
      if (transport === 'stdio') {
        const { runMcpServer } = await import('../src/mcp.js');
        const { defaultAuthDir } = await import('../src/auth-store.js');
        const agentUrl = values.agent ?? `http://127.0.0.1:${values.port ?? port}`;
        const envExpose = process.env.DREAMMATE_EXPOSE_ACCESS_CONTROL?.trim().toLowerCase();
        const exposeAccessControl = values['no-access-control'] || envExpose === '0' || envExpose === 'false'
          ? false
          : undefined;
        // Phase B-1 M5：stdio 入口必须带 authDir —— 长驻进程才能按请求实时重验 authToken
        // （启动后的吊销 / 过期 / 热改 Scope 立即生效）。
        const authDir = process.env.DREAMMATE_AUTH_DIR?.trim() || defaultAuthDir();
        await runMcpServer({ agentUrl, mcpConfig: values['mcp-config'], exposeAccessControl, authDir });
      } else if (transport === 'http') {
        const { startMcpHttpServer } = await import('../src/mcp-http.js');
        const apiKey = values['api-key'] ?? process.env.DREAMMATE_MCP_API_KEY ?? '';
        const endpoint = await startMcpHttpServer({
          agentUrl: values.agent ?? `http://127.0.0.1:${NODE_AGENT_PORT}`,
          mcpConfig: values['mcp-config'],
          apiKey,
          port: values.port === undefined ? 8787 : Number(values.port),
          host: values.host,
        });
        console.error(`DreamMate MCP HTTP ${endpoint.url}（stateless，仅本机回环）`);
        await new Promise<void>(resolve => {
          const stop = () => { void endpoint.close().finally(resolve); };
          process.once('SIGINT', stop);
          process.once('SIGTERM', stop);
        });
      } else {
        throw new Error('--transport 只能是 stdio 或 http');
      }
      break;
    }

    case 'install': {
      const { installService } = await import('../src/service.js');
      const result = await installService({ host, port, script: entry }, entry);
      console.log(`✅ 已安装为常驻服务（${result.platform}）`);
      console.log(`   ${result.file}`);
      console.log(`   http://${host}:${port}/manifest`);
      for (const note of result.notes) console.log(`   ⚠️  ${note}`);
      break;
    }

    case 'uninstall': {
      const { uninstallService } = await import('../src/service.js');
      const result = await uninstallService();
      console.log(result.removed ? `✅ 已卸载（${result.platform}）\n   ${result.file}` : `未安装（${result.platform}）`);
      break;
    }

    case 'status': {
      const { serviceStatus } = await import('../src/service.js');
      const s = await serviceStatus(port);
      console.log(`平台       ${s.platform}`);
      console.log(`已安装     ${s.installed ? '是' : '否'}  ${s.installed ? s.file : ''}`);
      console.log(`服务管理器 ${s.managerSays}`);
      // 管理器说 running 不代表端口通——这正是 Node 在线 ≠ Service 在线的同一回事。
      console.log(`HTTP /health :${s.port}  ${s.responding ? '成功' : '失败'}`);
      if (s.installed && !s.responding) {
        console.log(`\n服务已安装但端口无应答，看日志：~/.1agents/logs/dreammate-node.err.log`);
        process.exitCode = 1;
      }
      break;
    }

    case 'run':
    case 'start':
    case 'serve': {
      const { startDreammateNodeDaemon } = await import('../src/cli.js');
      const { nodeIdentity } = await import('../src/identity.js');
      // Phase B-1 WP-5：:36908 数据面与 :36910 控制面共享同一个 AuthStore（默认 ~/.1agents/auth、
      // 自举 dmi_、enforceTokenAuth: true、初始 audit 灰度模式），控制面单独绑回环端口。
      const { server, registry, mcpSources, rebuilt, access, authStore } = await startDreammateNodeDaemon({ port, host });
      let stopping = false;
      const shutdown = (): void => {
        if (stopping) return;
        stopping = true;
        registry.stop();
        const deadline = setTimeout(() => process.exit(1), 5000);
        deadline.unref();
        void Promise.all([
          mcpSources.stop(),
          access.close(),
        ]).finally(() => {
          server.close(() => { clearTimeout(deadline); });
          server.closeIdleConnections();
        });
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
      const identity = await nodeIdentity();
      console.log(`dreammate-node — ${identity.name} (${identity.node_id})  [${identity.source}]`);
      console.log(`  http://${host}:${port}/manifest`);
      console.log(`  访问控制面 http://127.0.0.1:${access.port}/access（仅本机回环）`);
      console.log(`  鉴权模式 ${authStore.getMode()}（dreammate-node auth status）`);
      console.log(
        `  服务报备仅接受 localhost；已注册 ${registry.list().length} 个服务` +
          (rebuilt > 0 ? `（其中 ${rebuilt} 个是扫约定端口捡回来的）` : ''),
      );
      break;
    }

    default:
      console.error(`未知命令：${command}\n`);
      console.log(USAGE);
      process.exitCode = 1;
  }
} catch (error: unknown) {
  console.error(`dreammate-node: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
