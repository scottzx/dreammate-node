# DSH Host Switcher 阶段性收尾

> 日期：2026-12-05
> 状态：**本地安装并完成端到端验证；尚未正式发版、未提交 commit**
> 目标：保留同一个 DSH 前端，通过侧栏设备按钮在 Mac 与 Windows/WSL 两个 Host 之间切换；切换后加载对应 Host 的会话，并可直接查看和继续操作。

## 1. 最终方案

主line 采用 **Host Switcher**，不是早期的会话索引聚合页。

```text
同一个 DSH 页面 / :3080
        │
        ▼
dreammate-host-switcher
        │
        ├── Mac Host     → http://127.0.0.1:3466
        └── Windows Host → http://<windows-host>:3088
```

- 浏览器始终只访问本地 DSH 来源。
- 设备切换保存偏好 Cookie，并刷新一次页面。
- HTTP RPC 与 WebSocket 都按当前设备改写至同源代理。
- 上游 launch token 只在 Mac Host 进程内读取，不返回浏览器。
- A2A 派活仍是独立能力，不与 Host 切换混用。

## 2. 已交付代码

| 文件 | 作用 |
| --- | --- |
| [packages/dsh-plugin/src/host-switcher.js](../packages/dsh-plugin/src/host-switcher.js) | 独立 Host 组件：配置校验、控制接口、HTTP/WS 代理、启动注入 |
| [packages/dsh-plugin/client.js](../packages/dsh-plugin/client.js) | 侧栏“当前设备”选择器与切换交互 |
| [packages/dsh-plugin/cordis.patch.yml](../packages/dsh-plugin/cordis.patch.yml) | 独立组件行 `dreammate-host-switcher`，默认禁用 |
| [packages/dsh-plugin/test/host-switcher.test.mjs](../packages/dsh-plugin/test/host-switcher.test.mjs) | 10 项专项测试 |
| [packages/dsh-plugin/README.md](../packages/dsh-plugin/README.md) | 配置与边界说明 |
| [scripts/embed-dsh.mjs](../scripts/embed-dsh.mjs) | 随 DreamMate 主包嵌入 Host Switcher |
| [scripts/check-package-boundary.mjs](../scripts/check-package-boundary.mjs) | tarball 内容与公共导入检查 |

## 3. 当前运行状态

### Mac

- DreamMate 本地测试包：`0.24.3`
- `dreammate-host-switcher`：`active`
- 当前偏好设备：`mac`
- 已配置设备：
  - `mac`：Mac 笔记本
  - `windows`：Windows 电脑 · WSL

### Windows / WSL

- DSH Web：`0.2.2-rc.5`
- `dsh.service`：`active`
- `dsh-workstation.service`：`inactive` 且已禁用开机自启
- 只保留 `web` profile 作为会话所有者，避免两个 Host 抢同一份 `session.lock`

## 4. 验证证据

### 自动化测试

- Host Switcher 专项：**10/10 通过**
- DSH 插件全量：**45 通过，4 跳过，0 失败**
- 隔离安装、公共导入、包边界：**全部通过**
- `git diff --check`：通过

### 真实浏览器与网络验证

使用独立 headless Chrome + CDP 复现：

- 切换到 Windows 后，WebSocket 实际地址为：
  ```text
  ws://127.0.0.1:3466/__dreammate/proxy/windows/api/remote.mux
  ```
- 未再出现 `session/not-found`
- 通过 WebSocket 代理打开目标 WSL 会话成功
- 收到完整快照：6 轮对话、267 个执行步骤
- 会话锁最终由 WSL `web` Host 正常持有

## 5. 本轮排查并修复的问题

1. **WSL DSH 版本不一致**
   - Mac `0.2.2-rc.5`，WSL 原为 `0.2.2-rc.1`
   - 导致 `ui-settings-general` 设置接口不存在
   - 已将 WSL Web 切到现有 `0.2.2-rc.5`

2. **WebSocket 协议比较错误**
   - 页面是 `http://`，WebSocket 是 `ws://`
   - 原逻辑比较完整 `origin`，导致 WS 未改写并落到 Mac
   - 已改为比较 `host + port`，兼容 `ws/wss`

3. **WSL 两个 DSH 进程争抢会话锁**
   - `web` 与 `workstation` profile 共用 `~/.dsh/sessions`
   - `workstation` 持有目标会话 `session.lock`
   - 已停止并禁用 `dsh-workstation.service`

## 6. 使用约定

- 每台机器只保留一个 DSH Host 作为会话所有者。
- 不要同时运行共享同一 `~/.dsh/sessions` 的 `web` 与 `workstation` profile。
- 切换设备会刷新一次页面，这是当前版本的明确行为。
- 非 API 二进制资源 URL、原生桌面 IPC 暂不切换。
- A2A 任务派发继续走原 A2A 网关，不使用 Host Switcher。

## 7. 待办与风险

| 事项 | 说明 |
| --- | --- |
| 正式发版 | 仓库版本仍为 `0.24.0`；本地安装的是 `0.24.1`–`0.24.3` 测试 tarball。正式发布时应统一提升版本并重新打包 |
| WSL 插件兼容 | `@michengai/dsh-codex-ui@1.1.25` 不兼容 rc.5，升级后被跳过；不影响 Host Switcher |
| 视觉验收 | 已通过 CDP 验证按钮、切换、WS 路由与历史快照；仍建议在用户日常浏览器中做一次最终视觉确认 |
| 早期 session-hub | `tools/session-hub` 是早期聚合实验，不是当前主line；不要与 Host Switcher 混用 |
| 提交状态 | 本轮未 commit、未 push |

## 8. 回滚要点

### Mac

- 在 profile 中将 `dreammate-host-switcher` 设为 `disabled: true`，或重新安装正式 `0.24.0` 包。
- 配置备份：
  `~/.dsh/profiles/desktop/cordis.patch.yml.bak-host-switcher-20261205-201653`

### WSL

- `dsh.service` 的 rc.1 备份为：
  `/etc/systemd/system/dsh.service.bak-rc1-*`
- 如确需 workstation profile，先停止 web Host，再启动 workstation；不要并发共享会话目录。
