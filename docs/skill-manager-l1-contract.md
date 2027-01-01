# Skill Manager L1 集成契约

本文面向工作区装配方（例如 1ACP），说明如何消费 `@1agents/skill-manager@0.4+`。它只定义 Skill Manager 的能力与边界，不实现工作区装配。

## 职责边界

Skill Manager 负责：

- 技能来源发现与目录摘要；
- 整包 `revision` 与单文件 `sha256`；
- 确定性 `resolve`；
- 本机 `copy`；
- 只读 `verify`。

Skill Manager 不负责：

- 生成 `.1agents/environments/*.json`；
- 写 `.agents/skills.lock.json`；
- 创建 Git worktree；
- 装配 MCP、Plugin、Hook、Subagent；
- 修改 `AGENTS.md`、`CLAUDE.md` 或 `.1agents/`；
- 管理任务账本或会话生命周期。

## 推荐调用顺序

```text
装配方读取环境清单
→ resolve({ requirements, project_id, policy })
→ 对每个 resolved 项调用 copy({ skill_id, revision, cwd })
→ 装配方聚合 CopySkillResult（包含 `local_sha256`）写 .agents/skills.lock.json
→ verify({ cwd, lock, deep? })
→ 装配方把 receipt 写入自己的账本
```

`copy` 与 `verify` 仅限 loopback；远端节点先在该节点的 Skill Manager 上完成复制，再同步结果。

## resolve

```json
{
  "requirements": [
    { "name": "acp-service", "revision": "<64-hex>" }
  ],
  "project_id": "<20-hex>",
  "policy": "pinned"
}
```

- `policy: "pinned"` 要求每项带 `revision`。
- `policy: "prefer_project"` 是默认策略。
- 不调用 embedding，不按相关性排序。
- 同名同优先级无法唯一确定时返回 `unresolved[].reason = "ambiguous"`。
- `revision_mismatch` 表示同名技能存在，但指定 revision 不匹配。
- `skill_id` 与 `source_id` 仅作 provenance；跨路径稳定性由 `name + revision` 保证。

## project_id

双方使用同一算法：

```ts
projectIdOf(projectRoot) = sha256(realpath(projectRoot)).slice(0, 20)
```

Skill Manager 从项目来源目录反推项目根，1ACP 从自己的 `projectRoot` 计算。`project_id` 不暴露绝对路径。

## lock 文件

由装配方写入 `<cwd>/.agents/skills.lock.json`：

```json
{
  "version": 1,
  "protocol": "dreammate.skills.v1",
  "project_id": "<20-hex>",
  "manifest_digest": "<64-hex>",
  "generated_at": "<ISO8601>",
  "generator": "acp-service/<version>",
  "skills": [
    {
      "name": "acp-service",
      "directory_name": "acp-service",
      "revision": "<64-hex>",
      "node": "scott-mac",
      "source_id": "skills-...",
      "origin": "shared",
      "scope": "user",
      "entry": "SKILL.md",
      "files_count": 8,
      "total_bytes": 30211,
      "local_sha256": "<64-hex>",
      "pinned": true
    }
  ]
}
```

匹配主键是 `(project_id, name, directory_name)`，版本判定使用 `revision`。

## verify

```json
{
  "cwd": "/absolute/worktree",
  "lock": { "version": 1, "skills": [] },
  "deep": false
}
```

逐项状态：

| 状态 | 含义 |
| --- | --- |
| `ok` | lock、复制标记与磁盘一致 |
| `modified` | 文件内容或 lock 中的本地摘要与复制标记不一致 |
| `missing` | lock 中的技能目录不存在 |
| `foreign` | 路径是符号链接、非目录，或出现 lock 未登记的目录 |
| `unmanaged` | 目录存在，但没有有效的 Skill Manager 复制标记 |
| `revision_changed` | 复制标记中的 revision 与 lock 不一致 |
| `source_unavailable` | deep 校验时无法唯一找到对应的来源技能 |

默认 shallow 模式不扫描来源；`deep: true` 才会重新读取来源并逐文件比较。deep 单次最多 16 个技能、声明大小不超过 32 MiB，同一来源只扫描一次。

## 能力嗅探

旧版 Skill Manager 没有 `resolve` / `verify`。装配方应检查服务报备 descriptor 的 `methods`，不要只检查 `/health`：

- 两方法都存在：走完整 L1 链路；
- 只有 `copy`：退回逐条复制，并由装配方自行做基础校验；
- 方法缺失但任务要求版本证明：明确失败，不静默跳过。

## HTTP 路由

```text
POST /skills/resolve
POST /skills/verify   # loopback-only
GET  /skills?scope=project&project_id=...
```

`resolve` 与 `verify` 不进顶层 MCP 工具集。
