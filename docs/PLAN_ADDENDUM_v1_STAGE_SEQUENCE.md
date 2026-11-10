# 计划补充 v1：阶段顺序调整（1a-7 → 1b → 1c）

- **版本**：v1.4（2026-11-10 第三轮复审修订：Export v2 顺序、Legacy 语义、Registry 完整性）
- **性质**：对 `Agent_个体连续性记忆系统_分阶段计划书_v0.9.md` 的**版本化补充**；v0.9 原文保留为历史基线，不覆盖
- **依据**：1a-7 架构讨论与复审决议 v0.1
- **生效**：2026-11-07

## 一、顺序变更

| 顺序 | 阶段 | 状态 | 主要范围 |
| --- | --- | --- | --- |
| 1 | 1a（含 1a-6.4） | 已完成并验收 | 单 Agent 本地记忆核心、Backup/Export v1、CLI |
| 2 | **1a-7 Identity & Workspace** | 设计已冻结 | workspace.json（身份 + 人格注册表）、workspace-registry、六态 Legacy 判定、卡片 schema v2、Backup v2 / Export v2；**身份分化延期** |
| 3 | 1b Deletion & Recovery | 未开始 | tombstone、删除账本、事务恢复、防旧数据复活 |
| 4 | 1c Restore & Import | 未开始 | Backup Restore、Export Import、身份/人格元数据缺失处理、恢复预览与确认 |
| 5 | Adapter / Persona Runtime | 更后续 | 宿主接入、人格调度、运行上下文与并发协调；身份分化另立阶段 |

## 二、变更原因

1. 身份与 Workspace 模型是 Backup/Export/Restore 的上游契约；先确定它，避免 1b/1c 返工。
2. 人格模型必须先于任何分化设计冻结；分化整体延期，避免其复杂度污染普通子人格机制。
3. 人格模型澄清后，可以明确"人格不是 Agent"，避免把表达层误写进身份层。
4. v0.9 将 1a/1b 拆分的理由仍然成立；本补充只是在其后增加 1a-7，并保留 1b/1c 的职责边界。

## 三、范围与边界

- 1a-7 **不实现**身份分化、fork 事件、物理复制、三方确认、分支运行时、调度器、多设备同步、Agent 联邦；
- 1a-7 的 Persona 模型只覆盖主人格/子人格、Session 绑定与记忆来源；删除历史覆盖限制仍按 1a 说明；
- 1b 仍负责物理删除事务、tombstone 与故障恢复；
- 1c 仍负责 Restore/Import；届时必须处理 `(agent_id, memory_id)` 主键、人格元数据缺失与跨 Agent 冲突；
- Backup v1 保持可验证；Backup v2 **先行**；
- **顺序固定为**：Backup v2 Creator/Verifier → Workspace/Registry → Export v2 Creator/Verifier → 启用 v2 卡片写入 → CLI 与回归测试。v2 parser/serializer 可提前实现，但在 Backup 与 Export 都支持前不得在生产启用 v2 写入；
- Export 升级为 **v2**（JSONL 增加 v2 记录与 `v2_count`）；Export v1 归档继续可验证。

## 四、迁移关系

- 既有 Agent 目录没有 `workspace.json` 时只视为 **uninitialized 候选**，按 ADR-002 P13 的六态判定处理；异常状态 fail-closed，不自动生成身份历史；
- 迁移命令显式执行、可重复、不得覆盖 `identity.md` / `current.md` / 记忆；
- v1 归档继续可验证；v2 归档由升级后的 verifier 校验；
- 旧备份缺少 `workspace.json` / `persona_id` 时，Restore/Import 必须提示元数据缺失，不得推断主人格或人格来源；
- 卡片 schema v2 与 Export v2 必须在 Backup v2 之后交付，且 **Export v2 先于卡片 v2 写入**，避免旧 Creator/Exporter 把 v2 卡误计为 legacy 或漏计。

## 五、生效方式

- 本补充与 `STAGE1A_PLAN.md` 第七节同时更新；
- v0.9 计划书本身不修改，后续如需修订另发 v1.0；
- 1a-7 编码前置条件见 `STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md` 与 `ADR-AGENT-IDENTITY-002`。
