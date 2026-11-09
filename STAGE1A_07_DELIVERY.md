# Stage 1a-7 设计交付说明（v1.2，最终复审修订）

- **日期**：2026-11-10
- **依据**：任务书 v0.1 + ChatGPT 第二轮复审意见
- **状态**：设计待最终复审；**未修改业务代码**
- **结论**：身份模型不变；本轮只统一语义、Export 版本、Legacy 判定、写入边界与格式约束。

## 一、最终复审 6 项的落实

| # | 问题 | 处理 |
| --- | --- | --- |
| 1 | persona_id 语义与必填规则冲突 | 删除“v1 可选字段”旧表述；统一为“记录者/产生者”，非亲历者/确认者；明确磁盘 `persona_id` ↔ API/Export `personaId` 一对一映射；v2 必填 |
| 2 | Export 版本决策不统一 | 最终采用 **Export v2**；v1 归档继续可验证；addendum 删除“Export 保持 v1”；ADR-002 附录 A 将旧 Export v1 标为历史/被替代 |
| 3 | Legacy 判定不统一 | addendum 与测试计划 L1 改为六态；`uninitialized` / `pre_workspace_root` 不再描述为已证明的 Legacy |
| 4 | 无可信上下文的写入旁路 | 未绑定模型会话**不得写任何版本**的记忆卡；v1 写入只保留给明确授权的旧版兼容/本地维护路径；新增 P5 测试 |
| 5 | Registry 保证范围不清 | 明确它能发现单独缺失/哈希不符/未登记；registry 与所有 workspace 同时丢失时无法证明历史；是本地一致性检测，不是不可篡改证明；不引入外部注册 |
| 6 | 格式约束缺口 | 修正 workspace schema 笔误；主人格固定 `main` 且不得停用；收紧 `config_ref` 正则；v2 卡 persona 必须存在，新写入仅 active；删除已由 ADR 决定的开放问题 |

## 二、关键规则（最终）

### 2.1 persona_id

- v2 卡必填；磁盘 `persona_id`，API/Export `personaId`；
- 语义：**记录者/产生者**；不是亲历者（`origin`），不是确认者（`sourceRefs`/`classifiedBy`）；
- 写入后不可变；纠错新建卡 + `supersedes`；
- 必须存在于对应 `workspace.json`；新写入仅 `active`，历史卡可引用 `disabled`。

### 2.2 Export

- Export v2：JSONL `record_format: legacy|v1|v2`；manifest 三计数；
- Export v1 永久可验证；
- 人格注册表不进入 Export。

### 2.3 Legacy 六态

| registry | workspace | 状态 |
| --- | --- | --- |
| 无 | 无 | `uninitialized`（候选，不是已证明 Legacy） |
| 无 | 有 | `unregistered_workspace`（异常） |
| 有 | 无 | `missing_workspace`（异常） |
| 有 | hash 不符 | `corrupt_workspace`（异常） |
| 缺失 | 全根无 workspace | `pre_workspace_root`（过渡态） |
| 缺失 | 任一有 workspace | `registry_absent_with_workspace`（异常） |

### 2.4 写入边界

- 无可信宿主 Session / 本地管理上下文 → 拒绝所有版本写入；
- 模型请求不能携带/覆盖 `agent_id`、`persona_id`；
- v1 写入仅用于旧版兼容/本地维护，不是模型旁路。

## 三、自检

| 问题 | 回答 |
| --- | --- |
| 一个 Agent、一个主人格、多个子人格？ | 是 |
| 标识分离？ | 是；`agent_id` / `persona_id` / `session_id` |
| 子人格不产生新 Agent？ | 是 |
| 记忆来源真实？ | 是；v2 必填 `persona_id`，旧卡未知 |
| 多会话并发？ | 单写者锁 + 冲突报错 |
| Backup/Export 兼容？ | Backup v2 / Export v2；v1 永久可验证 |
| 避免提前分化？ | 是 |
| 无多余字段/模块？ | 新增 registry 是为解决 workspace 丢失误判；无外部注册系统 |

## 四、仍未决定

1. 同会话人格切换是否允许（其余格式规则已冻结）。
2. 旧根是否需要在 1a-7 前做一次显式“全根 adopt”，还是允许 `pre_workspace_root` 长期存在（实现前可再定）。

## 五、交付物

```text
docs/adr/ADR-AGENT-IDENTITY-001.md          v0.4
docs/adr/ADR-AGENT-IDENTITY-002.md          v1.2
STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md     v1.2
STAGE1A_07_BACKUP_V2_COMPAT.md              v1.2
STAGE1A_07_TEST_PLAN.md                     v1.2
STAGE1A_07_DELIVERY.md                      本文件
STAGE1A_PLAN.md                             第七节
docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md     v1.3
```

- 273 项测试（268 通过 / 5 跳过）仍是 1a-6 基线；
- 本轮未改 `src/`、`tests/`、CLI 或任何格式契约。
