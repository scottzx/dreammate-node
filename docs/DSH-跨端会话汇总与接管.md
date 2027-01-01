# DSH 跨端会话汇总与接管（Mac + Windows/WSL → :3080 一个界面）

> 状态：**已落地并实测通过**　日期：2026-12-05
> 关联：[DSH-移动端工具调用精简设计.md](./DSH-移动端工具调用精简设计.md)、[DSH-远程控制架构选型.md](./DSH-远程控制架构选型.md)
> 一句话结论：`:3080` 这个界面**已经**能派活接管第二端并看回结果；缺的是「两端会话并排看」，
> 这一层用 `1session serve`（session-registry）+ 一个本地聚合服务 `session-hub` 补齐。

---

## 1. 问题

两台电脑各跑各的 DSH：

| 机器 | 节点 | DSH | 对外地址 |
| --- | --- | --- | --- |
| Mac 笔记本 | `scott-mac`（100.88.227.56） | 桌面档 Host | `tailscale serve :3080 → 127.0.0.1:3466`（手机也走这个） |
| Windows 电脑 · WSL | `scott-pc-wsl`（100.75.225.56） | `dsh --profile web`（systemd `dsh.service`） | `socat :3088 → 127.0.0.1:3080` |

DSH 的会话列表**只属于一台机器的 Host**，所以两边的会话天然割裂；同时跨端派单因为版本错位一直失败。

---

## 2. 现状核实（全部为实测，附复现命令）

| 事实 | 证据 |
| --- | --- |
| `:3080` 是 Mac 的桌面 Host Web GUI | `tailscale serve status` → `:3080 → 127.0.0.1:3466` |
| 手机与桌面共用同一份 Host，没有「手机专属层」 | `docs/DSH-移动端工具调用精简设计.md` §2.1 |
| 桌面 profile 已挂 A2A 工作台面板 `/workbench/ui`，指向本机 `a2a-gateway`(36814) | `~/.dsh/profiles/desktop/cordis.patch.yml:244` |
| 跨端 remote **早就登记好了**：`remotes.wsl-dsh → http://100.75.225.56:3088` | `~/.config/1agents/a2a-gateway.json` |
| 目标 `legacy:wsl-dsh` 健康检查 `reachable / ready` | `a2a_target_list`（`targetStatus: ready`） |
| 网关里有 `session_registry` 这一类服务，端口 7777 是约定端口 | `@1agents/dreammate-network` `types.ts` / `protocol.md` |
| WSL 上原本**没有** session-registry（82 个 DSH 会话无法被读到） | `ssh scott-pc-wsl 'ls ~/.dsh/sessions'` → 82 个；`ss -ltn` 无 7777 |

---

## 3. 两个真实故障（都挡住了「接管」）

### 3.1 跨端派单被元数据白名单挡下

```
Unknown metadata.1agents field: execution
```

* 发送端：Mac `@1agents/acp-service` **1.1.17**，在 `metadata.1agents` 里附带 `execution:{jobId,attemptId}` 做关联。
* 接收端：WSL web profile 的 `@1agents/acp-service` **0.9.0**，白名单是
  `['cwd','agentPreset','workspace','preflight','resultContract','roleLockPath']` —— 不认识 `execution`。
  校验点在 `dist/src/a2a/executor.js`（`RequestMalformedError`）。

### 3.2 升到 1.1.1 后路由根本没挂上（405）

升包 + 重启 `dsh.service` 后，报 `POST /a2a → 405 Method Not Allowed (allow: GET, HEAD)`：
`/a2a` 落到了 DSH 的**静态资源处理器**——插件的路由压根没注册。

真因在启动日志里：

```
oneagents-acp (@1agents/acp-service): TypeError: fetch failed
Error: connect ECONNREFUSED 127.0.0.1:36812
```

`36812` 是 `acp-service serve`（ACP runtime bridge）的默认端口。新版插件初始化时要连它，
WSL 上**从来没跑过这个 bridge**，于是插件 init 失败 → A2A 路由没注册 → 卡片 404 → 消息发送 405。

> 对照组：Mac 上 `36812` 是 `acp-service serve` 在跑（pid 93347）。WSL 缺的就是这一个。

---

## 4. 落地清单（已执行）

### 4.1 WSL（`scott-pc-wsl`）

| 动作 | 说明 |
| --- | --- |
| 装 `@1agents/session-reader@0.12.9` | 提供 `1session serve` |
| 升 web profile 的 `@1agents/acp-service` 0.9.0 → **1.1.1** | 旧包备份为 `node_modules/@1agents/acp-service.bak-0.9.0`；依赖用临时目录 `npm i` 后合并拷入，不动 DSH profile 的其它包 |
| 新增 `acp-bridge.service`（systemd） | `acp-service serve --port 36812 --host 127.0.0.1`，插件初始化前置条件 |
| 新增 `session-registry.service`（systemd） | `1session serve --port 7777 --host 0.0.0.0 --token $REGISTRY_TOKEN`，token 存 `~/.config/1agents/session-registry.env`（0600） |
| `systemctl restart dsh.service` | 两次（换包后一次、补 bridge 后一次） |

