/**
 * Host Switcher 候选设备发现。
 *
 * 候选设备来自两个来源：
 *   - tailnet：`tailscale status --json` 的 Self + Peer（DNSName / IPv4 / OS / Online）
 *   - dreammate node 地址簿：本机网关 `GET /nodes`（以及 `~/.1agents/nodes.json` 导入簿）
 *
 * 对每个候选的 IPv4 逐个试 DSH web 的常见端口，看是不是一个 DSH Host：
 * 未认证的 DSH web 会回 401 且正文含 "dsh web authentication required" 或
 * "Connect to this Host"。
 */
import { execFile } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { promisify } from 'node:util';
import { loadDirectory } from './node-directory.js';

const execFileAsync = promisify(execFile);

/** 缺省按这套端口顺序探（3088 是 WSL Host 惯例，3080 是 dsh web 默认，3082 是 SuperAgent/WSL-mate 默认）。 */
export const DEFAULT_DISCOVER_PORTS = [3088, 3080, 3082];

export interface HostCandidate {
  id: string;
  label: string;
  ipv4: string;
  dnsName?: string;
  online?: boolean;
  os?: string;
  sources: string[];
  dshPorts: number[];
  superagentPorts?: number[];
  suggestedUrl?: string;
  suggestedMode?: 'shell';
  configured?: boolean;
}

interface RawCandidate {
  name: string;
  ipv4: string;
  dnsName?: string;
  online?: boolean;
  os?: string;
  source: string;
}

function candidateId(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64) || 'node';
}

/** 解析 `tailscale status --json`。返回 Self + Peer，只保留有 IPv4 的。 */
export function parseTailscaleStatus(text: string): RawCandidate[] {
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return []; }
  const data = parsed as { Self?: Record<string, unknown>; Peer?: Record<string, Record<string, unknown>> };
  const out: RawCandidate[] = [];
  const push = (raw: Record<string, unknown> | undefined): void => {
    if (!raw) return;
    const dnsName = String(raw.DNSName ?? '').replace(/\.$/, '');
    const ips = Array.isArray(raw.TailscaleIPs) ? raw.TailscaleIPs as string[] : [];
    const ipv4 = ips.find((ip) => typeof ip === 'string' && !ip.includes(':'));
    if (!dnsName || !ipv4) return;
    const name = dnsName.split('.')[0] || dnsName;
    out.push({
      name,
      ipv4,
      dnsName,
      online: raw.Online === true,
      ...(typeof raw.OS === 'string' && raw.OS ? { os: raw.OS } : {}),
      source: 'tailnet',
    });
  };
  push(data.Self as Record<string, unknown> | undefined);
  for (const peer of Object.values(data.Peer ?? {})) push(peer);
  return out;
}

