# ADR-AGENT-IDENTITY-002：运行分支、记忆归属与显式身份分化

- **状态**：Accepted（设计层面；实现待 1a-7，且正式分化依赖可信宿主，当前尚未具备）
- **版本**：v0.3（2026-11-09，依据六项实现细节决议修订）
- **关系**：扩展 `ADR-AGENT-IDENTITY-001`，不取代其原则

## 0. 一句话原则

**分支可以成长为姐妹，但不能因为复制了记忆就被系统误判为另一个人；也不能因为她们有共同过去，就永远被绑在同一份记忆里。**

## 1. 三层概念

| 层 | 标识 | 持久性 | 用途 |
| --- | --- | --- | --- |
| Agent 身份 | `agent_id` | 长期 | 记忆归属、权限主体、备份单位 |
| 运行分支 | `branch_id` | 宿主管理 | 来源标签、局部经验 |
| 运行实例 | `run_id` | 仅本次执行 | 日志/诊断，**不写入记忆** |

- `branch_id`、`run_id` 不得替代 `agent_id`；
- 性格/风格属于 `persona_ref`（宿主运行配置），不进入身份字段，不参与身份判定。

## 2. 分支不是 Agent

- 分支默认属于主 Agent，不自动注册新 `agent_id`；
- 分支不得写成 `agents/<branch_id>/`：Backup/Export 的"一个 Agent = 一个目录"契约必须保持；
- 分支记忆的所有者仍是 `agent_id`；`origin_branch_id` 只标来源，不改变所有权，也不复用 `origin` 的 `experienced/learned/inferred` 语义；
- 当前没有 Branch Runtime，持久化该字段的价值有限：1a-7 只冻结语义与兼容要求，字段实现可后置到 Adapter/Branch Runtime 阶段。

## 3. 分化是显式事件

- 只有显式分化事件才产生新 `agent_id`；
- **三方确认**：用户、源 Agent、拟分化分支分别确认，绑定同一 `fork_event_id` 与同一份规范化清单摘要；
- **可信宿主执行**：验证身份绑定、确认回执、权限、源状态，并实际创建；
- 模型只能提议，不能创建 Agent、分配身份或伪造确认；
- 确认记录只证明系统收到并验证了特定身份上下文的声明，**不证明模型具有主观意识或真实意愿**。

### 3.1 当前能力限制

项目尚无 Adapter/可信 Agent 运行时。没有该信任通道时，CLI 只能创建**待确认提案/预览**，不能声称完成真实三方确认，也不能启用正式分化提交。1a-7 可冻结协议与验证接口；正式可执行分化必须等待可信宿主能力可用。

## 4. 分化复制

- 物理复制源 Agent 在分化时刻通过完整性检查的 active/superseded/archived 卡片；
- 不复制 quarantine、index、删除日志、policy；有未解决删除事务或扫描问题时禁止分化；
- **副本必须把卡片 `agentId` 改写为目标 Agent**（读取时强制校验），因此不得声称与源文件逐字节相同；
- **保留原 memory ID**：逻辑主键为 `(agent_id, memory_id)`，跨 Agent 重复合法；引用解析限定在当前 Agent；
- 副本保留正文、经历时间、状态、tags、sourceRefs；来源由权威 fork 事件记录，不要求每卡新增字段；
- 未来 Import 遇到同 Agent 同 ID 必须显式冲突处理，不得静默覆盖。

## 5. 唯一权威 fork 事件

- 权威记录：`<root>/forks/<fork_event_id>.json`；
- **不增加 `shared_origin` 别名**；共同起源的唯一事实就是该事件；
- 目标 Agent 的 `workspace.json` 使用语义明确的 **`created_by_fork_event_id`**（可空）：指向创建它的事件，普通创建为 `null`；
- **源 Agent 不因派出分支而改写 Workspace**；源/目标关系、确认、清单全部以根级事件为准；
- 事件至少包含：事件 ID、`source_agent_id`、`target_agent_id`、`created_at`、三方确认记录、规范化共同记忆清单（memory ID、源 SHA-256、字节数、status、目标路径与 SHA-256）、`common_memory_digest`、`common_memory_count`、`common_memory_cutoff`、`status`；
- 时间戳只描述分化时刻，**不能单独充当截面证明**。

### 5.1 事件 ID

