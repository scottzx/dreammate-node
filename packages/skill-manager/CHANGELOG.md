# Changelog

本文件只记录 `@1agents/skill-manager` 的版本，与 DreamMate Node 独立维护。

## 0.4.0 — 2026-12-06

- 为 catalog 增加 `origin`、`entry`、`directory_name`、`files_count`、`total_bytes`、`project_id` 元数据，并支持 `scope` / `project_id` 过滤；来源配置 v1 格式保持不变。
- `read` 资源清单增加单文件 `sha256`，复用现有包哈希结果，不新增内容存储。
- 新增只读 `resolve`：按精确 revision、来源优先级、项目归属与 scope 确定性解析技能；同名同优先级返回 `ambiguous`，不调用 embedding。
- 新增 loopback-only 只读 `verify`：读取项目 skill lock、复制标记与磁盘状态，报告 `ok/modified/missing/foreign/unmanaged/revision_changed/source_unavailable`；支持 shallow 与 deep 校验。
- 新增 `dreammate-skills resolve` / `verify` CLI，Node 增加 `POST /skills/resolve`、`POST /skills/verify` 与 catalog 过滤参数；不新增顶层 MCP 工具。
- 抽出共享包哈希与复制标记读取模块，确保 copy 与 verify 使用同一套本地摘要规则。

## 0.3.0 — 2026-11-30

- 新增独立复制子模块 `copySkillToWorkspace`（`src/copy.ts`），支持将本机或远端节点上指定 `revision` 的完整 Skill 包（指南、文本与二进制资源）一键原子复制到调用方工作目录 `<cwd>/.agents/skills/<name>/`，并写入 `.dreammate-skill-copy.json` 实现幂等检查、未修改副本升级与本地修改/符号链接保护。
- 在 `dreammate-skill-manager` 服务中新增 `copy` 方法（纳入 `metadata.local_only_methods`，仅限本机回环调用，不单独暴露为顶层 MCP 工具），同时在 `dreammate-skills` CLI 中新增 `copy` 子命令（默认写入当前 `pwd/.agents/skills/<name>/`）。

## 0.2.1 — 2026-10-22

- 将 macOS 用户服务设为 Interactive，避免后台 CPU 和 I/O 限流导致健康检查、目录读取及语义技能检索在进入模型前超时。

## 0.2.0

- 提供独立 HTTP 服务与 `dreammate-skills serve`，默认监听本机 `127.0.0.1:36909`。
- 使用 `dreammate.skills.v1` 协议向 Node 报备目录、版本化读取和来源管理方法，定期重报备，网关离线时继续提供本地能力。
- 提供 macOS / Linux 用户级服务安装、状态和卸载命令，独立管理进程生命周期。
- Node 移除对本包的生产依赖，兼容技能路由改为代理已报备服务，双方可分别构建、安装和发布。
- 发布包验收分别验证单包安装和两个独立服务的报备与读取。

## 0.1.0

- 提供独立的 `SkillSourceManager` 库和 `dreammate-skills` CLI，无运行时 npm 依赖。
- 发现常见智能体的用户级、系统级共享技能目录，并通过可选的 `1session projects` 接入项目工作目录。
- 管理来源、目录去重、删除排除和并发配置写入，按整包 SHA256 版本读取原始指南与资源。
- 提供通用技能解析、目录读取、归档和安装 API，网关保留兼容导出。
- 将来源、发现和 CLI 测试放入包内，提供独立类型检查、构建、测试和 tarball 安装验证。

该版本记录描述包的内容；是否已发布以 npm registry 中的版本为准。
