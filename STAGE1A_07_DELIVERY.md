# Stage 1a-7 设计交付说明（v1.1，复审修订）

- **日期**：2026-11-09
- **依据**：`AgentMemory_Stage1a-7_架构重审与设计修订任务书_v0.1.docx` + ChatGPT 复审意见
- **状态**：设计待复审；**未修改业务代码**
- **结论**：保留"一个 Agent、一个主人格、多个子人格"模型；本次只修订格式、Legacy 判定、可信来源、实施顺序与测试。

## 一、复审意见的落实

| # | 复审问题 | 处理 |
| --- | --- | --- |
| 1 | v1 parser 忽略未知字段、serializer 删除，`personaId` 无法往返 | **引入卡片 schema v2**：`schema_version: "2"` + 必填 `persona_id`；parser/serializer 双版本；Export JSONL 增加 v2；计数增加 `v2_count`；未知版本 fail-closed |
| 2 | 先写 workspace、后升级 Backup 会导致中间版本无法备份 | 实施顺序改为 **Backup v2 Creator/Verifier 先行**，workspace 写入在其后；过渡窗口与 fail-closed 规则写入 ADR/设计/备份文档 |
| 3 | 仅凭 workspace 缺失不能判 Legacy | 新增根级 `workspace-registry.json`；定义 `uninitialized / unregistered_workspace / missing_workspace / corrupt_workspace / pre_workspace_root / registry_absent_with_workspace` 六态，异常一律 fail-closed |
| 4 | 可信 Persona 来源与语义不清 | 明确宿主 Session 与本地管理命令两类可信上下文；模型请求只能提议；`persona_id` 定义为**记录者/产生者**，不是亲历者或确认者；写入后不可变 |
| 5 | Workspace schema 细节不足 | 补齐字段类型、必填、时间格式、长度、重复 key、未知字段、文件大小、`config_ref` 安全约束 |
| 6 | ADR-001 §2.6 与显式分化原则冲突 | 改为"新 Agent 必须显式创建；复制不产生身份"；阶段顺序与兼容窗口同步修订 |
| 7 | 测试未覆盖上述问题 | 新增 schema v2 往返、Workspace 丢失、迁移中断、初始化冲突、Backup/Export 过渡窗口、可信来源用例 |

## 二、卡片 schema v2

- v2 卡：`schema_version: "2"`，字段 = v1 + `persona_id`（必填）；
- v1 卡保持不变；旧卡无 `schema_version` 仍为 legacy；
- parser：`"1"` / `"2"` / 缺失 / 其他版本四分；v2 拒绝未知字段、重复 key、缺 `persona_id`；
- serializer：v2 写 `persona_id`；v1 永远不写；更新 v1 卡保持 v1；
- `persona_id` 不可变；纠错新建卡片 + `supersedes`；
- 计数：`legacy_count + v1_count + v2_count = memory_count`；
- Export v2：`record_format: "v2"`，`meta.personaId`，manifest `v2_count`。

## 三、Workspace 与 Registry

- `workspace.json`：字段表、类型、长度、时间格式、未知字段拒绝、≤64 KiB、非链接；
- `workspace-registry.json`：根级，记录已初始化 Agent 的 workspace SHA-256；≤256 KiB；
- 写入顺序：workspace → registry；中间态按六态表 fail-closed；
- 迁移/初始化可重复；hash 不一致报错，不覆盖。

## 四、可信 Persona 来源

- 宿主 Session 注入 `{agent_id, persona_id, session_id}`；模型参数不得携带/覆盖；
- 本地管理命令（TTY + 根锁）负责 init/migrate/persona create；
- 写卡从执行上下文取 `persona_id`；无可信上下文只能写 v1 或不写；
- `persona_id` = 记录者/产生者；`origin` = 认识论来源；`sourceRefs` = 确认/引用。

## 五、实施顺序（防中间版本断档）

1. Backup v2 Creator/Verifier（支持 workspace/registry/v2 counts，v1 仍 valid）；
2. Workspace 初始化/迁移 + registry；
3. 卡片 schema v2 + Export v2；
4. CLI 只读；
5. 回归与过渡测试。

Workspace 写入不得早于 Backup v2；v2 卡片写入不得早于 Backup v2 与 Export v2。

## 六、自检

| 问题 | 回答 |
| --- | --- |
| 一个 Agent、一个主人格、多个子人格？ | 是 |
| `agent_id` / `persona_id` / `session_id` 分离？ | 是 |
| 子人格不产生新 Agent？ | 是 |
| 记忆来源真实？ | 是；v2 卡必填 `persona_id`，旧卡未知 |
| 多会话并发？ | 单写者锁 + 冲突报错 |
| Backup v1/v2 兼容？ | v1 永久可验证；v2 只增加 workspace/registry/v2 计数 |
| 避免提前实现分化？ | 是，整体延期 |
| 无必要字段/模块？ | 新增字段均为解决复审问题所必需；session 绑定不落盘 |

## 七、未解决问题

1. `workspace_registry: "absent"` 的备份在 1c Restore 是否允许；
2. `config_ref` 仅允许 `host:` 前缀是否足够；
3. 同会话人格切换是否允许；
4. 停用子人格的历史记忆是否默认召回；
5. `workspace.json` 的 `template_version` 与 `format_version` 是否保留双层；
6. Registry 是否需要在 1a-7 之前为旧根做一次显式"全根 adopt"，还是允许 `pre_workspace_root` 长期存在。

## 八、交付物

```text
docs/adr/ADR-AGENT-IDENTITY-001.md          v0.3
docs/adr/ADR-AGENT-IDENTITY-002.md          v1.1 Persona Model
STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md     v1.1
STAGE1A_07_BACKUP_V2_COMPAT.md              v1.1
STAGE1A_07_TEST_PLAN.md                     v1.1
STAGE1A_07_DELIVERY.md                      本文件
STAGE1A_PLAN.md                             第七节
docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md     v1.1
```

- 273 项测试（268 通过 / 5 跳过）仍是 1a-6 基线；
- 本轮未改 `src/`、`tests/`、CLI 或任何格式契约。
