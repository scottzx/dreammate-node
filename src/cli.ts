import { parseArgs } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';
import { isIP } from 'node:net';
import { cliError, CLI_OPTIONS, cliIsFinishing, registerCliCleanup } from './cli-process.js';
import { callDreammateTool, MCP_TOOLS } from './mcp.js';
import { loadPrivateMcpSources } from './mcp-client-sources.js';
import { directoryNodeUrl, directoryPath, exportDirectory, findDirectoryNode, gatewayUrl, loadDirectory,
  parseDirectory, saveDirectory, type NodeDirectory } from './node-directory.js';
import { AuthStore, defaultAuthDir } from './auth-store.js';
import { startAccessControl } from './access-server.js';
import { serveAgent } from './server.js';
import { resolveAutoAuthToken } from './auth-cli.js';

// `dreammate-node auth <subcommand>` 顶层子命令的处理器（由 bin/dreammate-node.ts 调度）。
export { runAuthCli } from './auth-cli.js';

/**
 * Phase B-1 WP-5：daemon 启动接线（`dreammate-node run|start|serve`）。
 * :36908 数据面与 :36910 控制面必须共享同一个 AuthStore 实例：
 * 默认 ~/.1agents/auth（自举 dmi_），enforceTokenAuth: true，初始 audit 灰度模式
 * （AuthStore 默认 state.mode = audit，升级零中断）。
 */
export interface StartDaemonOptions {
  host?: string;
  port?: number;
  authDir?: string;
  accessStatePath?: string;
  accessTokenPath?: string;
  accessControlPort?: number;
  accessControlHost?: string;
  rediscover?: boolean;
}

export async function startDreammateNodeDaemon(options: StartDaemonOptions = {}) {
  const authStore = new AuthStore({ authDir: options.authDir });
  authStore.ensureIssuerToken();
  const served = await serveAgent({
    host: options.host, port: options.port, authStore, enforceTokenAuth: true,
    ...(options.rediscover !== undefined ? { rediscover: options.rediscover } : {}),
  });
  const access = await startAccessControl({
    authStore,
    port: options.accessControlPort,
    host: options.accessControlHost,
    ...(options.accessStatePath !== undefined ? { statePath: options.accessStatePath } : {}),
    ...(options.accessTokenPath !== undefined ? { tokenPath: options.accessTokenPath } : {}),
  });
  return { ...served, access, authStore };
}

export const CLI_USAGE = `dreammate-node cli — 执行一次，输出 JSON 后退出；不启动本机 agent

  nodes                     有缓存时离线列出设备；否则查询入口网关
  nodes export [--file nodes.json] [--default-node NAME]   在 Mac/在线网关侧导出地址簿
  nodes import --file nodes.json                          导入并替换本地地址簿（- 读 stdin）
  search --query TEXT       按任务跨节点查找方法摘要（默认最多 15 条）
  search-skills --query TEXT 按任务跨节点查找 Skill 摘要（--source ID 限定来源）
  read-skill --skill ID --revision HASH [--resource relative/path]
                            按检索版本读取完整指南或指定资源
  services                  分页浏览服务摘要（--node all 扫描全网）
  inspect --service ID      分页查看方法摘要；--method NAME 才展开该方法契约
                            --skill NAME 查看配套业务指南
  invoke --service ID --method NAME [--params '{"key":"value"}']
  manage --service ID --action start|stop|status
  tools                     输出工具名称和参数 Schema，无需联网

公共参数：
  --mcp-config PATH|none    本进程私有 MCP 配置；优先于 DREAMMATE_MCP_CONFIG
                            默认 ~/.1agents/mcp-client.json；none 禁用，不导入共享网关
                            --node @client 仅使用此配置，身份只能在启动时选择
  --agent URL               已在线设备的网关，如 http://100.x.y.z:36908
                            优先于 DREAMMATE_AGENT_URL，再使用缓存默认节点
  --nodes-file PATH         本地缓存文件（或 DREAMMATE_NODES_FILE），默认 ~/.1agents/nodes.json
  --live                    忽略缓存，使用入口网关实时发现
  --node NAME|IP|URL|all     search/search-skills 省略时扫描已知节点；其他命令默认入口网关设备
                            --node localhost 可限定入口网关所在设备
  --keyword TEXT            nodes/services 关键词
  --query TEXT              search/search-skills 必填的非空任务描述，最多 2000 字符
  --source ID               search-skills 来源过滤（skills- 加来源名称）
  --scope user|system|project  search-skills 范围过滤
  --project-id ID           search-skills 项目过滤（20 位十六进制项目 ID）
  --skill ID --revision HASH read-skill 必填技能 ID 和检索返回的 SHA256 内容版本
  --resource PATH           read-skill 可选包内相对文件路径；省略读取主指南
  --kind TYPE               search/services 类型
  --service ID              search 可选服务过滤；inspect/invoke/manage 必填
  --limit N                 搜索/浏览每页 1–20 条；search/search-skills 默认 15，其余 10
  --offset N                搜索/浏览起始偏移 0–1000000，默认 0
  --max-chars N             摘要 JSON 预算 1000–12000 字符；搜索默认 12000，其余 6000
  --include-disabled        包含已禁用服务
  --all                     nodes 包含离线设备
  --params -                invoke 从标准输入读取 JSON 对象
  --timeout-ms N            整条命令截止时间，默认 30000；invoke 默认 150000

stdout 为完整 MCP 结果 JSON（保留 content、structuredContent、isError）。
搜索在相关性与预算允许时尽量覆盖 2–3 个工具集（service_id），候选不足时可少于 15 条。
模型可集中运行在一台内网设备；在执行 CLI/MCP 的环境配置同一 DREAMMATE_EMBEDDING_URL。
退出码：0 成功，1 远端/业务/网络失败，2 参数错误；错误也输出 JSON，参数错误同时写 stderr。
只在手动导入时更新地址缓存；不启动后台刷新，不读写本机身份或服务注册表。
缓存记录不是在线证明。仍需 Node.js >=22.5。`;

