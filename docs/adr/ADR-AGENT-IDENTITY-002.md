# ADR-AGENT-IDENTITY-002：Agent Persona Model（主人格、子人格与会话）

> 身份语义修订（2026-11-27）：本文档中与“不同 AI 个体可共用 `agent_id`”相关的旧表述，已被 `docs/adr/ADR-AGENT-IDENTITY-003.md` 与 v1.0 计划 §3.3 修订。实现约束仍有效，但不得推导出跨 AI 个体共享身份。

- **编号**：ADR-AGENT-IDENTITY-002
- **版本**：v1.3（2026-11-10，第三轮复审修订：Export v2 顺序、Legacy 语义、Registry 完整性不变式）
- **状态**：Accepted（设计已冻结；1a-7.1 起按此实现）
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

- 每个 Agent 有且仅有一个主人格，`main_persona_id` 固定为 `"main"` 并指向它；主人格不得停用；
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

### P6：记忆归 Agent，来源记人格（卡片 schema v2）

- 记忆的所有者是 `agent_id`；
- 新记忆卡使用 **schema v2**（`schema_version: "2"`），必须包含 `persona_id`；v1 卡不含该字段，不通过“未知字段”承载人格信息；
- `persona_id` 的语义是**记录者/产生者**：哪个人格产生或提交了这张卡。它不表示“亲历者”（由 `origin` 表达），也不表示“确认者”（由 `sourceRefs` 等表达）；
- `persona_id` 写入后不可修改；纠错必须新建卡片并通过 `supersedes` / 未来 `reconfirmed_at` 表达，不得改写历史归属；
- 磁盘 front matter 使用 snake_case `persona_id`；API 对象与 Export JSONL 的 `meta` 使用 camelCase `personaId`；两者一对一映射，不重命名、不丢失；
- v2 卡引用的 `persona_id` 必须存在于对应 Agent 的 `workspace.json`；**新写入只能使用 `status: active` 的人格**，历史卡可以引用后来被停用（disabled）的人格；
- 主人格固定为 `main`，且不得停用（`status` 必须保持 `active`）；
- 没有 v2 卡片的旧 Agent 视为**人格来源未知**，不得自动归属给主人格；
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
- 根级 `workspace-registry.json` 记录已初始化 Agent 及其 workspace 摘要，用于区分“当前没有注册记录”和“workspace 丢失”；
- 人格行为文本由宿主配置或后续 Persona 文件承载，不塞进 `workspace.json` 的注册表；
- `workspace.json` / registry 的引入触发 **Backup v2**；Backup v1 归档继续可验证；
- 记忆卡人格来源使用 **schema v2**；v1 卡保持不变，绝不用未知字段承载；
- Backend/Verifier **先支持 v2 格式，再允许写入 workspace 或 v2 卡片**，避免中间版本无法备份；
- Export 升级为 **v2**（JSONL 增加 `v2` 记录与 counts）；v1 Export 继续可验证；
- 人格注册表不进入 Export；Restore/Import 必须显式处理其缺失。

### P12：可信 Persona 来源

Persona 只能来自两类可信上下文，二者都不是模型请求参数：

1. **可信宿主 Session**：Adapter/宿主在会话创建时从本地绑定表得到 `{ agent_id, persona_id, session_id }`，注入执行上下文；模型提示词、工具参数、普通请求体不得携带或覆盖 `agent_id`/`persona_id`。
2. **本地管理操作**：用户在真实 TTY、持根级 `AgentLock` 的环境执行 `agent init/migrate`、`persona create/disable`。这些命令只能创建/迁移 Workspace 与人格注册表，不能替模型伪造 Session 绑定。

边界：

- 模型只能“提议”人格创建或切换；执行需要用户/宿主确认；
- 写卡 API 从执行上下文取得 `persona_id`；**没有可信上下文时不得写任何版本的记忆卡**；v1 写入只保留给明确授权的旧版兼容或本地维护路径，不能成为未绑定模型会话的旁路；
- `agent_id` 始终由宿主绑定或本地管理命令给出，不从请求体推断；
- Persona 配置（`config_ref`）不得指向可执行代码或任意本地文件；核心只把它当不透明字符串。

### P13：Legacy 判定不能只看文件缺失

