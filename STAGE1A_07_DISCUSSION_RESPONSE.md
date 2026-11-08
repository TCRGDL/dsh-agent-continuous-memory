> **历史文档（已被取代）**：本文件是 2026-11-07 对分支/分化讨论稿的回应，已被 2026-11-09 的 Agent Persona Model v1.0 取代。仅作历史记录。

# Stage 1a-7 讨论回应：对身份与分支模型的评价与修正建议

- **版本**：v0.1（2026-11-07）
- **性质**：架构讨论回应；**未修改任何业务代码或格式**
- **配套文档**：
  - [`STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md`](./STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md)
  - [`docs/adr/ADR-AGENT-IDENTITY-002.md`](./docs/adr/ADR-AGENT-IDENTITY-002.md)
- **结论**：方向正确，建议按"三处收窄 + 一个格式前置"进入 1a-7；不建议现在实现分支运行时或自动分化。

---

## 一、我的独立评价

### 支持的核心判断

1. **分支 ≠ Agent**：任务派生不应触发身份注册。这是整套模型的地基。
2. **三层分离**（Agent / Branch / Run）与 ADR-001 的"身份与运行载体分离"一致。
3. **分化是显式事件**：复制目录不等于建立新个体；分化必须可审计、可追溯。
4. **共同起源而非主从**："姐妹"关系比 `parent_agent_id` 更准确，也避免分化后仍存在隐式所有权。
5. **记忆必须保留来源**：主 Agent 未亲历的事情不能写成亲历。

### 我认为需要收窄的三处

| 讨论稿 | 我的修正 | 理由 |
| --- | --- | --- |
| `branch_id` 可选持久标识 + 分支级记忆 | 1a-7 只把它当**卡片来源标签**，不建独立分支存储 | 分支若落成 `agents/<branch_id>/`，Backup/Export 会把它当独立 Agent，直接破坏 1a-6 契约 |
| `run_id` 出现在记忆模型 | **不写入记忆**，只用于日志/审计 | 运行细节不是身份数据；每天几百次 run 会污染长期记忆 |
| `parent_agent_id` | 改为对称的 `fork_event_id` / `shared_origin` | `parent_agent_id` 暗示永久主从与所有权，与"独立姐妹"矛盾 |

另外两点补充：

- **`origin` 不能复用**：现有 `origin` 是 `experienced/learned/inferred`（认识论来源），讨论稿的"谁经历的"是另一层；建议用可选 `origin_branch_id` 表达分支来源，不要改 `origin` 语义。
- **性格差异不是身份差异**：`persona_ref` 属于运行配置，不能进入身份元数据，也不能参与身份判定。

---

## 二、与当前代码/格式/ADR 的冲突（源码证据）

| # | 冲突 | 证据 | 影响 |
| --- | --- | --- | --- |
| C1 | 分支目录 vs "一个 Agent 一个目录" | `src/core/paths.ts:36-60`；Backup 枚举 `agents/` 每目录并 `assertAgentId`（`src/backup/create.ts:239` 起）；Export 以 `source_agent_id` 为界（`src/backup/verify.ts:53`） | 分支不得写成 `agents/<branch_id>/` |
| C2 | 新的 Agent 级文件会触发 Backup 格式升级 | Agent allowlist 固定（`create.ts:61-68`），未知文件 fail-closed | `workspace.json` / fork 记录必须走 **v2** |
| C3 | 根级 registry 会触发根 allowlist 变更 | 根 allowlist `create.ts:60` | 优先用派生扫描，不建权威 registry |
| C4 | 分支级权限与根级 policy 冲突 | `policyPath` 单文件（`paths.ts:57`） | 1a-7 分支继承 Agent 权限 |
| C5 | 并发分支与单写者锁冲突 | `AgentLock` 根级单写者（`src/core/lock.ts`） | 分支可并发计算，写记忆必须串行 |
| C6 | ADR-001 未覆盖分支/共同起源 | `docs/adr/ADR-AGENT-IDENTITY-001.md` | 新增 ADR-002 扩展，不重写 001 |
| C7 | v0.9 计划没有 1a-7 | `分阶段计划书_v0.9.md` 只有 1a/1b | 阶段顺序调整需正式记录，不能只写在讨论稿里 |

