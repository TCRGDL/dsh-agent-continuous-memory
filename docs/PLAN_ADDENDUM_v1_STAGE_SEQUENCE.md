# 计划补充 v1：阶段顺序调整（1a-7 → 1b → 1c）

- **版本**：v1（2026-11-07）
- **性质**：对 `Agent_个体连续性记忆系统_分阶段计划书_v0.9.md` 的**版本化补充**；v0.9 原文保留为历史基线，不覆盖
- **依据**：1a-7 架构讨论与复审决议 v0.1
- **生效**：2026-11-07

## 一、顺序变更

| 顺序 | 阶段 | 状态 | 主要范围 |
| --- | --- | --- | --- |
| 1 | 1a（含 1a-6.4） | 已完成并验收 | 单 Agent 本地记忆核心、Backup/Export v1、CLI |
| 2 | **1a-7 Identity & Workspace** | 设计待复审 | workspace.json、legacy 兼容、初始化、派生 registry、分化协议与事务、Backup v2 |
| 3 | 1b Deletion & Recovery | 未开始 | tombstone、删除账本、事务恢复、防旧数据复活 |
| 4 | 1c Restore & Import | 未开始 | Backup Restore、Export Import、身份冲突与共同起源处理、恢复预览与确认 |
| 5 | Adapter / Branch Runtime | 更后续 | 宿主接入、真实分支调度、运行上下文与并发协调 |

## 二、变更原因

1. 身份与 Workspace 模型是 Backup/Export/Restore 的上游契约；先确定它，避免 1b/1c 返工。
2. 分化会产生新的 Agent 目录与元数据，必须在 Restore/Import 设计前冻结共同起源与冲突规则。
3. 分支模型澄清后，可以明确"分支不是 Agent"，避免把调度层误写进存储层。
4. v0.9 将 1a/1b 拆分的理由仍然成立；本补充只是在其后增加 1a-7，并保留 1b/1c 的职责边界。

## 三、范围与边界

- 1a-7 **不实现**分支运行时、调度器、多设备同步、Agent 联邦；
- 1a-7 的分化清单必须注明当前删除历史覆盖限制，不得声称已具备完整删除账本或安全恢复；
- 1b 仍负责物理删除事务、tombstone 与故障恢复；
- 1c 仍负责 Restore/Import；届时必须处理 `(agent_id, memory_id)` 主键、跨 Agent 重复 ID 与共同起源；
- Backup v1 保持可验证；Backup v2 只在 1a-7.3 实现时启用；
- Export 保持 v1 memory-only，不随 Backup 捆绑升级。

## 四、迁移关系

- 既有 Agent 目录没有 `workspace.json` 时识别为 **legacy**，不自动生成身份历史；
- 迁移命令显式执行、可重复、不得覆盖 `identity.md` / `current.md` / 记忆；
- v1 归档继续可验证；v2 归档由升级后的 verifier 校验；
- 旧备份缺少 fork 元数据时，Restore/Import 必须提示限制，不得推断共同起源。

## 五、生效方式

- 本补充与 `STAGE1A_PLAN.md` 第七节同时更新；
- v0.9 计划书本身不修改，后续如需修订另发 v1.0；
- 1a-7 编码前置条件见 `STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md` 与 `ADR-AGENT-IDENTITY-002`。
