#!/usr/bin/env node
// session-hub —— 把多台机器的 DSH 会话汇总成一个本地接口，并提供跨端派活入口。
//
// 设计约束（都是这台机器上实测出来的）：
//   * 每个节点的会话由它自己的 `1session serve`（session-registry，端口 7777）提供，
//     只读、GET-only、按节点自己索引本机 ~/.dsh/sessions。
//   * 远端节点用 Bearer token 保护；token 只存在本机配置文件里（0600），不外泄给前端。
//   * 派活走本机 dreammate 网关的 `mcp-a2a-approval.a2a_task_dispatch`，不自己造协议。
//
// 启动：node tools/session-hub/index.mjs
// 配置：~/.config/1agents/session-hub.json（见同目录 README）

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

const CONFIG_PATH = process.env.SESSION_HUB_CONFIG
    ?? join(homedir(), '.config', '1agents', 'session-hub.json');
const PORT = Number(process.env.SESSION_HUB_PORT ?? 36960);
const HOST = process.env.SESSION_HUB_HOST ?? '127.0.0.1';
// 本机 dreammate 常驻网关（只允许回环来源，无需 token）。
const GATEWAY = process.env.DREAMMATE_GATEWAY ?? 'http://127.0.0.1:36908';

let config = { nodes: [] };

async function loadConfig() {
    config = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
    config.nodes ??= [];
    return config;
}

function authHeader(node) {
    return node.token ? { Authorization: `Bearer ${node.token}` } : {};
}

/** 单个节点的会话列表；失败不拖垮整体，返回 error 由上层标注。 */
async function listNodeSessions(node, limit) {
    const started = Date.now();
    const url = new URL(`${node.url}/v1/sessions`);
    url.searchParams.set('limit', String(limit));
    try {
        const response = await fetch(url, {
            headers: authHeader(node),
            signal: AbortSignal.timeout(node.timeoutMs ?? 8000),
        });
        if (!response.ok)
            throw new Error(`HTTP ${response.status}`);
        const body = await response.json();
        return {
            node: node.id,
            label: node.label ?? node.id,
            ok: true,
            latencyMs: Date.now() - started,
            sessions: (body.sessions ?? []).map((session) => ({
                ...session,
                node: body.node ?? node.id,
                nodeLabel: node.label ?? node.id,
            })),
        };
    } catch (error) {
        return {
            node: node.id,
            label: node.label ?? node.id,
            ok: false,
            latencyMs: Date.now() - started,
            error: error instanceof Error ? error.message : String(error),
            sessions: [],
        };
    }
}

/** 单个会话的详情（overview + turns），透传到对应节点。 */
async function readSession(nodeId, sessionId, { turns, maxChars } = {}) {
    const node = config.nodes.find((item) => item.id === nodeId);
    if (!node)
        throw Object.assign(new Error(`unknown node: ${nodeId}`), { status: 404 });
    const base = new URL(`${node.url}/v1/sessions/${encodeURIComponent(sessionId)}`);
    if (turns)
        base.pathname += '/turns';
    if (maxChars)
        base.searchParams.set('maxChars', String(maxChars));
    const response = await fetch(base, {
        headers: authHeader(node),
        signal: AbortSignal.timeout(node.timeoutMs ?? 12000),
    });
    if (!response.ok)
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    return response.json();
}