`fork-YYYYMMDD-<32 位小写十六进制>`，随机段由 `crypto.randomBytes(16)` 生成，日期用 UTC。重试必须复用同一 ID；碰撞则拒绝并重新发起全新提案，不得覆盖既有事件。事件 ID 是标识符，不是授权凭据。

## 6. 事务语义

- 状态：`proposed` → `confirmed` → `prepared` → `committed` / `aborted`；
- `prepared` 是未提交事务：目标目录即使已出现，只要事件未 `committed`，Registry 不得把它呈现为可用独立 Agent；
- 第 5 步是"目标目录发布"，第 6 步原子发布 `committed` 事件才是**逻辑提交完成**；
- `prepared → committed` 用同目录临时文件 + 原子 rename 发布完整事件；已 committed 不可原地修改；
- 不声称跨目录 rename 与事件发布构成文件系统原子操作；这是持锁、可恢复的多步骤事务；
- 锁覆盖实际写事务；锁外读遇到 `prepared` 或状态不一致时，报告待恢复或拒绝，不得静默当作正常 Agent；
- 崩溃恢复根据 prepared 事件、staging/target 摘要决定继续提交或隔离；不匹配 fail-closed；
- Backup 发现非空 `staging/` 或未解决 `prepared` 事件时中止，或先执行经过验证的恢复；不得把半完成分化打成有效备份。

## 7. 确认时序

1. 生成事件 ID，扫描源 Agent，生成规范化清单与摘要、操作预览；
2. 收集三方确认（用户交互式 TTY；Agent/分支回执来自可信宿主），**不长期持有全局写锁**；
3. 正式持锁后重新扫描并核对摘要；源状态任何变化 → 旧确认失效，重新预览与确认；
4. 任一方拒绝、缺席、凭据过期、摘要变化、目标冲突 → 不提交。

用户确认不得提供绕过步骤的 `--yes`；Agent/分支确认不得由 `--confirmed-by`、普通文件或同一用户代输入冒充。

## 8. Workspace 与叙述

- `agents/<agent_id>/workspace.json`：机器可验证身份元数据，由可信宿主管理；模型工具不得修改 `agent_id`、`created_by_fork_event_id`、模板版本；
- `identity.md`：宿主生成**中性骨架**，只说明文件用途、维护边界与"尚未形成自我描述"，不预填人格/关系/目标/经历/承诺；Agent 在首次可信运行时自行形成叙述；不得复制源 Agent 的 `identity.md`；
- `current.md`：**不继承源状态**（包括只读快照）；新 Agent 创建空白/中性 `current.md`；未来的上下文交接应另立带来源与时间戳的 handoff 对象，不在 1a-7 范围；
- 无 `workspace.json` = legacy，不虚构身份历史；迁移显式、可重复、不覆盖 `identity.md` / `current.md` / 记忆。

## 9. Registry 派生

- 以 `agents/` 目录枚举；目录名通过 `agent_id` 校验；
- `workspace.json.agent_id` 必须与目录名一致；
- 无 workspace = legacy；
- `prepared`/未提交目标不得列为可用 Agent；格式错误、身份不匹配、链接目录必须报告异常，不得静默跳过；
- 姐妹关系由根级 fork 事件扫描派生；允许可重建缓存，**不建根级权威 registry**。

## 10. 权限

- 当前 policy 是根级全局 `policy/policy.json`，没有 per-Agent/per-Branch ACL；
- 只能承诺：分化与分支**不扩大**授权；分支/新 Agent 不得突破可信宿主、根级 policy、任务级限制；
- 不得声称"新 Agent 自动拥有独立的默认拒绝策略"；per-Agent policy 需另行设计。

## 11. 并发与格式

- 根级 `AgentLock` 仍是单写者锁；分支可并发计算，写记忆必须串行；
- **Backup 升级 v2**：Agent allowlist 增加 `workspace.json`；根 allowlist 增加 `forks/`、`staging/`；manifest/creator/verifier 同步；v1 归档继续可验证；
- **Backup v2 保留 `legacy_count` / `v1_count` 原语义**：仍只统计记忆卡 schema 分布；`memory_count = legacy_count + v1_count`；workspace/fork 元数据不混入记忆计数；零记忆 Agent 三项为 0；
- **Export 保持 v1 memory-only**，不捆绑 Workspace；需要携带身份元数据时另立 Export v2；
- 不得用"忽略未知文件"伪兼容新格式。