- “没有 `workspace.json`”只表示**未初始化候选**，不等于 Legacy；
- 明确初始化过的 Agent 必须登记在根级 `workspace-registry.json`，记录 workspace 的 SHA-256；
- 判定表：
  - registry 无该 Agent、无 workspace → `uninitialized`（**当前没有发现该 Agent 的注册记录**，只是未初始化候选；读取记忆可以，人格相关操作拒绝；不得据此断言历史上从未初始化）；
  - registry 无该 Agent、有 workspace → `unregistered_workspace`（异常；fail-closed，需人工 adopt）；
  - registry 有该 Agent、workspace 缺失 → `missing_workspace`（异常；fail-closed，禁止当 Legacy）；
  - registry 有该 Agent、workspace 哈希不匹配 → `corrupt_workspace`（异常；fail-closed）；
  - registry 缺失、根内任何 Agent 有 workspace → `registry_absent_with_workspace`（异常；fail-closed）；
  - registry 缺失、所有 Agent 均无 workspace → `pre_workspace_root`（合法过渡态，Backup v2 如实标记）。
- 任何异常状态都不得静默降级为 Legacy，也不得自动重建 workspace。
- **Registry 的保证范围**：它能发现“workspace 单独缺失”“workspace 哈希不符”“workspace 未登记”等本地不一致；两类历史它无法证明：① registry 与所有 workspace 同时丢失；② **某个 Agent 的 workspace 与其 registry 条目被一起删除**（哪怕根级 registry 仍存在，也发现不了这个 Agent 曾经存在过）。它是本地一致性检测机制，不是不可篡改的身份账本；本阶段不引入外部注册系统。
- **完整性不变式**：`registry.agents` 与已初始化 Agent 的 workspace 一一对应——不得有 workspace 而无条目，也不得有条目而无 workspace；`initialized` 的 Agent 必须同时具备 workspace 文件与 registry 条目。该不变式由 Backup Verifier 强制校验。

### P14：实施顺序与格式过渡

1. **先**实现 Backup v2 Creator/Verifier（接受 `workspace.json` 与 registry，v1 归档继续 valid；v2 卡片可被计数）；
2. **再**实现 workspace 初始化/迁移与 registry 写入；
3. **再**实现 **Export v2 Creator/Verifier**（JSONL 增加 `v2` 记录与三计数；v1 Export 继续 valid）；
4. **再**启用 v2 卡片写入（`persona_id` 必填）——此时 Backup 与 Export 都已能识别 v2 卡；
5. **最后**实现 CLI 只读接口与回归测试。

过渡窗口约束：

- 旧 v1 Creator 遇到 `workspace.json` 会 fail-closed（好），因此 Workspace 写入不得早于 Backup v2 部署；
- v2 parser/serializer **可以提前实现**，但在 Backup v2 与 Export v2 都支持之前，**生产环境禁止启用 v2 卡片写入**；
- Export v2 不得与 v2 卡片写入合并成一步交付；
- 任何 v1 Creator 都不得把 v2 卡片计数为 legacy；升级后的 Creator 显式拒绝未知 `schema_version`；
- v1 归档与 v1 Export 永久可验证；新归档按版本选择分支。

## 3. 后果

### 正面

- 一个 Agent 的身份与记忆主体保持稳定；
- 多个人格只是行为面向，不制造新身份；
- 记忆来源可以追踪到人格，而不是只到 Agent；
- 不引入 fork 事务的复杂度；
- Backup v2 的增量只有 `workspace.json` 与 `workspace-registry.json`，范围可控。

### 代价 / 未决

1. `workspace.json` 的引入需要 Backup v2 与 verifier 双版本；
2. 旧 Agent 没有 `workspace.json` 时只标记为未初始化候选，主人格与人格来源均未知，需要显式迁移而不是自动补造；
3. v2 卡片的 `persona_id` 是必填字段，旧 v1 serializer 不写该字段；v2 parser/serializer 必须成对实现，不能依赖“未知字段被保留”；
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
| Export 保持 v1 memory-only | **被替代（历史决策）** | 最终方案采用 Export v2；v1 归档仍可验证 |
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
- `config_ref` 是宿主配置引用，可为空；必须匹配 `^host:[a-z0-9][a-z0-9_-]{0,63}(?:/[a-z0-9][a-z0-9_-]{0,63}){0,3}$`；禁止 `..`、绝对路径、反斜杠、NUL；人格行为文本不写入该文件；
- legacy Agent 可无该文件；有文件但 `main_persona_id` 为空视为非法（迁移中的显式 legacy 表示需另立字段，见设计文档）。
