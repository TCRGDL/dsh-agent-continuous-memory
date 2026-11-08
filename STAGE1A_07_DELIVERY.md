# Stage 1a-7 设计交付说明（v1.0）

- **日期**：2026-11-09
- **依据**：`AgentMemory_Stage1a-7_架构重审与设计修订任务书_v0.1.docx`
- **状态**：设计待复审；**未修改业务代码**
- **结论**：身份模型按"一个 Agent、一个主人格、多个子人格"重写；身份分化整体延期；Backup 只增加 `workspace.json` 的 v2。

## 一、本次改了什么

| 文档 | 变更 |
| --- | --- |
| `docs/adr/ADR-AGENT-IDENTITY-001.md` | v0.2：新增 §2.9–2.11（人格层、记忆来源、分化延期）；补充 `persona_id` 到标识分离 |
| `docs/adr/ADR-AGENT-IDENTITY-002.md` | **重写为 Agent Persona Model v1.0**；旧分支/分化设计移入附录 A 并标记替代/延期 |
| `STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md` | v1.0：最小 Workspace、人格注册表、Session 绑定、并发、legacy、边界 |
| `STAGE1A_07_BACKUP_V2_COMPAT.md` | 新增：Backup v2 只增加 `workspace.json`；v1 兼容；verifier 规则 |
| `STAGE1A_07_TEST_PLAN.md` | 新增：身份/会话/来源/并发/备份/迁移测试矩阵 |
| `STAGE1A_PLAN.md` / `docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md` | 1a-7 范围改为 Persona Workspace；移除 fork/分化实现 |

## 二、旧决策的保留、替代与延期

| 旧决策 | 处理 | 原因 |
| --- | --- | --- |
| 一个 Agent 稳定 `agent_id` | **保留** | 仍然成立 |
| 身份不由模型/客户端/终端/会话决定 | **保留** | 仍然成立 |
| 身份与权限分离 | **保留** | 仍然成立 |
| 记忆来源必须真实 | **保留** | 由 `personaId` 落实 |
| 子人格不产生新 Agent | **保留（新）** | 与旧"分支不是 Agent"一致 |
| `branch_id` | **替代** | 本阶段不引入；persona_id 不表示任务分支 |
| 物理复制 + `forks/<event>.json` | **延期** | 身份分化整体延期 |
| `created_by_fork_event_id` / `shared_origin` | **延期** | 同上 |
| 三方确认 + fake host | **延期** | 无宿主信任锚，三家审查判 BLOCKER |
| Backup v2 含 forks/staging | **替代** | v2 只增加 workspace.json |
| Export v1 memory-only | **保留** | 本阶段不变 |
| 分支运行时 | **延期** | Adapter 阶段再评估 |

三家盲审的 BLOCKER（伪造回执、事件篡改、prepared 目标泄漏、target 抢占等）**不再适用于本阶段**，因为相关机制已整体延期；其结论作为未来分化设计的输入保留在 `review_outbox/external_20261109/REVIEW_RESULTS.md`。

## 三、设计变更摘要

1. **三层标识**：`agent_id` / `persona_id` / `session_id`；人格与会话都不是身份。
2. **主人格固定 `main`**；子人格只在 `workspace.json.personas[]` 注册，不建目录、不复制记忆。
3. **Session 绑定由可信宿主维护**，不写入记忆根、不进入 Backup。
4. **记忆归 Agent**；新卡增加可选 `personaId`；旧卡来源未知，不自动归 main。
5. **身份分化延期**：无 fork、无复制、无三方确认、无 fork 事件。
6. **Backup v2**：仅新增 `workspace.json`；v1 归档继续可验证；Export 不变。
7. **旧 Agent**：无 workspace = legacy；显式迁移，不虚构主人格。

## 四、自检（逐项回答任务书）

| 问题 | 回答 |
| --- | --- |
| 是否严格采用一个 Agent、一个主人格、多个子人格？ | 是；`main_persona_id` 固定 main，子人格只注册 persona |
| 是否明确区分 `agent_id`、`persona_id`、`session_id`？ | 是；ADR-001 §2.5/§2.9，设计 §一 |
| 是否避免普通子人格创建独立 Agent？ | 是；不建目录、不建 Workspace、不复制记忆 |
| 是否保留记忆来源真实性？ | 是；卡片 `personaId`；旧卡 null；禁止改写 |
| 是否考虑多会话并发？ | 是；单写者锁 + 冲突报错；运行时不在本阶段 |
| 是否保留旧版 Backup 兼容性？ | 是；v1 分支不变，v2 只加 workspace |
| 是否避免提前实现身份分化？ | 是；整体延期，旧设计仅存附录 |
| 是否存在不必要字段/模块？ | 最小集：workspace.json + personaId；session 绑定不落盘 |

## 五、未解决问题

1. 人格行为文本放宿主配置（`config_ref`）是否足够，还是需要 Workspace 内 Persona 文件？
2. 旧卡 `personaId: null` 是否允许长期存在，还是迁移时必须显式确认归属？
3. 同会话人格切换是否允许，还是强制新会话？
4. 子人格停用后历史记忆是否仍参与默认召回？
5. Backup v2 新建是否一律 v2（建议是）还是按是否存在 workspace 决定？
6. `template_version` 与 `workspace.format_version` 是否保留双层版本？
7. 未来身份分化是否复用旧 fork 设计，还是重新设计（建议重新设计）。

## 六、交付物

```text
docs/adr/ADR-AGENT-IDENTITY-001.md          v0.2
docs/adr/ADR-AGENT-IDENTITY-002.md          v1.0 Persona Model
STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md     v1.0
STAGE1A_07_BACKUP_V2_COMPAT.md              v1.0
STAGE1A_07_TEST_PLAN.md                     v1.0
STAGE1A_07_DELIVERY.md                      本文件
STAGE1A_PLAN.md                             第七节
docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md     v1.1
```

- 273 项测试（268 通过 / 5 跳过）仍是 1a-6 基线；
- 本轮未改 `src/`、`tests/`、CLI、Backup/Export v1 契约。
