# AgentMemory 仓库结构模板

这是**单个 Agent 的记忆仓库骨架**，不包含备份插件、备份脚本或任何运行时依赖。

## 目录

```text
repo.json.template          # 仓库身份模板
index.json.template         # 初始索引模板
contracts/
  strong-rules.md           # P0，必须由用户确认后替换
  handbook.md               # P1，记忆维护规则
entries/
  agent/                    # scope: agent 的普通 Entry
  project/                  # scope: project 的普通 Entry
tombstones/                 # 删除墓碑，初始为空
workspace/                  # 自由文件：技能、笔记、手册、旧记录
  skills/
  notes/
  manuals/
  archive/
examples/
  entry.md                  # 普通 Entry 示例，不属于正式索引
```

## 初始化

推荐用 AgentMemory CLI 初始化，不要手写 `repo.json`：

```powershell
node src/cli.ts repo init --repo <目标目录> --agent <agent_id>
```

然后：

1. 用本项目确认的 P0/P1 替换 `contracts/strong-rules.md` 和 `contracts/handbook.md`；
2. 通过 Host 的 preset/session binding 把这一个 Agent 指向这个仓库；
3. 不要把这个模板的 `<agent_id>` 原样当成真实身份。

如果必须手工复制模板：

1. 把 `repo.json.template` 改名为 `repo.json`；
2. 替换 `<agent_id>`、`<display_name>`、`<created_at>`；
3. 把 `index.json.template` 改名为 `index.json`；
4. 删除 `examples/` 或把它移出仓库；
5. 保留 `entries/agent/`、`entries/project/`、`tombstones/`、`workspace/` 目录。

## 硬规则

- 一个 Agent 一个仓库；不要把两个 Agent 写进同一个仓库。
- 一个 Session 只能绑定一个 Agent。
- P0/P1 是只读契约；普通 Entry 写入不能修改 `contracts/`。
- 一条普通记忆一个 Markdown 文件。
- `index.json` 由 Host 生成，模型不直接编辑。
- 删除先写墓碑，再删 Entry；不要手工删墓碑。
- `workspace/` 是自由文件区，不进入索引，但会进入 Backup。
- Export 只导记忆，不带 `workspace/`。
- 不存密码、token、密钥或完整私密对话。
- 本模板**不含备份功能**；备份是仓库外的独立能力。

## 读取顺序

```text
P0 强约定 + P1 手册
  -> 需要历史时才查 index
  -> 摘要足够就停止
  -> 不够再按 id 读全文
```

新窗口默认不要一次加载整个索引或大量正文。
