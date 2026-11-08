# ADR-AGENT-IDENTITY-002：Agent Persona Model（主人格、子人格与会话）

- **编号**：ADR-AGENT-IDENTITY-002
- **版本**：v1.0（2026-11-09，依据 Stage 1a-7 架构重审任务书重写）
- **状态**：Accepted（设计层面；实现待 1a-7 分段编码）
- **关系**：取代 2026-11-07 的旧版 ADR-002（运行分支 / 显式身份分化）；被替代内容见附录 A
- **适用范围**：主人格、子人格、persona_id、session_id 绑定、人格级记忆来源；不涉及身份分化实现

## 1. 背景

旧版 ADR-002 把"运行分支"当成主要模型，并设计了 fork 事件、物理复制、三方确认与崩溃恢复。该模型把调度层与身份层混在一起，且大部分事务机制在本阶段无法可靠实现。

经架构重审，最终模型确定为：

> **一个 Agent、一个主人格、多个子人格分身。**

- 一个 Agent 只有一个稳定的 `agent_id`；
- 一个 Agent 有一个**主人格**，代表基础人格、核心原则与默认行为；
- 一个 Agent 可以有零个或多个**子人格**，各自有 `persona_id`；
- 每个会话有独立 `session_id` 与会话上下文；
- 所有子人格属于同一个 Agent，共享 Agent 身份、关系连续性与 Agent 级长期记忆主体。

## 2. 决策

### P1：一个 Agent、一个稳定 `agent_id`

- `agent_id` 是长期身份，不由模型、模型版本、API、客户端、设备、终端、会话或人格决定；
- 更换模型或运行载体不改变 `agent_id`；
- 普通子人格创建**不产生**新的 `agent_id`；
- 只有未来显式身份分化才产生新 `agent_id`，本阶段不实现。

### P2：主人格与子人格

- 每个 Agent 有且仅有一个主人格，`main_persona_id` 指向它；
- 子人格数量为零到多个，每个有独立 `persona_id`；
- `persona_id` 格式：`/^[a-z0-9][a-z0-9_-]{0,31}$/`；`main` 保留给主人格；
- 子人格是同一 Agent 的行为面向，不是独立 Agent、不是独立 Workspace、不是独立记忆库。

### P3：`persona_id` 与 `session_id` 都不是身份

- `persona_id` 表示人格配置，不等于 `agent_id`；
- `session_id` 表示一次会话/运行窗口，不等于 `persona_id`；
- 同一人格可运行在多个会话；不同人格也可分别运行在多个会话；
- 会话本身不构成身份，也不自动继承任何 Agent 身份或记忆。

### P4：人格配置的职责边界

人格配置可以影响表达风格、行为偏好、工作习惯、专业侧重点、交流方式与任务处理策略。

人格配置**不得**：

- 修改 `agent_id`、`main_persona_id` 或 Agent 核心身份资料；
- 改写、伪造或删除真实经历、关系连续性、重要承诺或历史事实；
- 把某个人格的经历伪装成另一个人格的亲历；
- 改变既有记忆卡里的 `personaId` 或来源字段；
- 提升权限或绕过可信宿主绑定。

人格配置可调整，但历史不可由配置覆盖。

### P5：会话绑定由可信宿主管理

- 可信宿主维护 `session_id -> { agent_id, persona_id }` 绑定；
- 模型不能通过提示词、工具参数或自我声明决定自身 `agent_id` / `persona_id`，也不能据此获得额外权限；
- 没有可信绑定的新会话不得擅自继承已有 Agent 的身份与记忆；
- 绑定关系是运行时状态，**不写入记忆根**，也不进入 Backup/Export 的本阶段格式。

### P6：记忆归 Agent，来源记人格

- 记忆的所有者是 `agent_id`；
- 新记忆卡可以带可选 `personaId`，记录由哪个人格产生或确认；
- 没有 `personaId` 的旧卡视为**来源未知**，不得自动归属给主人格；
- 不同人格共享 Agent 级记忆，但不得把对方的经历伪装成自己的亲历；
- 会话临时上下文不自动成为长期记忆。

### P7：普通子人格创建不产生新 Agent

普通子人格创建只做：

- 在 `workspace.json` 的 `personas[]` 中增加一条记录；
- 分配新的 `persona_id`；
- 不创建 `agents/<persona_id>/`，不创建新 Workspace，不复制记忆，不执行分化事务。

### P8：人格切换

- 同一会话是否允许切换人格由宿主决定；1a-7 只冻结约束，不实现运行时；
- 无论采用何种方式：切换不改变 `agent_id`；不改变既有记忆的来源；不把旧人格的临时上下文伪装成新人格的经历；
- 若切换影响当前会话上下文，宿主必须明确处理方式（新会话或显式上下文重建）；
- 切换不得改写历史卡片的 `personaId`。

### P9：并发写入沿用单写者原则

- 多会话/多人格可以并行运行，但写记忆必须遵守根级单写者锁或可信宿主的串行化协调；
- 并发冲突不得静默覆盖同一张记忆卡；
- 本阶段只设计约束，不实现多人格并行运行时。

### P10：身份分化推迟

