# dsh-agent-continuous-memory

[English](README.md) | [简体中文](README.zh-CN.md)

面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 的本地优先、用户自有的 Agent 连续性记忆系统。简单让 agent 保留与用户长期相处的模式与记忆，以期待未来更强力且更省上下文的记忆插件。

一个 Agent 对应一个 Markdown 记忆仓库。模型版本和供应商可以变化，但 Agent 的身份与历史保存在用户本机的独立仓库里。

已发布到 npm：

```text
dsh-agent-continuous-memory@0.1.4
```

```powershell
dsh plugin --profile <profile> add dsh-agent-continuous-memory
```

也可以通过 DSH 插件管理器安装。

## 提供什么

- `contracts/`：会话启动时加载的 P0/P1 契约；
- `entries/`：长期记忆条目，附带自动生成的 `index.json`；
- `workspace/`：自由文件区，不进入索引；
- `tombstones/`：删除墓碑，随备份保留，防止旧备份复活已删除条目；
- `memory_context`、`memory_add`、`memory_search`、`memory_read`、
  `memory_delete`、`memory_archive`、`memory_supersede`；
- `memory_repo_init`：从内置模板创建记忆仓库；
- DSH preset/session 绑定；
- 可选的、经过校验的备份；默认覆盖所有已绑定仓库。

新窗口只加载 P0/P1。只有任务确实需要历史时才查索引；摘要够用就不读全文。

## 设置页

`设置 -> AgentMemory` 有两个选项卡：

- `创建 / Agent`：从内置模板创建记忆仓库；
- `备份`：配置自动备份和手动备份。

备份默认关闭。启用后，每个已绑定仓库分别生成备份；新包通过校验后才更新对应的 `latest-<agent_id>.json`。

## 仓库结构

```text
feiyu/
├── repo.json
├── contracts/
│   ├── strong-rules.md
│   └── handbook.md
├── entries/
│   ├── agent/
│   └── project/<project_id>/
├── tombstones/
├── workspace/
│   ├── skills/
│   ├── notes/
│   ├── manuals/
│   └── archive/
└── index.json
```

`index.json` 由 Host 生成，不要手工编辑。

## 开发

```powershell
pnpm install
pnpm test
pnpm typecheck
```

构建可发布的 DSH bundle：

```powershell
node scripts/build-dsh-release.ts `
  --name dsh-agent-continuous-memory `
  --version 0.1.4
```

发布包写到 `dist/`。

## 文档

- [运维与恢复](docs/AGENTMEMORY_OPERATIONS.md)
- [归档格式](docs/ARCHIVE_FORMAT_v1.md)
- [墓碑格式](TOMBSTONE_FORMAT_v1.md)

## License

MIT
