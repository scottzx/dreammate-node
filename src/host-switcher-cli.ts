/**
 * `dreammate-node host` — 管理 DSH Host 切换器（dreammate-host-switcher）的设备与 profile 列表。
 *
 * 设备列表保存在 DSH profile 的用户 patch 层 cordis.patch.yml 的
 * `dreammate-host-switcher` 行里。这里直接改那一份 YAML 文本：只动 `devices:`
 * 这一小段，其余内容原样保留。改完 DSH 的 hmr 配置监听会重载该行，立即生效。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { cliError } from './cli-process.js';
import { DEFAULT_DISCOVER_PORTS, discoverHostCandidates } from './host-switcher-discovery.js';

export const HOST_USAGE = `dreammate-node host — 管理 DSH Host 切换器（Host Switcher）的设备与 profile 列表

  list                                列出已配置的设备与 profile（JSON）
  add --id ID --url URL [--label NAME]
      [--target-profile PROFILE_ID [--profile-label NAME] [--mode data|shell]]
      [--default-profile PROFILE_ID]
      [--token-file PATH | --token TOKEN | --cookie COOKIE] [--local]
                                      添加设备；带 --target-profile 时在该设备下添加/升级 profile
  remove ID [--target-profile PROFILE_ID]
                                      移除整台设备，或仅移除其下指定 profile
  local ID [--target-profile PROFILE_ID]
                                      把该设备（及可选 profile）设为本地壳（local: true）
  discover [--source tailnet|nodes|all] [--ports 3088,3080,3082] [--add]
                                      从 tailnet / dreammate node 地址簿发现候选设备，
                                      探 DSH web 端口与 SuperAgent 端口；--add 把未配置且探到的候选直接加入
  import --file FILE [--replace]       批量导入设备（JSON 数组、{devices:[...]} 或 discover 输出）
                                      同 id 已存在时默认跳过，--replace 才覆盖

配置写在 DSH profile 的用户 patch 层：$DSH_HOME/profiles/<profile>/cordis.patch.yml
的 dreammate-host-switcher 行（--profile 默认 desk，指代要编辑的本机配置；
--target-profile 指代目标设备上的 profile id；--file / --patch-file 可直接给文件路径；
import 的 --file 是导入的 JSON 文件）。
改完该行会被 DSH 的配置热重载，无需重启。
--token / --token-file / --cookie 三选一：tokenFile 是 Host 进程读取的凭据文件。
--local 说明这台/这个 profile 就是当前壳进程（url 仍要填，供启动脚本与代理拼地址）。
--mode shell 表示整站同源反代（用于 SuperAgent / WSL-mate 等异构 profile），
仅放行 /orchestrator 等页面与插件路由，对话流仍保持远程瘦身；默认 data。`;

const OPTIONS = {
  id: { type: 'string' },
  label: { type: 'string' },
  url: { type: 'string' },
  mode: { type: 'string' },
  'target-profile': { type: 'string' },
  'profile-label': { type: 'string' },
  'default-profile': { type: 'string' },
  token: { type: 'string' },
  'token-file': { type: 'string' },
  cookie: { type: 'string' },
  local: { type: 'boolean' },
  profile: { type: 'string' },
  file: { type: 'string' },
  'patch-file': { type: 'string' },
  source: { type: 'string' },
  ports: { type: 'string' },
  add: { type: 'boolean' },
  replace: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

export type HostSwitcherMode = 'data' | 'shell';

export interface HostSwitcherProfile {
  id: string;
  label?: string;
  url: string;
  local?: boolean;
  mode?: HostSwitcherMode;
  token?: string;
  tokenFile?: string;
  cookie?: string;
}

export interface HostSwitcherDevice {
  id: string;
  label?: string;
  url?: string;
  local?: boolean;
  mode?: HostSwitcherMode;
  defaultProfile?: string;
  token?: string;
  tokenFile?: string;
  cookie?: string;
  profiles?: HostSwitcherProfile[];
}

/** $DSH_HOME，缺省 ~/.dsh（与 DSH 的默认目录一致）。 */
export function dshHome(): string {
  return process.env.DSH_HOME?.trim() || path.join(homedir(), '.dsh');
}

/** 用户 patch 层文件路径。 */
export function hostSwitcherPatchFile(profile = 'desk'): string {
  return path.join(dshHome(), 'profiles', profile, 'cordis.patch.yml');
}