---

## 三、建议的关键修正

1. **字段命名**
   - `origin_branch_id`（卡片可选）而不是 `branch_id`——明确它表示来源，不是归属身份。
   - `shared_origin` = `fork_event_id`；不用 `parent_agent_id`。
   - `run_id` 不进 meta。

2. **共同记忆截面必须可验证**
   - 分化时记录 `common_memory_cutoff`（时间）、`common_memory_count`、`common_memory_digest`（复制清单摘要）。
   - 不能只写"某时刻之前"这种模糊描述。

3. **复制策略**
   - 1a-7 建议**物理复制**（原始字节），与现有 Backup/Export 语义一致；
   - memory id 仅在 Agent 内唯一，跨 Agent 可能重复，Import 阶段必须显式处理；
   - 复制卡片带 `fork_event_id` 来源标记，源 Agent 只读。

4. **分化授权**
   - 用户/可信宿主确认；模型只能**提议**；
   - 需要幂等：同一 `fork_event_id` 重试返回既有结果，冲突则拒绝。

5. **Registry**
   - 先用 `workspace.json` 作为 Agent 级权威，registry 由扫描派生；
   - 不建根级权威索引，避免再动根 allowlist。

---

## 四、对 A–E 问题的简答

- **A**：三层可行；run 不落盘；分支判定"宿主是否显式指派 branch_id 并允许写记忆"；性格放 persona_ref。
- **B**：1a-7 不建独立分支存储；分支经验写卡片 + 标签；整合时新卡 `origin` 不得为 experienced，`sourceRefs` 指向来源；并发靠单写者锁。
- **C**：分化需用户确认、事件 ID、共同截面摘要、物理复制、源只读、幂等；共同起源对称记录。
- **D**：分支继承权限、不提升；不做 per-branch ACL；分化必须宿主执行；工具参数不得覆盖身份。
- **E**：Backup/Export v1 先不动；实现 workspace 时升 v2；旧 Agent 无 workspace.json 视为 legacy；Restore 时不得把分支目录当 Agent。

---

## 五、推荐的最小实现路径

1. **1a-7.1**：冻结本设计 + ADR-002；更新计划阶段编号（不写代码）。
2. **1a-7.2**：`workspace.json` 读写与 legacy 兼容；Backup/Export **v2** 格式与 verifier。
3. **1a-7.3**：只读 registry 扫描 + `agent list/status`。
4. **1a-7.4**：显式分化（持锁、临时目录、幂等、复制、共同截面）。
5. **1a-7.5**：`origin_branch_id` 可选字段与过滤。

分支运行时、并发协调、per-branch 权限、跨设备同步、自动分化、Restore/Import 均不在 1a-7。

---

## 六、需要拍板的开放问题

1. 物理复制 vs 只读引用（建议复制）。
2. 复制后的 memory id 保留还是重发（建议保留 + 记录来源，Import 时处理重复）。
3. `workspace.json` 放 `agents/<id>/workspace.json` 是否可接受（会触发 Backup v2）。
4. registry 派生扫描是否足够。
5. 分化需要哪些确认方（用户单方 / 用户 + 主 Agent / 三方）。
6. 分支卡片默认是否进入 Agent 召回，还是需要过滤开关。
7. 1a-7 → 1b → 1c 是否正式替换 v0.9 的阶段顺序。

---

## 七、本轮交付与边界

- 本轮**没有修改** `src/`、测试、Backup/Export 格式或 CLI；
- 新增两份设计文档与一份 ADR（提议中）；
- 现有 273 项测试与格式契约保持不变；
- 等待独立复审后再决定是否进入 1a-7.2 编码。
