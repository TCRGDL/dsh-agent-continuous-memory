# CLI 只读接口（Stage 1a-7.5）

这三个命令只观察磁盘状态，不获取 `AgentLock`、不要求 TTY，也不创建、修复、迁移或恢复任何文件。

## `agent list`

```text
agent list [--root <dir>] [--json]
```

人类可读输出：

```text
root: initialized
agent_a     initialized
agent_b     unregistered_workspace  !
  ! workspace.json has no workspace-registry.json entry
```

`--json`：

```json
{
  "rootExists": true,
  "rootState": "initialized",
  "registryPresent": true,
  "agents": [
    {
      "agentId": "agent_a",
      "state": "initialized",
      "directoryPresent": true,
      "workspacePresent": true,
      "displayName": "agent_a",
      "templateVersion": 1,
      "personaCount": 1,
      "diagnostics": []
    }
  ]
}
```

- `agents` 是 Agent 目录与 Registry 条目的并集，按 `agentId` 升序。
- `rootState`: `root_absent` | `initialized` | `pre_workspace_root` | `registry_absent_with_workspace`。
- Agent 状态严格使用冻结的 `WorkspaceState`：
  `initialized`、`uninitialized`、`pre_workspace_root`、`unregistered_workspace`、`missing_workspace`、`corrupt_workspace`、`registry_absent_with_workspace`。
- `uninitialized` 只表示“当前没有观察到注册记录”，不是历史证明。
- 根不存在时 `rootExists` 为 false，命令不创建 root。

## `agent status`

```text
agent status --agent <id> [--root <dir>] [--json]
```

JSON：

```json
{
  "rootExists": true,
  "rootState": "initialized",
  "registryPresent": true,
  "agent": {
    "agentId": "agent_a",
    "state": "initialized",
    "directoryPresent": true,
    "workspacePresent": true,
    "displayName": "agent_a",
    "templateVersion": 1,
    "personaCount": 1,
    "diagnostics": []
  }
}
```

Workspace 的 snake_case 字段在 CLI JSON 中映射为 camelCase；`persona_id` 映射为 `personaId`。不输出绝对路径或记忆正文。

## `persona list`

```text
persona list --agent <id> [--root <dir>] [--json]
```

只接受 `initialized` 状态：Workspace 存在且 Registry 条目、SHA-256、template version 全部一致。否则以完整性错误失败，不猜测 `main`、不输出部分列表。

JSON：

```json
{
  "agentId": "agent_a",
  "displayName": "agent_a",
  "mainPersonaId": "main",
  "personas": [
    {
      "personaId": "main",
      "displayName": "agent_a",
      "status": "active",
      "createdAt": "2026-11-14T00:00:00.000Z",
      "main": true
    },
    {
      "personaId": "research",
      "displayName": "research",
      "status": "disabled",
      "createdAt": "2026-11-14T00:00:00.000Z",
      "configRef": "host:profiles/research",
      "main": false
    }
  ]
}
```

`configRef` 是不透明字符串，CLI 不读取其目标。

## 错误与退出码

- 参数错误：`USAGE`，exit 2。
- 状态、完整性、路径或读取错误：exit 1，带 `[CODE] message` 和必要 details。
- `persona create` / `persona disable`：明确 `not implemented in 1a-7`，exit 2，无副作用。
- 不支持的 flag、重复 flag、缺失 `--agent`、`agent list --agent` 均拒绝。

## 只读保证

成功、空结果和失败路径都不会创建或修改：

`agents/`、`workspace.json`、`workspace-registry.json`、`.lock`、`index.json`、记忆卡、quarantine、删除 journal。

不调用 `MemoryService.init()`、`recoverDeletions()`、`reindex()`、`rebuildIndex()` 或持久化 `ensureIndex()`。