const COMMANDS: Record<string, { tool: string; flags: string[]; required?: string[] }> = {
  nodes: { tool: 'dreammate_list_nodes', flags: ['keyword', 'all'] },
  search: { tool: 'dreammate_search_tools', flags: ['query', 'node', 'service', 'kind', 'include-disabled', 'limit', 'offset', 'max-chars'], required: ['query'] },
  'search-skills': { tool: 'dreammate_search_skills', flags: ['query', 'node', 'source', 'scope', 'project-id', 'limit', 'offset', 'max-chars'], required: ['query'] },
  'read-skill': { tool: 'dreammate_read_skill', flags: ['node', 'skill', 'revision', 'resource'], required: ['skill', 'revision'] },
  services: { tool: 'dreammate_list_services', flags: ['node', 'keyword', 'kind', 'include-disabled', 'limit', 'offset', 'max-chars'] },
  inspect: { tool: 'dreammate_inspect', flags: ['node', 'service', 'method', 'skill', 'limit', 'offset', 'max-chars'], required: ['service'] },
  invoke: { tool: 'dreammate_invoke', flags: ['node', 'service', 'method', 'params'], required: ['service', 'method'] },
  manage: { tool: 'dreammate_manage_service', flags: ['node', 'service', 'action'], required: ['service', 'action'] },
  tools: { tool: '', flags: [] },
};

const NODE_HELP: Record<string, string> = {
  export: `dreammate-node cli nodes export [--agent URL] [--default-node NAME] [--file PATH|-]
从已在线网关导出所有已知节点（包括离线节点），不读取本地缓存。
--agent：优先于 DREAMMATE_AGENT_URL，默认 http://127.0.0.1:36908。
--default-node：默认使用来源网关自身节点，可指定清单内的名称或 ID。
--file：写入文件；省略或 - 时将可导入的 JSON 写到 stdout。
可用 --timeout-ms N 设置命令截止时间。`,
  import: `dreammate-node cli nodes import --file PATH|- [--nodes-file PATH]
校验后完整替换本地地址簿，不联网；非法文件保留旧缓存。
--file：必填，- 从 stdin 读取。
--nodes-file：优先于 DREAMMATE_NODES_FILE，默认 ~/.1agents/nodes.json。
导入后用 dreammate-node cli nodes 离线验证。
可用 --timeout-ms N 设置命令截止时间。`,
};

async function stdinJson(option = '--params'): Promise<string> {
  if (process.stdin.isTTY) throw new Error(`${option} - 需要通过管道传入 JSON`);
  let body = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) body += chunk;
  return body;
}

