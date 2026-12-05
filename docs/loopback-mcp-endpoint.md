# 常驻网关的本机 Streamable HTTP MCP 端点

本文说明 `dreammate-node` 守护进程（默认 `http://127.0.0.1:36908`）自带的 MCP 入口 `POST /mcp`。
它的目的只有一个：**让本机 Agent 直接复用已经常驻的网关，不再为每个会话拉起一个
`dreammate-node mcp` stdio 桥接进程**。

## 1. 端点契约

| 项 | 值 |
| --- | --- |
| 路径 | `POST /mcp`（精确到路径；`/mcp/sources*` 仍是需要回环的管理接口） |
| 协议 | MCP Streamable HTTP，JSON 响应（`enableJsonResponse: true`） |
| 会话 | 无状态：`sessionIdGenerator: undefined`，响应不带 `Mcp-Session-Id`，每个 POST 独立处理 |
| 鉴权 | **不需要 Bearer token**；靠回环来源校验（见下） |
| 工具 | 与 stdio 桥接相同的渐进发现元工具；**始终隐藏 `dreammate_access`** |
| `@client` | 常驻进程没有“某个会话的私有 MCP”，因此该伪节点在本入口为空；需要私有来源时继续用 stdio |
| 方法 | `initialize`、`notifications/initialized`、`ping`、`tools/list`、`tools/call` 等；未知方法（如 `server/discover`）返回 JSON-RPC `-32601` |

最小烟测（升级并重启守护进程后执行）：

```bash
curl -sS -X POST http://127.0.0.1:36908/mcp \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}'
```

`tools/list` 与 `tools/call` 可照常发送；`initialize` 不需要保存会话 id。

## 2. 安全边界

这四层同时生效，缺一不可：

1. **回环来源**：`resolveRequestOrigin()` 判定。公网、LAN、Tailnet 地址一律 403；
   回环但带 `x-forwarded-for` / `x-real-ip` 的请求也按非本机处理，避免反向代理把公网流量伪装成本机。
2. **拒绝浏览器 Origin**：任何 `Origin` 头都返回 403，阻断网页侧跨站请求。
3. **DNS rebinding 防护**：SDK 的 `enableDnsRebindingProtection` + `allowedHosts`，
   只接受 `127.0.0.1:<实际端口>`、`localhost:<实际端口>`、`[::1]:<实际端口>` 三个 Host。
4. **本机管理工具隔离**：`dreammate_access`（公网开关与明文 token）只属于 stdio 入口和
   `dreammate-node access`；本入口不把它列入工具清单，调用也返回错误。公网 HTTP 入口依旧不暴露明文 token。

约束：本端点**不是**公网入口。即使请求带公网 token，非回环来源也到不了 `/mcp`；
需要跨设备访问时，仍使用 `dreammate-node mcp --transport http --port 8787 --api-key TOKEN`
配合 `dreammate-node tunnel`，不要试图把 36908 的 `/mcp` 映射出去。

请求体上限 10 MiB；非 POST 返回 405，未知路径返回 404。

## 3. 与另外两种入口的差异

| 入口 | 进程数 | 鉴权 | 私有 `@client` | `dreammate_access` | 适用 |
| --- | --- | --- | --- | --- | --- |
| `dreammate-node mcp`（stdio） | 每会话 1 个 | 由宿主管理 | 支持（读 `~/.1agents/mcp-client.json`） | 默认可见 | 远程网关、私有来源、需要访问控制 |
| `dreammate-node mcp --transport http`（8787） | 1 个额外进程 | Bearer token | 支持 | 隐藏 | 临时隧道 / 跨设备调试 |
| 常驻网关 `POST /mcp`（36908） | **0** | 无 token，仅回环 | 不支持 | 隐藏 | 本机 ACP / CLI / 编辑器直连 |

## 4. 客户端切换方式（由用户确认后再改）

以下内容只是**推荐配置**，本次改造没有写入任何全局配置，也没有重启守护进程。

### Antigravity / agy

`~/.gemini/config/mcp_config.json`（`antigravity/mcp_config.json` 是它的软链）：

```json
{
  "mcpServers": {
    "dreammate-node": { "url": "http://127.0.0.1:36908/mcp" }
  }
}
```

### Claude

`~/.claude.json` 或项目 `.mcp.json`（本机已有 `type: "http"` 的 context7 条目可参照）：

```json
{
  "mcpServers": {
    "dreammate-node": {
      "type": "http",
      "url": "http://127.0.0.1:36908/mcp"
    }
  }
}
```

### Codex

`~/.codex/config.toml`：

```toml
[mcp_servers.dreammate-node]
url = "http://127.0.0.1:36908/mcp"
enabled = true
```

不再需要 `bearer_token_env_var`；本端点不校验 token。

### DSH / ACP 会话注入

`packages/dsh-plugin` 的 `oneagentsAcpMcp` 提供者默认仍是 stdio。升级守护进程后，
由运维显式打开 HTTP（二选一），才会把每个会话的 stdio 桥接替换成 HTTP 描述符：

- 插件 row 配置：`acpMcpTransport: "http"`
- 环境变量：`DREAMMATE_ACP_MCP_TRANSPORT=http`

远程 `serviceUrl` 或非 HTTP 能力的 Agent 自动保留 stdio 兜底。

## 5. 升级与回退步骤（需要用户/总管确认后执行）

1. 在仓库执行 `npm run build`（生成含新路由的 `dist`）。
2. 由用户确认后再重启 `:36908` 守护进程（macOS launchd 示例）：
   `launchctl kickstart -k gui/$(id -u)/work.dreammate.node`，然后 `dreammate-node status`。
3. 执行上面的 `curl` 烟测，确认返回 `result.protocolVersion`。
4. 逐个切换客户端配置；保留原 stdio 条目作为回退，验证工具列表和一次 `dreammate_search_tools` 调用。
5. 回退：把客户端配置改回 `command/args` 形式；插件把 `acpMcpTransport` 设回 `stdio`（或删除环境变量）。
   守护进程无需再次重启即可回退客户端。

## 6. 需要保留 stdio 的场景

- Agent 声明 `mcpCapabilities.http === false`，或配置 schema 不支持 HTTP MCP。
- 通过 `--agent` 指向非回环网关。
- 需要 `node: "@client"` 私有 MCP 来源（每个会话独立 Token 身份）。
- 需要 `dreammate_access` 查看/轮换公网 token。
- 只支持旧版 HTTP+SSE（非 Streamable HTTP）的客户端。
