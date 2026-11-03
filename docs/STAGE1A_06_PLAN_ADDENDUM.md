# AgentMemory 阶段 1a-6 计划补充 v0.1

- **对应主文档**：`AgentMemory_STAGE1A_06_DESIGN_v0.1.md`
- **补充依据**：`AgentMemory_STAGE1A_06_01_REVIEW_v0.2.md` 与 `ADR-AGENT-IDENTITY-001`
- **适用子阶段**：1a-6.1 格式冻结、1a-6.2 Backup、1a-6.3 Export

本补充只修订 1a-6 的数据与验证契约，不扩大当前代码实现范围。

## 1. 零记忆 Agent 是合法状态

Agent 身份独立于它当前拥有多少记忆卡。一个合法 Agent 可以刚刚注册，具有稳定 `agent_id` 和初始化工作空间，但 `memories/` 中还没有任何记忆卡。

因此：

- Backup manifest 的 `agents` 数组允许合法 Agent 的 `memory_count = 0`。
- 该 Agent 的 `legacy_count`、`v1_count` 和各 status 计数均为 0。
- 不得创建虚构的空记忆卡来满足归档校验。
- `identity.md`、`current.md` 可以是该 Agent 的状态文件；在标准模板实现前，按主设计中“若存在则保留原始字节”的兼容规则处理，不得为了通过 Backup 而强制回填或改写已有 Agent 文件。
- Export 允许导出零记忆 Agent，`memories.jsonl` 可以为零字节，Manifest 中计数必须全部为 0。

## 2. 空 AgentMemory root Backup 合法

如果根目录中没有 Agent，也没有 policy 或记忆卡，但目录结构及锁/扫描状态均合法，则允许创建空根 Backup：

- `manifest.agents = []`；
- `snapshot/tombstones.jsonl` 必须存在且为 0 bytes；
- 不生成虚构 Agent；
- 不包含未知数据；
- 若有合法 policy，则按 `policy.included` 规则处理；否则 `policy.included = false`。

空根 Backup 仍然只是阶段 1a 数据快照，不能声称具有完整删除历史。

## 3. 归档内容与 Agent 身份

Backup 与 Export 必须保留原始 `agent_id`，不得在 1a-6 中自动生成替代 ID 或进行跨 Agent 重映射。

当前 `identity.md` 是 Agent 状态数据，不等同于由文件名或模型名推导的身份系统。模型供应商、模型版本、客户端、终端和会话 ID 均不作为 `agent_id` 的生成或验证来源。

## 4. 与后续 Agent 身份设计的关系

后续正式接入阶段采用以下原则：同一 Agent 可在多个终端或模型运行形态中延续同一 `agent_id` 和逻辑记忆空间；新 Agent 获得新 `agent_id`；同模型不自动等于同 Agent；模板初始化只创建结构和身份元数据，不伪造记忆。

这些接入与模板机制不属于 1a-6.1/6.2/6.3 的实现范围。它们应在 1a-6 完成后、Adapter 深度集成前，依据独立 ADR 规划实施。

## 5. tombstone 限制保持不变

1a 的 Backup 与 Export 必须有 `tombstones.jsonl`，且文件内容严格为 0 bytes。Manifest 继续声明：

- `deletion_ledger.status = "unavailable_in_1a"`；
- `deletion_ledger.complete = false`；
- `deletion_ledger.tombstone_count = 0`。

空文件不代表历史上没有删除记录。导入、恢复和防复活保证仍留给 1b。
