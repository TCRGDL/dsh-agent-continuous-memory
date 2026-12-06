# P1 记忆维护手册

## 1. 目的

本手册定义本 Agent 仓库的使用与维护方式。它只规定“怎么用记忆”，不承载具体项目事实。

核心原则：

- 不同 Agent 仓库完全隔离；
- 同一 Agent 的多窗口共享同一仓库；
- P0/P1 与普通 Entry 分离，避免双源真相；
- 新窗口只读 P0/P1；需要历史时才查索引，摘要够用就停止；
- 一条普通记忆一个 Markdown 文件；
- `index.json` 由 Host 生成，模型不直接编辑。

## 2. 仓库结构

```text
memory/
├── repo.json
├── contracts/
│   ├── strong-rules.md
│   └── handbook.md
├── entries/
│   ├── agent/
│   └── project/<project_id>/
├── tombstones/
├── workspace/                 # 自由创作区：skills/notes/manuals/archive
└── index.json
```

普通记忆只能放在 `entries/`；`contracts/` 只放 P0/P1；`workspace/` 是自由文件区。

## 3. 层级与读取顺序

| 层级 | 内容 | 读取时机 |
|---|---|---|
| P0 | 身份、边界、不可违反的规则 | 新窗口默认读取 |
| P1 | 记忆使用与维护规则 | 新窗口默认读取 |
| P2 | 普通 Entry 的元数据索引 | 确实需要历史时查询 |
| P3 | 单个 Entry 全文 | 摘要不足时按 id 读取 |

禁止把 P2/P3 当作启动默认内容。

## 4. 新窗口默认行为

1. 确认 Session 已绑定到本 Agent；
2. 读取 P0 和 P1；
3. 不自动读取 `index.json`；
4. 任务确实涉及历史、项目背景或既有决定时，才查询索引；
5. 索引命中且摘要足够时停止；确实需要细节时再读取全文。

没有有效绑定、SessionId 缺失或契约读取失败时，失败关闭，不猜 Agent，不回退其他仓库。

## 5. 普通 Entry 规范

```yaml
---
id: evt-YYYYMMDD-xxxxxxxxxxxx
title: 简短、有信息量的标题
summary: 一句话摘要，建议不超过 80 字
type: event | decision | experience | fact | reference
scope: agent | project
project: <project_id>   # scope=project 时必填；scope=agent 时必须为 null
tags: []
status: active | archived | superseded
importance: high | normal | low
supersedes: []
superseded_by: null
source: conversation | user | document | inference
created_at: 2026-01-01T00:00:00Z
updated_at: 2026-01-01T00:00:00Z
---
```

规则：

- `id` 由 Host 生成，仓库内唯一；
- `scope: agent` 不得携带 `project`；
- `scope: project` 必须带非空 `project`，且文件位于对应项目目录；
- `project` 是稳定标识，不允许以点号开头；
- `status: superseded` 时必须填写 `superseded_by`；
- 正文完整、可独立阅读；
- 不写凭据、密钥、完整对话或无关私人内容。

## 6. 索引

- 只索引 `entries/` 下的普通 Entry；
- 不包含 `contracts/` 和 `tombstones/`；
- Host 在 Entry 创建、更新、删除后重建；
- 搜索默认只返回元数据；
- 模型不能直接编辑 `index.json`。

## 7. 写入与维护

| 情况 | 处理 |
|---|---|
| 硬性、长期规则 | 写入 P0，必须经用户确认 |
| 记忆系统使用规则 | 写入 P1，经 Host 管理入口更新 |
| 可复用的长期事实/经验 | 写入 `scope: agent` Entry |
| 仅属于某项目的决策/过程 | 写入 `scope: project` Entry |
| 信息过时 | 标记 `archived`，或用新条目取代 |
| 修正旧记忆 | 新条目 `supersedes` 指向旧 id，旧条目填 `superseded_by` |
| 删除 | 先写墓碑，再删 Entry；不要手工删墓碑 |

## 8. 隔离

- 不同 Agent 仓库之间不可读写；
- 同一 Agent 多窗口共享 P0/P1 和同一仓库；
- 项目上下文默认不自动合并；
- 跨 Agent 协作只能通过用户授权的共享空间或交付物。

## 9. 自检

- 是否先读取并遵守 P0/P1？
- 是否在没有必要时查询索引或加载全文？
- 是否把长期规则误写进普通 Entry？
- `scope` 与 `project` 是否正确？
- 是否尝试直接修改 `contracts/` 或 `index.json`？
- 是否读取了其他 Agent 的私有记忆？
- 是否把模型名、供应商或 Session 标题当成身份？
- 是否把 workspace 的内容误当成权威记忆？

## 10. workspace 自由创作区

`workspace/` 是这个 Agent 的自由创作地块。

- Agent 可以在这里自由创建、修改和删除文件与目录，不需要为每个文件单独建 Entry。
- 适合放：技能、长文、手册、草稿、实验、随笔、旧记录和归档。
- 这些内容不进入 `index.json`，不会被 `memory_search` 返回。
- Backup 会包含整个 `workspace/`；Restore 会一起恢复；Export 不包含。
- `workspace/` 不是身份、项目状态和关键决定的权威来源；这些仍写入 `entries/`。
- 不允许用 `workspace/` 绕过 P0/P1、其他 Agent 隔离、凭据边界或外发限制。
- 在这里创建文件不等于允许执行；执行仍按当前工具与安全边界。
- 不存密码、token、密钥；敏感内容先说明再处理。
