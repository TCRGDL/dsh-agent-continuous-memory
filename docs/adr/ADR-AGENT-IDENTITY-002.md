# ADR-AGENT-IDENTITY-002：运行分支、记忆归属与显式身份分化

- **状态**：Accepted（设计层面采纳；实现待 1a-7 编码，未开始）
- **版本**：v0.2（2026-11-07，依据 1a-7 复审决议修订）
- **关系**：扩展 `ADR-AGENT-IDENTITY-001`，不取代其原则
- **适用阶段**：Stage 1a-7 设计与实现

## 0. 一句话原则

**分支可以成长为姐妹，但不能因为复制了记忆就被系统误判为另一个人；也不能因为她们有共同过去，就永远被绑在同一份记忆里。**

## 1. 背景

ADR-001 已确定 `agent_id` 是稳定身份，不由模型、客户端、终端或 session 决定；分叉产生新 `agent_id` 并保留继承来源。它没有回答：一个 Agent 同时派出多个执行分支时，分支是不是新 Agent、分支记忆归谁、何时以及如何分化。

本 ADR 冻结这层边界。

## 2. 决策

### D1：三层概念，`run_id` 不进入记忆

| 层 | 标识 | 持久性 | 用途 |
| --- | --- | --- | --- |
| Agent 身份 | `agent_id` | 长期 | 记忆归属、权限主体、备份单位 |
| 运行分支 | `branch_id` | 随分支生命周期（宿主管理） | 记忆来源、局部经验、整合线索 |
| 运行实例 | `run_id` | **仅本次执行** | 日志/诊断，不写入记忆卡 |

- `branch_id`、`run_id` 不得替代 `agent_id`；
- `run_id` 不进入 `meta`；
- 性格/风格差异属于运行配置（`persona_ref`），**不进入** `workspace.json` 的身份字段，不参与身份判定。

### D2：分支默认不是 Agent，也不得存成 Agent 目录

- 分支属于主 Agent，不自动注册新 `agent_id`；
- 分支数据不得写成 `agents/<branch_id>/`：Backup 会把 `agents/` 下每个目录当独立 Agent，Export 以 `source_agent_id` 为界；
- 分支是**记忆上的来源标签**加宿主侧的逻辑概念，不是新的存储根。

### D3：记忆归属与来源分离

- 记忆所有者始终是 `agent_id`；
- 分支产生的持久记忆可用可选字段 `origin_branch_id`（或阶段内的等价标签）标注来源，但它不改变所有权；
- 现有 `origin`（`experienced/learned/inferred`）继续表达认识论来源，**不得**改作 Agent/分支归属；
- 主 Agent 整合分支经验时，新卡片 `origin` 不得为 `experienced`（除非亲历），`sourceRefs` 指向来源；
- 分支临时上下文不得自动持久化。

### D4：分化是显式事件，不是复制目录

- 只有显式身份分化事件才产生新 `agent_id`；
- 分化必须由**用户、原 Agent、拟分化分支三方分别确认**，由**可信宿主验证并执行**；
- 模型只能提出建议，不能创建 Agent、分配身份或伪造确认；
- 原 Agent 的 `agent_id` 与已有记忆**不可被修改**。

确认记录是系统可审计的交互声明，不被描述为对模型主观意识或真实意愿的技术证明。

### D5：物理复制，保留 memory ID，重写归属

- 分化复制源 Agent 在分化时刻**存在且通过完整性检查**的记忆卡，覆盖 active / superseded / archived；
- 不复制 quarantine、索引、删除日志；存在未解决删除事务或扫描问题时禁止分化；
- **副本必须把卡片 `agentId` 改写为新 `agent_id`**（当前读取会校验卡片所有者）。因此不得声称副本与源文件逐字节相同；
- **保留原 memory ID**：`(agent_id, memory_id)` 才是逻辑主键，跨 Agent 重复 ID 合法；`sourceRefs` / `supersedes` 关系因此在副本内继续成立，但解析必须限定在当前 Agent 命名空间；
- 来源信息由**权威 fork 事件**记录（见 D6），不要求每张卡再加字段；可选标签 `fork:<event_id>` 仅用于人读。