/** One-shot execution, optionally using a manually imported persistent address book. */
export async function runCli(argv: string[]): Promise<number> {
  let tool: string;
  let agentUrl: string;
  let nodeDirectory: NodeDirectory | undefined;
  let mcpConfig: string | undefined;
  let hasConfiguredAgent = false;
  const args: Record<string, unknown> = {};
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: CLI_OPTIONS,
    });
    if (values.help || positionals.length === 0) {
      console.log(positionals[0] === 'nodes' && NODE_HELP[positionals[1]!] ? NODE_HELP[positionals[1]!] : CLI_USAGE);
      return 0;
    }
    const command = positionals[0]!;
    if (command === 'nodes' && positionals.length === 2) {
      const action = positionals[1];
      const allowed = action === 'export' ? ['agent', 'file', 'default-node']
        : action === 'import' ? ['file', 'nodes-file'] : [];
      if (!['export', 'import'].includes(action!)) throw new Error('nodes 子命令必须是 export 或 import');
      for (const key of Object.keys(values)) {
        if (key !== 'timeout-ms' && !allowed.includes(key)) throw new Error(`nodes ${action} 不支持 --${key}`);
      }
      if (action === 'import') {
        if (!values.file) throw new Error('nodes import 需要 --file PATH（- 从 stdin 读取）');
        const text = values.file === '-' ? await stdinJson('--file') : fs.readFileSync(values.file, 'utf8');
        const directory = parseDirectory(text);
        directory.imported_at = new Date().toISOString();
        const file = directoryPath(values['nodes-file']);
        saveDirectory(directory, file);
        console.log(JSON.stringify({ imported: directory.nodes.length, file,
          default_node: directory.default_node, exported_at: directory.exported_at, imported_at: directory.imported_at }, null, 2));
        return 0;
      }
      const source = values.agent ?? (process.env.DREAMMATE_AGENT_URL?.trim() || 'http://127.0.0.1:36908');
      // Export always reads the source gateway, never the importing device's cache.
      let directory: NodeDirectory;
      try { directory = await exportDirectory(source, values['default-node']); }
      catch (error) {
        cliError(error instanceof Error ? error.message : String(error));
        return 1;
      }
      if (values.file && values.file !== '-') {
        saveDirectory(directory, path.resolve(values.file));
        console.log(JSON.stringify({ exported: directory.nodes.length, file: path.resolve(values.file), default_node: directory.default_node }, null, 2));
      } else console.log(JSON.stringify(directory, null, 2));
      return 0;
    }
    const spec = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : undefined;
    if (!spec || positionals.length !== 1) throw new Error(`未知命令或多余参数: ${positionals.join(' ')}`);
    for (const key of Object.keys(values)) {
      if (!['agent', 'help', 'nodes-file', 'live', 'timeout-ms', 'mcp-config', ...spec.flags].includes(key)) throw new Error(`${command} 不支持 --${key}`);
    }
    for (const key of spec.required ?? []) {
      if (!(values as Record<string, unknown>)[key]) throw new Error(`缺少必填参数: --${key}`);
    }
    if (values.query !== undefined) {
      if (!values.query.trim() || values.query.length > 2000) throw new Error('--query 必须是 1–2000 字符的非空任务描述');
      args.query = values.query.trim();
    }
    if (values.source !== undefined) {
      if (!/^skills-[A-Za-z0-9_-]{1,64}$/.test(values.source)) throw new Error('--source 必须是有效的 Skill 来源 ID');
      args.source_id = values.source;
    }
    if (values.scope !== undefined) {
      if (!['user', 'system', 'project'].includes(values.scope)) throw new Error('--scope 必须是 user、system 或 project');
      args.scope = values.scope;
    }
    if (values['project-id'] !== undefined) {
      if (!/^[a-f0-9]{20}$/.test(values['project-id'])) throw new Error('--project-id 必须是 20 位十六进制项目 ID');
      args.project_id = values['project-id'];
    }
    if (command === 'read-skill') {
      if (!values.skill?.trim() || values.skill.length > 256 || values.skill.includes('\0')) throw new Error('--skill 必须是有效的非空技能 ID（最多 256 字符）');
      if (!/^[a-fA-F0-9]{64}$/.test(values.revision!)) throw new Error('--revision 必须是 64 位十六进制 SHA256 内容版本');
      args.skill_id = values.skill;
      args.revision = values.revision!.toLowerCase();
      if (values.resource !== undefined) {
        if (!values.resource || values.resource.length > 1024 || values.resource.includes('\0') || values.resource.includes('\\')
          || path.posix.isAbsolute(values.resource) || /^[A-Za-z]:/.test(values.resource)
          || values.resource.split('/').some(part => !part || part === '.' || part === '..')) {
          throw new Error('--resource 必须是无 .. 的包内相对文件路径');
        }
        args.resource = values.resource;
      }
    }
    for (const [key, min, max] of [['limit', 1, 20], ['offset', 0, 1_000_000], ['max-chars', 1000, 12_000]] as const) {
      const raw = values[key];
      if (raw === undefined) continue;
      const value = Number(raw);
      if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min || value > max) {
        throw new Error(`--${key} 必须是 ${min}–${max} 之间的整数`);
      }
      args[key === 'max-chars' ? 'max_chars' : key] = value;
    }
    if (command === 'tools') {
      const names = new Set(Object.values(COMMANDS).map(s => s.tool).filter(Boolean));
      console.log(JSON.stringify({ tools: MCP_TOOLS.filter(t => names.has(t.name)) }, null, 2));
      return 0;
    }
    tool = spec.tool;
    nodeDirectory = values.live ? undefined : loadDirectory(values['nodes-file']);
    const configured = values.agent ?? (process.env.DREAMMATE_AGENT_URL?.trim() || undefined)
      ?? (nodeDirectory ? directoryNodeUrl(findDirectoryNode(nodeDirectory, nodeDirectory.default_node)!) : undefined)
      ?? (values.node && isIP(values.node) ? `http://${isIP(values.node) === 6 ? `[${values.node}]` : values.node}:36908` : undefined)
      ?? (values.node && /^https?:\/\//.test(values.node) ? values.node : undefined);
    hasConfiguredAgent = Boolean(configured);
    agentUrl = gatewayUrl(configured ?? 'http://127.0.0.1:36908');
    mcpConfig = values['mcp-config'];
    if (values.node === 'all' && !['search', 'search-skills', 'services'].includes(command)) throw new Error('--node all 仅用于 search/search-skills/services');
    if (values.action && !['start', 'stop', 'status'].includes(values.action)) throw new Error('--action 必须是 start、stop 或 status');
    if (values.method && values.skill) throw new Error('--method 和 --skill 请只指定一个');

    for (const key of ['node', 'method', 'skill', 'keyword', 'kind', 'action'] as const) {
      if (values[key] !== undefined && !(command === 'read-skill' && key === 'skill')) args[key] = values[key];
    }
    if (values.service) args.service_id = values.service;
    if (values.all) args.online_only = false;
    if (values['include-disabled']) args.include_disabled = true;
    if (values.params !== undefined) {
      const params: unknown = JSON.parse(values.params === '-' ? await stdinJson() : values.params);
      if (params === null || typeof params !== 'object' || Array.isArray(params)) throw new Error('--params 必须是 JSON 对象');
      args.params = params;
    }
  } catch (error) {
    cliError(error instanceof Error ? error.message : String(error), 'INVALID_ARGUMENT');
    return 2;
  }

  let privateMcpSources;
  let unregisterCleanup: (() => void) | undefined;
  try {
    privateMcpSources = await loadPrivateMcpSources(mcpConfig, source => {
      unregisterCleanup = registerCliCleanup(() => source.stop());
    });
    if (cliIsFinishing()) return 1;
    if (!hasConfiguredAgent && !privateMcpSources) {
      cliError('请先 cli nodes import --file nodes.json，或用 --agent URL / DREAMMATE_AGENT_URL 指定在线网关', 'INVALID_ARGUMENT');
      return 2;
    }
    // Phase B-1 §5.4：一次性 CLI 自动取证（DREAMMATE_MCP_TOKEN → clients/cli.token → 静默申请）。
    const authToken = await resolveAutoAuthToken();
    // Phase B-1 M5：CLI 必须带 authDir —— 本机 authToken 才能被实时重验（吊销 / 过期立即生效）。
    const authDir = process.env.DREAMMATE_AUTH_DIR?.trim() || defaultAuthDir();
    const result = await callDreammateTool(tool, args, { agentUrl, nodeDirectory, privateMcpSources, authToken, authDir });
    if (cliIsFinishing()) return 1;
    console.log(JSON.stringify(result, null, 2));
    return result.isError ? 1 : 0;
  } catch {
    if (cliIsFinishing()) return 1;
    cliError('无法加载私有 MCP 配置或连接上游；未回退到共享身份', 'PRIVATE_MCP_ERROR');
    return 1;
  } finally { await privateMcpSources?.stop(); unregisterCleanup?.(); }
}