function dequote(value: string): string {
  const t = value.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    try { return JSON.parse(t) as string; } catch { return t.slice(1, -1); }
  }
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return t;
}

function quote(value: string): string {
  // Keep the familiar plain style when it is safe; JSON string is a valid
  // YAML double-quoted scalar and covers the rest (newlines, ': ', '#', ...).
  const plain = value !== ''
    && !/^[\s\-?:,\[\]{}#&*!|>'"%@`]/.test(value)
    && !/:\s/.test(value)
    && !/#/.test(value)
    && !/\s$/.test(value)
    && !/[\n\r\t]/.test(value);
  return plain ? value : JSON.stringify(value);
}

function parseScalar(raw: string): string | boolean {
  const t = raw.trim();
  if (t === 'true') return true;
  if (t === 'false') return false;
  return dequote(t);
}

function assignKey(target: Record<string, unknown>, pair: string): void {
  const at = pair.indexOf(':');
  if (at < 0) return;
  const key = pair.slice(0, at).trim();
  const value = pair.slice(at + 1).trim();
  if (!key) return;
  target[key] = value === '' ? '' : parseScalar(value);
}

/** 在整份 cordis.patch.yml 文本里找到 dreammate-host-switcher 行的行区间 [start, end)。 */
function findBlock(lines: string[]): { start: number; end: number } | undefined {
  const start = lines.findIndex((line) => /^- id:\s*dreammate-host-switcher\s*$/.test(line));
  if (start < 0) return undefined;
  let end = start + 1;
  while (end < lines.length && !/^- /.test(lines[end])) end += 1;
  return { start, end };
}

function normalizeParsedProfile(raw: Record<string, unknown>): HostSwitcherProfile {
  const profile: HostSwitcherProfile = {
    id: String(raw.id ?? ''),
    url: String(raw.url ?? ''),
  };
  if (typeof raw.label === 'string' && raw.label !== '') profile.label = raw.label;
  if (raw.local === true) profile.local = true;
  if (raw.mode === 'data' || raw.mode === 'shell') profile.mode = raw.mode;
  if (typeof raw.token === 'string') profile.token = raw.token;
  if (typeof raw.tokenFile === 'string') profile.tokenFile = raw.tokenFile;
  if (typeof raw.cookie === 'string') profile.cookie = raw.cookie;
  return profile;
}

/** 从 host-switcher 区块里读出 devices 列表（支持平铺 devices 和嵌套 profiles）。 */
export function parseHostSwitcherDevices(text: string): HostSwitcherDevice[] {
  const lines = text.split(/\r?\n/);
  const block = findBlock(lines);
  if (block === undefined) return [];
  const slice = lines.slice(block.start, block.end);
  const di = slice.findIndex((line) => /^\s+devices:\s*$/.test(line));
  if (di < 0) return [];
  const headerIndent = /^(\s*)/.exec(slice[di])![1].length;
  const devices: Array<Record<string, unknown>> = [];
  let current: Record<string, unknown> | undefined;
  let profilesIndent: number | undefined;
  let currentProfile: Record<string, unknown> | undefined;

  for (let i = di + 1; i < slice.length; i += 1) {
    const line = slice[i];
    if (line.trim() === '' || /^\s*#/.test(line)) continue;
    const indent = /^(\s*)/.exec(line)![1].length;
    if (indent <= headerIndent) break;

    if (profilesIndent !== undefined && indent > profilesIndent && current !== undefined) {
      const pItem = /^\s*- (.*)$/.exec(line);
      if (pItem) {
        currentProfile = {};
        const arr = (current.profiles as Array<Record<string, unknown>>);
        arr.push(currentProfile);
        assignKey(currentProfile, pItem[1]);
        continue;
      }
      if (currentProfile !== undefined) {
        assignKey(currentProfile, line.trim());
        continue;
      }
    }

    const item = /^\s*- (.*)$/.exec(line);
    if (item && (profilesIndent === undefined || indent <= profilesIndent)) {
      profilesIndent = undefined;
      currentProfile = undefined;
      current = {};
      devices.push(current);
      assignKey(current, item[1]);
      continue;
    }

    if (current !== undefined) {
      if (/^\s+profiles:\s*$/.test(line)) {
        profilesIndent = indent;
        currentProfile = undefined;
        current.profiles = [];
        continue;
      }
      profilesIndent = undefined;
      currentProfile = undefined;
      assignKey(current, line.trim());
    }
  }

  return devices.map((d) => {
    const device: HostSwitcherDevice = { id: String(d.id ?? '') };
    if (typeof d.url === 'string' && d.url !== '') device.url = d.url;
    if (typeof d.label === 'string' && d.label !== '') device.label = d.label;
    if (d.local === true) device.local = true;
    if (d.mode === 'data' || d.mode === 'shell') device.mode = d.mode;
    if (typeof d.defaultProfile === 'string' && d.defaultProfile !== '') device.defaultProfile = d.defaultProfile;
    if (typeof d.token === 'string') device.token = d.token;
    if (typeof d.tokenFile === 'string') device.tokenFile = d.tokenFile;
    if (typeof d.cookie === 'string') device.cookie = d.cookie;
    if (Array.isArray(d.profiles)) {
      device.profiles = (d.profiles as Array<Record<string, unknown>>).map(normalizeParsedProfile);
    }
    return device;
  });
}

function renderDevices(devices: HostSwitcherDevice[], indent: string): string[] {
  const out = [`${indent}devices:`];
  const pad = `${indent}  `;
  const field = `${indent}    `;
  const profPad = `${field}  `;
  const profField = `${profPad}  `;
  for (const d of devices) {
    out.push(`${pad}- id: ${quote(d.id)}`);
    if (d.label !== undefined) out.push(`${field}label: ${quote(d.label)}`);
    if (d.local === true) out.push(`${field}local: true`);
    if (d.defaultProfile !== undefined) out.push(`${field}defaultProfile: ${quote(d.defaultProfile)}`);
    if (d.mode !== undefined) out.push(`${field}mode: ${quote(d.mode)}`);
    if (d.url !== undefined) out.push(`${field}url: ${quote(d.url)}`);
    if (d.token !== undefined) out.push(`${field}token: ${quote(d.token)}`);
    if (d.tokenFile !== undefined) out.push(`${field}tokenFile: ${quote(d.tokenFile)}`);
    if (d.cookie !== undefined) out.push(`${field}cookie: ${quote(d.cookie)}`);
    if (Array.isArray(d.profiles) && d.profiles.length > 0) {
      out.push(`${field}profiles:`);
      for (const p of d.profiles) {
        out.push(`${profPad}- id: ${quote(p.id)}`);
        if (p.label !== undefined) out.push(`${profField}label: ${quote(p.label)}`);
        if (p.local === true) out.push(`${profField}local: true`);
        if (p.mode !== undefined) out.push(`${profField}mode: ${quote(p.mode)}`);
        out.push(`${profField}url: ${quote(p.url)}`);
        if (p.token !== undefined) out.push(`${profField}token: ${quote(p.token)}`);
        if (p.tokenFile !== undefined) out.push(`${profField}tokenFile: ${quote(p.tokenFile)}`);
        if (p.cookie !== undefined) out.push(`${profField}cookie: ${quote(p.cookie)}`);
      }
    }
  }
  return out;
}

/** 返回替换了 devices 段的新文本；找不到 host-switcher 行就报错。 */
export function writeHostSwitcherDevices(text: string, devices: HostSwitcherDevice[]): string {
  const lines = text.split(/\r?\n/);
  const block = findBlock(lines);
  if (block === undefined) throw new Error('cordis.patch.yml 里没有 dreammate-host-switcher 行');
  const slice = lines.slice(block.start, block.end);
  const di = slice.findIndex((line) => /^\s+devices:\s*$/.test(line));
  if (di < 0) throw new Error('dreammate-host-switcher 行里没有 devices: 段');
  const indent = /^(\s*)/.exec(slice[di])![1];
  const headerIndent = indent.length;
  let endIdx = di + 1;
  while (endIdx < slice.length) {
    const line = slice[endIdx];
    if (line.trim() === '') break;
    const cur = /^(\s*)/.exec(line)![1].length;
    if (cur <= headerIndent) break;
    endIdx += 1;
  }
  const replacement = renderDevices(devices, indent);
  const next = [
    ...lines.slice(0, block.start + di),
    ...replacement,
    ...lines.slice(block.start + endIdx),
  ];
  return next.join('\n');
}

function validateUrl(raw: string): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('--url 必须是绝对 http(s) 地址'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('--url 必须使用 http 或 https');
  if (url.username || url.password || url.search || url.hash) throw new Error('--url 不能带账号、查询串或片段');
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.href.replace(/\/$/, '');
}

function validateId(id: string, fieldName: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(id) || id.length > 64) {
    throw new Error(`${fieldName} ${JSON.stringify(id)} is invalid（字母数字开头，只用 A-Za-z0-9_.-，<=64 字符）`);
  }
}

function validateMode(raw: string | undefined): HostSwitcherMode | undefined {
  if (raw === undefined) return undefined;
  if (raw !== 'data' && raw !== 'shell') throw new Error('--mode 必须是 data 或 shell');
  return raw;
}

function validateLabel(label: string | undefined, fieldName: string): void {
  if (label !== undefined && (label.length === 0 || label.length > 128 || /[\u0000-\u001f]/.test(label))) {
    throw new Error(`${fieldName} 必须是非空、无控制字符、不超过 128 字符的文本`);
  }
}

function validateCreds(item: { token?: string; tokenFile?: string; cookie?: string }): void {
  const creds = [item.token, item.tokenFile, item.cookie].filter((v) => v !== undefined);
  if (creds.length > 1) throw new Error('--token / --token-file / --cookie 只能三选一');
}

function validateProfile(profile: HostSwitcherProfile): HostSwitcherProfile {
  validateId(profile.id, 'profile id');
  validateLabel(profile.label, '--profile-label');
  validateMode(profile.mode);
  validateCreds(profile);
  return { ...profile, url: validateUrl(profile.url) };
}

/** Same shape the host-switcher plugin's resolveHostSwitcherConfig enforces. */
function validateDevice(device: HostSwitcherDevice): HostSwitcherDevice {
  validateId(device.id, 'device id');
  validateLabel(device.label, '--label');
  validateMode(device.mode);
  validateCreds(device);
  if (Array.isArray(device.profiles) && device.profiles.length > 0) {
    const seen = new Set<string>();
    const profiles = device.profiles.map((p) => {
      const validated = validateProfile(p);
      if (seen.has(validated.id)) throw new Error(`profile id 已存在: ${validated.id}`);
      seen.add(validated.id);
      return validated;
    });
    if (device.defaultProfile !== undefined) {
      validateId(device.defaultProfile, '--default-profile');
      if (!seen.has(device.defaultProfile)) {
        throw new Error(`--default-profile ${device.defaultProfile} 不在 profiles 列表中`);
      }
    }
    return {
      ...device,
      ...(device.url !== undefined ? { url: validateUrl(device.url) } : {}),
      profiles,
    };
  }
  if (!device.url) throw new Error('设备需要 --url 或 profiles');
  return { ...device, url: validateUrl(device.url) };
}

function readFileOrDie(file: string): string {
  if (!existsSync(file)) throw new Error(`找不到 profile 的 cordis.patch.yml: ${file}`);
  return readFileSync(file, 'utf8');
}

export async function runHostSwitcherCli(argv: string[]): Promise<number> {
  try {
    const args = parseArgs({ args: argv, allowPositionals: true, strict: true, options: OPTIONS });
    const { values, positionals } = args;
    if (values.help || positionals.length === 0) { console.log(HOST_USAGE); return 0; }
    const command = positionals[0];
    const file = values['patch-file'] ?? (command === 'import' ? undefined : values.file)
      ?? hostSwitcherPatchFile(values.profile ?? process.env.DSH_PROFILE?.trim() ?? 'desk');
    const targetProfileId = values['target-profile'];
    const mode = validateMode(values.mode);

    if (command === 'list') {
      if (positionals.length !== 1) throw new Error('host list 不接受位置参数');
      const devices = parseHostSwitcherDevices(readFileOrDie(file));
      console.log(JSON.stringify({ file, devices }, null, 2));
      return 0;
    }

    if (command === 'add') {
      if (positionals.length !== 1) throw new Error('host add 不接受位置参数');
      if (!values.id || !values.url) throw new Error('host add 需要 --id 和 --url');
      const text = readFileOrDie(file);
      const devices = parseHostSwitcherDevices(text);

      if (targetProfileId !== undefined) {
        const newProfile = validateProfile({
          id: targetProfileId,
          url: values.url,
          ...(values['profile-label'] !== undefined ? { label: values['profile-label'] } : {}),
          ...(values.local ? { local: true } : {}),
          ...(mode !== undefined ? { mode } : {}),
          ...(values.token !== undefined ? { token: values.token } : {}),
          ...(values['token-file'] !== undefined ? { tokenFile: values['token-file'] } : {}),
          ...(values.cookie !== undefined ? { cookie: values.cookie } : {}),
        });
        const existingIndex = devices.findIndex((d) => d.id === values.id);
        let next: HostSwitcherDevice[];
        let promotedFromFlat = false;
        if (existingIndex < 0) {
          const device = validateDevice({
            id: values.id,
            ...(values.label !== undefined ? { label: values.label } : {}),
            ...(values.local ? { local: true } : {}),
            defaultProfile: values['default-profile'] ?? targetProfileId,
            profiles: [newProfile],
          });
          next = [...devices, device];
        } else {
          const existing = devices[existingIndex];
          let existingProfiles: HostSwitcherProfile[];
          let defaultProfile = existing.defaultProfile;
          if (Array.isArray(existing.profiles) && existing.profiles.length > 0) {
            existingProfiles = [...existing.profiles];
          } else {
            promotedFromFlat = true;
            const promotedId = existing.defaultProfile ?? 'default';
            if (promotedId === targetProfileId) {
              throw new Error(`profile id 已存在: ${targetProfileId}（原有平铺设备已占默认 id ${promotedId}）`);
            }
            existingProfiles = [{
              id: promotedId,
              label: existing.label ?? promotedId,
              url: existing.url ?? '',
              ...(existing.local ? { local: true } : {}),
              ...(existing.mode ? { mode: existing.mode } : {}),
              ...(existing.token !== undefined ? { token: existing.token } : {}),
              ...(existing.tokenFile !== undefined ? { tokenFile: existing.tokenFile } : {}),
              ...(existing.cookie !== undefined ? { cookie: existing.cookie } : {}),
            }];
            defaultProfile = promotedId;
          }
          if (existingProfiles.some((p) => p.id === targetProfileId)) {
            throw new Error(`profile id 已存在: ${values.id}/${targetProfileId}`);
          }
          const updated: HostSwitcherDevice = validateDevice({
            id: existing.id,
            ...(values.label !== undefined ? { label: values.label } : existing.label !== undefined ? { label: existing.label } : {}),
            ...(existing.local || values.local ? { local: true } : {}),
            defaultProfile: values['default-profile'] ?? defaultProfile,
            profiles: [...existingProfiles, newProfile],
          });
          next = devices.map((d, i) => (i === existingIndex ? updated : d));
        }
        writeFileSync(file, writeHostSwitcherDevices(text, next), 'utf8');
        console.log(JSON.stringify({ ok: true, file, promotedFromFlat, devices: next }, null, 2));
        return 0;
      }

      if (devices.some((d) => d.id === values.id)) throw new Error(`device id 已存在: ${values.id}`);
      const device: HostSwitcherDevice = {
        id: values.id,
        url: values.url,
        ...(values.label !== undefined ? { label: values.label } : {}),
        ...(values.local ? { local: true } : {}),
        ...(mode !== undefined ? { mode } : {}),
        ...(values.token !== undefined ? { token: values.token } : {}),
        ...(values['token-file'] !== undefined ? { tokenFile: values['token-file'] } : {}),
        ...(values.cookie !== undefined ? { cookie: values.cookie } : {}),
      };
      const next = [...devices, validateDevice(device)];
      writeFileSync(file, writeHostSwitcherDevices(text, next), 'utf8');
      console.log(JSON.stringify({ ok: true, file, devices: next }, null, 2));
      return 0;
    }

    if (command === 'remove') {
      if (positionals.length !== 2 || !positionals[1]) throw new Error('host remove 需要 <id>');
      const id = positionals[1]!;
      const text = readFileOrDie(file);
      const devices = parseHostSwitcherDevices(text);

      if (targetProfileId !== undefined) {
        const idx = devices.findIndex((d) => d.id === id);
        if (idx < 0) throw new Error(`没有这个设备: ${id}`);
        const dev = devices[idx];
        if (!Array.isArray(dev.profiles) || dev.profiles.length === 0) {
          throw new Error(`设备 ${id} 没有嵌套 profiles；如需删除整台设备请省略 --target-profile`);
        }
        const remaining = dev.profiles.filter((p) => p.id !== targetProfileId);
        if (remaining.length === dev.profiles.length) throw new Error(`设备 ${id} 下没有这个 profile: ${targetProfileId}`);
        if (remaining.length === 0) {
          throw new Error(`不能删除设备 ${id} 的最后一个 profile；如需删除整台设备请执行 host remove ${id}`);
        }
        const nextDefault = dev.defaultProfile === targetProfileId ? remaining[0].id : dev.defaultProfile;
        const updated: HostSwitcherDevice = { ...dev, defaultProfile: nextDefault, profiles: remaining };
        const next = devices.map((d, i) => (i === idx ? updated : d));
        writeFileSync(file, writeHostSwitcherDevices(text, next), 'utf8');
        console.log(JSON.stringify({ ok: true, file, devices: next }, null, 2));
        return 0;
      }

      const next = devices.filter((d) => d.id !== id);
      if (next.length === devices.length) throw new Error(`没有这个设备: ${id}`);
      writeFileSync(file, writeHostSwitcherDevices(text, next), 'utf8');
      console.log(JSON.stringify({ ok: true, file, devices: next }, null, 2));
      return 0;
    }

    if (command === 'local') {
      if (positionals.length !== 2 || !positionals[1]) throw new Error('host local 需要 <id>');
      const id = positionals[1]!;
      const text = readFileOrDie(file);
      const devices = parseHostSwitcherDevices(text);
      const targetDevice = devices.find((d) => d.id === id);
      if (!targetDevice) throw new Error(`没有这个设备: ${id}`);
      if (targetProfileId !== undefined) {
        if (!targetDevice.profiles?.some((p) => p.id === targetProfileId)) {
          throw new Error(`设备 ${id} 下没有这个 profile: ${targetProfileId}`);
        }
      }
      const next = devices.map((d) => {
        const isTarget = d.id === id;
        if (Array.isArray(d.profiles) && d.profiles.length > 0) {
          const localProfileId = targetProfileId ?? d.defaultProfile ?? d.profiles[0].id;
          const profiles = d.profiles.map((p) => ({
            ...p,
            local: isTarget && p.id === localProfileId ? true : undefined,
          }));
          return {
            ...d,
            local: isTarget ? true : undefined,
            profiles,
          };
        }
        return isTarget ? { ...d, local: true } : (d.local ? { ...d, local: undefined } : d);
      });
      writeFileSync(file, writeHostSwitcherDevices(text, next), 'utf8');
      console.log(JSON.stringify({ ok: true, file, devices: next }, null, 2));
      return 0;
    }

    if (command === 'discover') {
      if (positionals.length !== 1) throw new Error('host discover 不接受位置参数');
      const sources = values.source ?? 'all';
      if (!['tailnet', 'nodes', 'all'].includes(sources)) throw new Error('--source 必须是 tailnet、nodes 或 all');
      const ports = (values.ports ?? DEFAULT_DISCOVER_PORTS.join(',')).split(',').map((s) => Number(s.trim()));
      if (ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)) throw new Error('--ports 必须是 1–65535 的逗号分隔端口');
      const text = readFileOrDie(file);
      const current = parseHostSwitcherDevices(text);
      const configuredHosts = new Set<string>();
      for (const d of current) {
        if (d.url) { try { configuredHosts.add(new URL(d.url).hostname); } catch { /* ignore */ } }
        for (const p of d.profiles ?? []) {
          try { configuredHosts.add(new URL(p.url).hostname); } catch { /* ignore */ }
        }
      }
      const candidates = await discoverHostCandidates({
        sources: sources as 'tailnet' | 'nodes' | 'all', ports, configuredHosts,
      });
      if (values.add !== true) {
        console.log(JSON.stringify({ candidates }, null, 2));
        return 0;
      }
      const take = candidates.filter((c) => c.dshPorts.length > 0 && !c.configured);
      const next = [...current];
      const added: string[] = [];
      for (const c of take) {
        if (next.some((d) => d.id === c.id)) continue;
        if (!c.suggestedUrl) continue;
        next.push(validateDevice({
          id: c.id,
          label: c.label,
          url: c.suggestedUrl,
          ...(c.suggestedMode ? { mode: c.suggestedMode } : {}),
        }));
        added.push(c.id);
      }
      if (added.length > 0) writeFileSync(file, writeHostSwitcherDevices(text, next), 'utf8');
      console.log(JSON.stringify({ ok: true, file, added, candidates }, null, 2));
      return 0;
    }

    if (command === 'import') {
      if (positionals.length !== 1) throw new Error('host import 不接受位置参数');
      if (!values.file) throw new Error('host import 需要 --file FILE（- 从 stdin 读）');
      const inputText = values.file === '-' ? await stdinText() : readFileSync(values.file, 'utf8');
      let parsed: unknown;
      try { parsed = JSON.parse(inputText); } catch { throw new Error('import 文件不是合法 JSON'); }
      const incoming = normalizeImportDevices(parsed);
      const text = readFileOrDie(file);
      const current = parseHostSwitcherDevices(text);
      const byId = new Map(current.map((d) => [d.id, d]));
      const added: string[] = [];
      const replaced: string[] = [];
      const skipped: string[] = [];
      for (const raw of incoming) {
        const device = validateDevice(raw);
        if (byId.has(device.id)) {
          if (values.replace !== true) { skipped.push(device.id); continue; }
          byId.set(device.id, device); replaced.push(device.id);
        } else {
          byId.set(device.id, device); added.push(device.id);
        }
      }
      if (added.length + replaced.length > 0) writeFileSync(file, writeHostSwitcherDevices(text, [...byId.values()]), 'utf8');
      console.log(JSON.stringify({ ok: true, file, added, replaced, skipped, devices: [...byId.values()] }, null, 2));
      return 0;
    }

    throw new Error('host 子命令必须是 list、add、remove、local、discover 或 import');
  } catch (error) {
    cliError(error instanceof Error ? error.message : String(error), 'INVALID_ARGUMENT');
    return 2;
  }
}