export async function tailnetCandidates(): Promise<RawCandidate[]> {
  try {
    const { stdout } = await execFileAsync('tailscale', ['status', '--json'], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
    return parseTailscaleStatus(stdout);
  } catch {
    return [];
  }
}

/** dreammate node 地址簿：优先本机网关的 /nodes，读不到再看 ~/.1agents/nodes.json 导入簿。 */
export async function dreammateNodeCandidates(agentUrl = process.env.DREAMMATE_AGENT_URL?.trim() || 'http://127.0.0.1:36908'): Promise<RawCandidate[]> {
  const out: RawCandidate[] = [];
  try {
    const res = await fetch(`${agentUrl}/nodes`, { signal: AbortSignal.timeout(3_000) });
    if (res.ok) {
      const data = await res.json() as { nodes?: Array<Record<string, unknown>> };
      for (const node of data.nodes ?? []) {
        const name = typeof node.name === 'string' ? node.name : '';
        const ipv4 = typeof node.ipv4 === 'string' ? node.ipv4 : '';
        if (!name || !ipv4) continue;
        out.push({
          name,
          ipv4,
          ...(typeof node.dnsName === 'string' && node.dnsName ? { dnsName: node.dnsName } : {}),
          online: node.online === true,
          ...(typeof node.type === 'string' && node.type ? { os: node.type } : {}),
          source: 'nodes',
        });
      }
    }
  } catch { /* 网关不可达时退回导入簿 */ }
  if (out.length === 0) {
    const directory = loadDirectory();
    for (const node of directory?.nodes ?? []) {
      if (!node.ipv4) continue;
      out.push({
        name: node.name,
        ipv4: node.ipv4,
        ...(node.dnsName ? { dnsName: node.dnsName } : {}),
        os: node.type,
        source: 'nodes',
      });
    }
  }
  return out;
}

/** 探一个 IPv4:端口 是不是 DSH web：401 且正文是 DSH 的认证提示。 */
export function probeDshPort(ipv4: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest({ host: ipv4, port, path: '/', method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { if (body.length < 4096) body += chunk; });
      res.on('end', () => {
        resolve(res.statusCode === 401 && /dsh web authentication required|Connect to this Host/i.test(body));
      });
      res.on('error', () => resolve(false));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

/** 探一个 IPv4:端口 是否提供 SuperAgent 的 /orchestrator/api/state 健康状态。 */
export function probeSuperAgentPort(ipv4: string, port: number, timeoutMs = 800): Promise<boolean> {
  return new Promise((resolve) => {
    const req = httpRequest({ host: ipv4, port, path: '/orchestrator/api/state', method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk: string) => { if (body.length < 8192) body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 200) { resolve(false); return; }
        try {
          const parsed = JSON.parse(body);
          resolve(parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed));
        } catch {
          resolve(false);
        }
      });
      res.on('error', () => resolve(false));
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

export interface DiscoverOptions {
  sources?: 'tailnet' | 'nodes' | 'all';
  ports?: number[];
  timeoutMs?: number;
  /** 已有配置的 host 集合，用来标记 configured。 */
  configuredHosts?: Set<string>;
}

/** 汇总两个来源的候选、去重、探端口，返回可直接看或交给 host add 的列表。 */
export async function discoverHostCandidates(options: DiscoverOptions = {}): Promise<HostCandidate[]> {
  const sources = options.sources ?? 'all';
  const ports = options.ports ?? DEFAULT_DISCOVER_PORTS;
  const timeoutMs = options.timeoutMs ?? 800;
  const raw: RawCandidate[] = [];
  if (sources === 'tailnet' || sources === 'all') raw.push(...await tailnetCandidates());
  if (sources === 'nodes' || sources === 'all') raw.push(...await dreammateNodeCandidates());

  const merged = new Map<string, HostCandidate>();
  for (const item of raw) {
    const key = item.ipv4;
    const existing = merged.get(key);
    if (existing) {
      if (!existing.sources.includes(item.source)) existing.sources.push(item.source);
      if (existing.online !== true && item.online === true) existing.online = true;
      if (!existing.dnsName && item.dnsName) existing.dnsName = item.dnsName;
      if (!existing.os && item.os) existing.os = item.os;
    } else {
      merged.set(key, {
        id: candidateId(item.name),
        label: item.name,
        ipv4: item.ipv4,
        ...(item.dnsName ? { dnsName: item.dnsName } : {}),
        ...(item.online !== undefined ? { online: item.online } : {}),
        ...(item.os ? { os: item.os } : {}),
        sources: [item.source],
        dshPorts: [],
      });
    }
  }

  const candidates = [...merged.values()];
  await Promise.all(candidates.map(async (c) => {
    const found: number[] = [];
    const superagentPorts: number[] = [];
    for (const port of ports) {
      if (await probeDshPort(c.ipv4, port, timeoutMs)) {
        found.push(port);
        if (await probeSuperAgentPort(c.ipv4, port, timeoutMs)) {
          superagentPorts.push(port);
        }
      }
    }
    c.dshPorts = found;
    if (superagentPorts.length > 0) c.superagentPorts = superagentPorts;
    if (found.length > 0) {
      c.suggestedUrl = `http://${c.ipv4}:${found[0]}`;
      if (superagentPorts.includes(found[0])) c.suggestedMode = 'shell';
    }
    c.configured = options.configuredHosts?.has(c.ipv4) === true;
  }));
  return candidates;
}
