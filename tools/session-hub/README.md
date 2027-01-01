# session-hub —— 跨端会话汇总服务

把 **多台机器的 DSH 会话**汇总成一个本地 HTTP 接口，并提供跨端派活入口。
它解决的问题：DSH 的会话列表只属于**一台机器的 Host**，所以「笔记本上看到的」和「另一台电脑上跑的」天然割裂；
这个服务把每个节点自己索引的会话汇到一起，再挂回 :3080 那个界面。

## 数据从哪来

每个节点自己跑一个 `1session serve`（也就是 DreamMate 网络里的 `session-registry` 服务，端口 7777）：

| 节点 | 地址 | 说明 |
| --- | --- | --- |
| scott-mac | `http://127.0.0.1:7777` | 本机，索引 `~/.dsh/sessions` |
| scott-pc-wsl | `http://100.75.225.56:7777` | 另一台电脑的 WSL，**必须带 token** |

`1session serve` 是只读服务（只接受 GET），会话数据不离开各自机器，hub 只是转发读取。

## 接口

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/sessions?limit=40&node=&q=` | 两端会话合并，按更新时间倒序；`node` 过滤、`q` 按标题/目录过滤 |
| GET | `/api/sessions/{node}/{id}?turns=1` | 单个会话详情（overview；`turns=1` 带轮次） |
| GET | `/api/nodes` | 各节点可达性、延迟、会话数 |
| POST | `/api/dispatch` | 跨端派活：`{remote, cwd, prompt, title}`，走本机 dreammate 网关的 A2A |
| GET | `/` | 一个极简 HTML 视图，浏览器直接打开即可兜底 |

## 配置

`~/.config/1agents/session-hub.json`（权限 0600，**含远端 token，不要提交到仓库**）：

```json
{
  "nodes": [
    { "id": "scott-mac", "label": "Mac 笔记本", "url": "http://127.0.0.1:7777" },
    { "id": "scott-pc-wsl", "label": "Windows 电脑 · WSL", "url": "http://100.75.225.56:7777", "token": "<token>" }
  ]
}
```

## 启动

```sh
node tools/session-hub/index.mjs          # 默认 127.0.0.1:36960
SESSION_HUB_PORT=36961 node tools/session-hub/index.mjs   # 换端口
```

环境变量：`SESSION_HUB_CONFIG`、`SESSION_HUB_PORT`、`SESSION_HUB_HOST`、`DREAMMATE_GATEWAY`。

## 安全边界

- 默认只监听 `127.0.0.1`，不对外暴露；远端 token 只在服务端使用，不出现在任何响应里。
- 跨站读取：CORS 头是 `Access-Control-Allow-Origin: *`，但服务只在回环监听，
  所以只有本机上的页面能拿到数据。
- 派活请求必须显式给 `remote` / `cwd` / `prompt`，缺一即 400；它落到远端执行，
  权限取决于远端 DSH 的策略，所以**只读排查类 prompt 要写明边界**。