/** 通过本机 dreammate 网关派活到远端节点（A2A）。 */
async function dispatch({ remote, cwd, prompt, title, agentPreset, originSessionId }) {
    const response = await fetch(`${GATEWAY}/services/mcp-a2a-approval/invoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            method: 'mcp-a2a-approval.a2a_task_dispatch',
            params: { remote, cwd, prompt, title, agentPreset, originSessionId },
        }),
        signal: AbortSignal.timeout(20000),
    });
    const body = await response.json().catch(() => ({}));
    return { status: response.status, body };
}

const PAGE = `<!doctype html>
<html lang="zh"><head><meta charset="utf-8"><title>跨端会话</title>
<style>
 body{font:14px/1.6 -apple-system,system-ui,sans-serif;margin:0;padding:16px;background:#0f1115;color:#e6e6e6}
 h1{font-size:16px;margin:0 0 12px}
 .n{background:#171a21;border:1px solid #262b36;border-radius:8px;padding:8px 12px;margin-bottom:10px}
 .row{display:flex;gap:10px;padding:6px 0;border-top:1px solid #232833}
 .t{color:#9aa4b2;font-size:12px}
 code{background:#232833;padding:1px 5px;border-radius:4px}
</style></head><body>
<h1>跨端会话（Mac + WSL）</h1>
<div id="out">加载中…</div>
<script>
fetch('/api/sessions?limit=60').then(r=>r.json()).then(d=>{
  document.getElementById('out').innerHTML = d.nodes.map(n=>
    '<div class="n"><b>'+n.label+'</b> <span class="t">'+(n.ok?n.sessions.length+' 个会话':'不可达: '+n.error)+'</span>'+
    n.sessions.map(s=>'<div class="row"><span class="t">'+(s.updatedAt||'').slice(0,16)+'</span>'+
      '<span>'+(s.title||'(无标题)')+'</span><span class="t">'+s.workspace+'</span></div>').join('')+
    '</div>').join('');
}).catch(e=>document.getElementById('out').textContent='失败: '+e);
</script></body></html>`;

function sendJson(response, status, body) {
    const payload = JSON.stringify(body);
    response.writeHead(status, {
        'content-type': 'application/json; charset=utf-8',
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type',
        'access-control-allow-methods': 'GET,POST,OPTIONS',
    });
    response.end(payload);
}

async function readBody(request) {
    const chunks = [];
    for await (const chunk of request)
        chunks.push(chunk);
    if (chunks.length === 0)
        return {};
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

const server = createServer((request, response) => {
    void (async () => {
        const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
        if (request.method === 'OPTIONS') {
            response.writeHead(204, {
                'access-control-allow-origin': '*',
                'access-control-allow-headers': 'content-type',
                'access-control-allow-methods': 'GET,POST,OPTIONS',
            });
            return response.end();
        }
        try {
            if (url.pathname === '/' || url.pathname === '/index.html') {
                response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
                return response.end(PAGE);
            }
            if (url.pathname === '/api/sessions') {
                const limit = Number(url.searchParams.get('limit') ?? 40);
                const only = url.searchParams.get('node');
                const nodes = only ? config.nodes.filter((node) => node.id === only) : config.nodes;
                const results = await Promise.all(nodes.map((node) => listNodeSessions(node, limit)));
                let sessions = results.flatMap((result) => result.sessions);
                const query = url.searchParams.get('q')?.trim();
                if (query) {
                    const needle = query.toLowerCase();
                    sessions = sessions.filter((session) =>
                        `${session.title ?? ''} ${session.workspace ?? ''}`.toLowerCase().includes(needle));
                }
                sessions.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')));
                return sendJson(response, 200, { nodes: results, sessions, count: sessions.length });
            }
            const detail = /^\/api\/sessions\/([^/]+)\/([^/]+)$/.exec(url.pathname);
            if (detail) {
                const body = await readSession(detail[1], detail[2], {
                    turns: url.searchParams.get('turns') === '1',
                    maxChars: url.searchParams.get('maxChars') ?? undefined,
                });
                return sendJson(response, 200, body);
            }
            if (url.pathname === '/api/nodes') {
                const results = await Promise.all(config.nodes.map((node) => listNodeSessions(node, 1)));
                return sendJson(response, 200, { nodes: results });
            }
            if (url.pathname === '/api/dispatch' && request.method === 'POST') {
                const body = await readBody(request);
                if (!body.remote || !body.prompt || !body.cwd)
                    return sendJson(response, 400, { error: 'remote / cwd / prompt are required' });
                const result = await dispatch(body);
                return sendJson(response, result.status === 200 ? 200 : 502, result);
            }
            return sendJson(response, 404, { error: `no route: ${url.pathname}` });
        } catch (error) {
            const status = error.status ?? 500;
            return sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
        }
    })();
});

await loadConfig();
server.listen(PORT, HOST, () => {
    console.log(`session-hub listening on http://${HOST}:${PORT}`);
    console.log(`nodes: ${config.nodes.map((node) => `${node.id}(${node.url})`).join(', ')}`);
});