验证：`GET /.well-known/agent-card.json` → 200，卡片声明
`supportedInterfaces: [{url: "http://100.75.225.56:3088/a2a", protocolBinding: "JSONRPC", protocolVersion: "1.0"}]`。

### 4.2 Mac（`scott-mac`）

| 动作 | 说明 |
| --- | --- |
| `work.1agents.session-registry`（launchd） | `1session serve --port 7777 --host 127.0.0.1`；plist 里必须写死 `node` 解释器路径，否则 shebang `#!/usr/bin/env node` 在 launchd 的 PATH 下会 127 退出 |
| `work.1agents.session-hub`（launchd） | `node tools/session-hub/index.mjs`，监听 `127.0.0.1:36960` |
| `~/.config/1agents/session-hub.json`（0600） | 两个节点的地址与 WSL 侧 token |

### 4.3 聚合服务 `tools/session-hub`

见 [`tools/session-hub/README.md`](../tools/session-hub/README.md)。要点：

* `GET /api/sessions?limit=&node=&q=` → 两端会话合并、按更新时间倒序；
* `GET /api/sessions/{node}/{id}?turns=1` → 单会话详情（透传到该节点自己的 registry）；
* `POST /api/dispatch` → 走本机 dreammate 网关 `mcp-a2a-approval.a2a_task_dispatch`；
* `GET /` → 一个极简 HTML 兜底视图。

---

## 5. 验收记录（真实数据）

跨端派单（Mac 发起 → WSL 执行 → 回流 Mac）：

| 项 | 值 |
| --- | --- |
| jobId | `80f571e2-c9af-4f08-9356-60e2b260703c` |
| taskId / contextId | `b8ba73a1-2789-4246-bbd9-3dcb3256f3cd` / `15307b00-64a4-4d78-afb6-fe2ad76c5ddf` |
| 远端会话 | `session-ceba0f6a-4376-4e33-aa87-1fe02517df13`（WSL，preset `oneagents-acp-codex`） |
| 状态 | `submissionStatus: accepted` → `executionStatus: completed`，`stale: false` |
| 回流摘要 | 「hostname：Scott-PC；uname -sr：Linux 6.18.58.1-microsoft-standard-WSL2；当前时间：2026-12-05 18:08:38 CST；……当前机器：WSL2」 |
| 跨端读回 | `session://scott-pc-wsl/dsh/ceba0f6a-4376-4e33-aa87-1fe02517df13` 可经 hub 读到 |

合并列表实测（`/api/sessions?limit=8`）两端会话按时间交错出现，例如：

```
12-05T10:34  [Mac 笔记本]      我有系统移动端的房子都有问
12-05T10:10  [Mac 笔记本]      session-5c8d3e05-…
12-05T10:09  [Mac 笔记本]      英伟达Spark官方部署文档
12-05T10:08  [Windows 电脑·WSL] 只读烟测，不修改任何文件、…
12-05T10:08  [Mac 笔记本]      审查 PR #113 遥测路由与界面
```

---

## 6. 怎么用

1. **看两端会话**：打开 `:3080`，左栏「跨端会话」页面；或直接浏览器开 `http://127.0.0.1:36960/`。
2. **接管第二端**：`:3080` 的 A2A 工作台（`/workbench/ui`）里向目标 `wsl-dsh` 派单；
   或由 `POST /api/dispatch` 触发，结果回流到任务台。

---

## 7. 风险与遗留

| 事项 | 说明 |
| --- | --- |
| WSL 的 `:3080/:3088` **不是**给 Mac 用的 A2A 入口 | 它是 Windows 那台电脑自己的 DSH Web 界面；Mac 侧走 `:3080`（桌面 Host） |
| WSL web profile 的 acp-service 是**手动换包** | 以后 bundle 重新同步可能覆盖回 0.9.0；届时需重跑 §4.1 的换包步骤 |
| WSL 上的 token 出现在进程参数里 | `ps` 可见（同机用户可见）；token 只保护只读会话索引，文件本身 0600 |
| WSL 仍有 `dsh-client-ui-task-board` 报错 | `session/list failed`，与本次改动无关，是该插件自身的旧 bug |
| hub 未做鉴权 | 只监听回环，且 CORS 为 `*`；若将来要对外发布，必须先加鉴权 |

## 8. 回滚

```sh
# WSL：换回旧包并重启
mv ~/.dsh/profiles/web/node_modules/@1agents/acp-service.bak-0.9.0 \
   ~/.dsh/profiles/web/node_modules/@1agents/acp-service
sudo systemctl restart dsh.service
sudo systemctl disable --now session-registry.service acp-bridge.service

# Mac：停掉新增的两个常驻服务
launchctl unload ~/Library/LaunchAgents/work.1agents.session-registry.plist
launchctl unload ~/Library/LaunchAgents/work.1agents.session-hub.plist
rm ~/.config/1agents/session-hub.json
```