async function stdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 批量导入接受的三种形状：设备数组 / {devices:[...]} / discover 输出 {candidates:[...]}。 */
export function normalizeImportDevices(value: unknown): HostSwitcherDevice[] {
  let rows: unknown[];
  if (Array.isArray(value)) rows = value;
  else if (isRecord(value) && Array.isArray(value.devices)) rows = value.devices;
  else if (isRecord(value) && Array.isArray(value.candidates)) {
    rows = (value.candidates as unknown[]).map((raw) => {
      if (!isRecord(raw)) return raw;
      const url = typeof raw.suggestedUrl === 'string' ? raw.suggestedUrl
        : Array.isArray(raw.dshPorts) && raw.dshPorts.length > 0 ? `http://${String(raw.ipv4)}:${String(raw.dshPorts[0])}` : undefined;
      return {
        id: raw.id,
        label: raw.label,
        ...(url ? { url } : {}),
        ...(raw.suggestedMode === 'shell' ? { mode: 'shell' } : {}),
      };
    }).filter((r) => isRecord(r) && typeof r.url === 'string');
  } else throw new Error('import 输入必须是设备数组、{devices:[...]} 或 discover 输出的 {candidates:[...]}');
  return rows.map((raw, i) => {
    if (!isRecord(raw)) throw new Error(`import 第 ${i} 条不是对象`);
    const dev: HostSwitcherDevice = { id: String(raw.id ?? '') };
    if (typeof raw.url === 'string') dev.url = raw.url;
    if (typeof raw.label === 'string') dev.label = raw.label;
    if (raw.local === true) dev.local = true;
    if (raw.mode === 'data' || raw.mode === 'shell') dev.mode = raw.mode;
    if (typeof raw.defaultProfile === 'string') dev.defaultProfile = raw.defaultProfile;
    if (typeof raw.token === 'string') dev.token = raw.token;
    if (typeof raw.tokenFile === 'string') dev.tokenFile = raw.tokenFile;
    if (typeof raw.cookie === 'string') dev.cookie = raw.cookie;
    if (Array.isArray(raw.profiles)) {
      dev.profiles = raw.profiles.map((p, pi) => {
        if (!isRecord(p)) throw new Error(`import 第 ${i} 条的 profiles[${pi}] 不是对象`);
        return normalizeParsedProfile(p);
      });
    }
    return dev;
  });
}