### D6：fork 事件只有一份权威记录

- 权威位置：`<root>/forks/<fork_event_id>.json`（根级、只读发布、不可原地改写）；
- 两个 Agent 的 `workspace.json` 只保存 `fork_event_id` 引用，不构成第二份权威事实；
- 事件至少包含：`fork_event_id`、`source_agent_id`、`target_agent_id`、`created_at`、`confirmed_by`（user/source_agent/branch 三条记录）、规范化共同记忆清单（每条：memory ID、源文件 SHA-256、字节数、status、目标副本路径）、清单摘要 `common_memory_digest`、`common_memory_count`、`common_memory_cutoff`、`status`（`committed` / `aborted`）；
- 时间戳只描述分化时刻，**不能单独充当共同记忆截面的证明**；清单本身才可验证。

### D7：Workspace 元数据与叙述分离

- `agents/<agent_id>/workspace.json` 是机器可验证的身份元数据，**由可信宿主管理**；
- `identity.md` 是 Agent 的自我叙述，`current.md` 是当前状态；二者不由 `workspace.json` 派生；
- 模型不得通过普通记忆写入接口修改 `workspace.json`、`agent_id`、分化事件或可信字段；
- 无 `workspace.json` 的既有 Agent 明确为 **legacy**，不得自动生成虚构身份历史；
- 迁移/初始化必须可重复执行，且不得覆盖已有 `identity.md`、`current.md` 或记忆。

### D8：Registry 由扫描派生

- Agent 枚举以 `<root>/agents/<agent_id>/` 目录为准，`workspace.json` 是该 Agent 的权威元数据；
- Registry 由扫描即时派生；允许可重建缓存，**不建立根级权威 registry**；
- 目录名必须通过 `agent_id` 校验；`workspace.json.agent_id` 必须与目录名一致；
- 格式错误、身份不匹配、链接目录必须报告异常，不能静默跳过；
- 姐妹关系由共同的 `fork_event_id` 推导。

### D9：权限边界如实描述

- 当前策略是根级单文件 `policy/policy.json`，**没有** per-Agent / per-Branch ACL；
- 只能承诺：分化与分支不会扩大授权；分支/新 Agent 不得突破可信宿主、根级 policy 与任务级限制；
- 不得声称"新 Agent 自动拥有独立的默认拒绝策略"——该能力尚不存在；
- per-Agent policy 需另行设计并处理归档兼容。

### D10：并发与格式兼容

- 根级 `AgentLock` 仍是单写者锁；分支可以并发计算，但写记忆必须串行；
- **Backup 升级 v2**：Agent 目录 allowlist 增加 `workspace.json`，根 allowlist 增加 `forks/`（以及受控 `staging/`）；manifest/creator/verifier 同步，旧 v1 归档继续可验证；
- **Export 保持 v1 memory-only**，不自动捆绑 Workspace；未来需要携带身份元数据时再定义 Export v2；
- 不得用"忽略未知文件"伪兼容新格式。

## 3. 后果

### 正面

- 多分支调度不污染身份注册；
- 分化是可审计事件，而非隐式目录复制；
- 共同过去可验证，但未来记忆独立；
- Backup/Export 的"一个 Agent = 一个目录"契约保持。

### 代价 / 未决

1. 分化事务跨两个 Agent 目录 + 一个根级事件，必须设计单一提交点与中断恢复；
2. Backup v2 需要同时支持 v1 验证；
3. 跨 Agent 重复 memory ID 由 `(agent_id, memory_id)` 处理，未来 Import 必须显式解决冲突；
4. 三方确认的交互形态（CLI / 宿主 UI）待 1a-7 设计细化；
5. 分支运行时、并发协调、per-branch ACL 均不在 1a-7。

## 4. 与 ADR-001 的关系

本 ADR 补充而非修改 ADR-001：身份不由模型/终端决定、同模型不等于同 Agent、分叉产生新身份并保留来源、身份不等于权限，全部继续成立；本 ADR 只把"分叉"细化为"三方确认 + 宿主执行 + 权威事件 + 物理副本 + 共同截面"。