Stage 1a-7 **不实现**：

- 身份分化事务与双方确认；
- `fork_event` 事件系统；
- 分化记忆物理复制；
- 分化中断恢复、多代追溯、跨 Agent 同步。

旧版 fork 设计保留为未来扩展记录（附录 A），但不得混入普通子人格机制。当前设计只需保证未来不会因数据结构而彻底无法支持显式分化。

### P11：最小数据与格式兼容

- Agent 级身份与人格注册表放在 `agents/<agent_id>/workspace.json`；
- 人格行为文本由宿主配置或后续 Persona 文件承载，不塞进 `workspace.json` 的注册表；
- `workspace.json` 的引入触发 **Backup v2**；Backup v1 归档继续可验证；
- 记忆卡的 `personaId` 是 v1 卡片 front matter 的可选附加字段，不提升 `schema_version`；旧卡缺省为来源未知；
- Export 保持 v1 memory-only；卡片 meta 中的 `personaId` 随行导出，workspace/vault 不进入 Export。

## 3. 后果

### 正面

- 一个 Agent 的身份与记忆主体保持稳定；
- 多个人格只是行为面向，不制造新身份；
- 记忆来源可以追踪到人格，而不是只到 Agent；
- 不引入 fork 事务的复杂度；
- Backup v2 的增量只有一个 `workspace.json`，可控。

### 代价 / 未决

1. `workspace.json` 的引入需要 Backup v2 与 verifier 双版本；
2. 旧 Agent 没有 `workspace.json` 时，主人格与人格来源均未知，需要显式迁移而不是自动补造；
3. `personaId` 是卡片 front matter 的可选字段，解析器需保留，旧工具忽略时不能丢失；
4. 人格行为配置的存放位置（宿主 vs 记忆根）仍需在实现前定稿；本 ADR 只冻结"注册表在 workspace，行为文本不在 workspace"；
5. 多人格并行的运行时协调不在本阶段。

## 4. 与 ADR-001 的关系

本 ADR 是 ADR-001 的人格层补充：

- 身份与模型/终端/会话分离、身份不等于权限、记忆来源真实性、分叉新身份等原则继续成立；
- ADR-001 §2.9–2.11 与本 ADR 一致；
- 旧 ADR-002 的 fork 设计被本 ADR 取代，但历史决策保留在附录 A。

## 附录 A：被替代的旧 ADR-002 决策（2026-11-07，历史记录）

旧版把"运行分支"作为核心模型，并提出：

| 旧决策 | 状态 | 原因 |
| --- | --- | --- |
| `branch_id` 表示运行分支 | **被替代** | 本阶段不引入 branch_id；persona_id 不能表示任务分支 |
| 分支不是 Agent、不得写成 Agent 目录 | 原则**保留** | 仍然正确；现在由 persona 继承该原则 |
| 物理复制记忆、保留 memory ID、改写 `agentId` | **延期** | 属于未来身份分化；本阶段不实现 |
| 根级 `forks/<event>.json` 权威事件 | **延期** | 属于未来身份分化；当前不建 forks/ |
| `created_by_fork_event_id` / `shared_origin` | **延期** | 同上；工作区字段暂不包含 |
| 三方确认 + 可信宿主执行 | **延期** | 未来分化阶段重新设计，当前不实现 |
| `fork-YYYYMMDD-<32hex>` 事件 ID | **延期** | 同上 |
| Backup v2 支持 forks/ 与 staging/ | **被替代** | 1a-7 的 v2 只增加 `workspace.json`；不引入 forks/、staging/ |
| Export 保持 v1 memory-only | **保留** | 仍然适用 |
| 分化前不实现分支运行时 | **保留** | 本阶段同样不实现 |

保留的历史原则：身份不由模型/终端决定；分化才产生新 Agent；继承必须保留来源；共同起源不是主从；单写者锁。

已归档的理由：旧方案的事务与信任链在实现前被三家独立审查指出多项 BLOCKER（伪造回执、可篡改事件、target 抢占、崩溃矩阵缺口等），详见 `review_outbox/external_20261109/REVIEW_RESULTS.md`。本阶段不尝试修补这些机制，而是把分化整体延期。

## 附录 B：人物字段最小集

`workspace.json`（格式 v1）最小字段：

```json
{
  "format": "agentmemory-workspace",
  "format_version": 1,
  "agent_id": "fenix",
  "display_name": "Fenix",
  "created_at": "2026-11-09T00:00:00.000Z",
  "template_version": 1,
  "main_persona_id": "main",
  "personas": [
    {
      "persona_id": "main",
      "display_name": "Fenix",
      "status": "active",
      "created_at": "2026-11-09T00:00:00.000Z",
      "config_ref": "host:default"
    }
  ]
}
```

- `personas[]` 必须包含 `main_persona_id`；`persona_id` 唯一；
- `status` ∈ `active | disabled`；
- `config_ref` 是宿主配置引用，可为空；人格行为文本不写入该文件；
- legacy Agent 可无该文件；有文件但 `main_persona_id` 为空视为非法（迁移中的显式 legacy 表示需另立字段，见设计文档）。
