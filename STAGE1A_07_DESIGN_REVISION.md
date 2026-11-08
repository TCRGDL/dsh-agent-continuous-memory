> **历史文档（已被取代）**：本文件记录 2026-11-07 的分支/分化设计修订，已被 2026-11-09 的 Agent Persona Model v1.0 取代。仅作历史记录，不代表当前设计。

# Stage 1a-7 设计修订说明 v0.2（对应复审决议 v0.1）

- **版本**：v0.2（2026-11-07）
- **性质**：设计修订，**未修改业务代码、Backup/Export 格式或 CLI**
- **修订对象**：`ADR-AGENT-IDENTITY-002.md`、`STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md`、`STAGE1A_PLAN.md`
- **新增**：`docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md`

---

## 一、六项决议的落实位置

| 决议 | 落实内容 | 位置 |
| --- | --- | --- |
| 1. 物理复制 | 只复制通过完整性检查的 active/superseded/archived；不复制 quarantine/index/journal；有未解决事务禁止分化 | 设计 §4.2、§4.4 |
| 1. 不逐字节复制 | 副本**改写 `agentId`**；保留正文/时间/状态/来源引用；不声称字节相同 | ADR D5；设计 §4.4；冲突清单 C4 |
| 2. 保留 memory ID | 逻辑主键 `(agent_id, memory_id)`；引用解析限定命名空间；Import 需显式处理同 Agent 冲突 | ADR D5；设计 §4.5 |
| 3. workspace.json + Backup v2 | `agents/<id>/workspace.json`；根 allowlist 加 `forks/`、`staging/`；manifest v2；verifier 按版本分支；v1 仍可验证；**Export 保持 v1** | ADR D7/D10；设计 §七 |
| 4. 派生 Registry | 目录 + workspace 扫描；异常不得静默跳过；不建根级权威 registry | ADR D8；设计 §六 |
| 5. 三方确认 + 宿主执行 | user / source_agent / branch 三条确认，绑定同一事件与清单摘要；宿主验证执行；模型只能提议 | ADR D4；设计 §4.1 |
| 6. 1a-7 → 1b → 1c | 正式采用；v0.9 保留；新增版本化 addendum | `PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md`；`STAGE1A_PLAN.md` 第七节 |

## 二、五项额外修正的落实

| 修正 | 处理 |
| --- | --- |
| 2.1 卡片含 `agentId`，不能逐字节复制 | 副本改写归属字段；来源由 fork 事件清单记录，不依赖逐字节相同 |
| 2.2 `identity.md` / `current.md` 不能盲目复制 | 目标生成自己的 identity 元数据与 `identity.md`；`current.md` 不作为持续状态继承（如需快照，仅在事件中注明来源） |
| 2.3 fork 事件单一权威 | 权威记录固定为 `<root>/forks/<fork_event_id>.json`；双方 workspace 只保存引用；事件含规范化清单与摘要；prepared→committed 通过 rename 提交 |
| 2.4 policy 是根级全局 | ADR/设计删除"新 Agent 自动默认拒绝"表述；只承诺不扩大授权；per-Agent policy 另立设计 |
| 2.5 分支记忆与运行上下文分开 | `run_id` 不入卡；`persona_ref` 属宿主配置；`origin_branch_id` 只标来源，不改变所有者；临时上下文不自动持久化 |

## 三、ADR-002 最终原则（v0.2）

1. 分支默认共享 `agent_id`，不是独立 Agent；
2. 三层分离，`run_id` 不进长期记忆；
3. 记忆所有者仍是 `agent_id`，来源可用 `origin_branch_id` 标注；
4. 性格差异属于运行配置，不构成身份变化；
5. 只有显式分化事件产生新 `agent_id`；
6. 分化后共享可验证的共同起源与截面，未来记忆独立；
7. 物理副本、保留 memory ID、改写归属、记录来源；
8. Registry 派生，不建根级权威；
9. 三方确认、宿主执行；
10. 身份与权限分离，如实描述根级 policy 能力。

## 四、本轮仍未决定、请复审确认的实现细节

1. `workspace.json` 是否需要 `shared_origin` 别名（建议只保留 `fork_event_id`）。
2. 目标 `identity.md` 首版由宿主模板还是用户输入生成（本轮只要求不复制源文件）。
3. `current.md` 是否允许只读初始快照继承（建议 1a-7 不继承）。
4. 三方确认在 CLI 的交互形式与防伪记录方式。
5. fork 事件 ID 格式（建议 `fork-YYYYMMDD-<6位随机>`）。
6. Backup v2 是否保留 `agents[].legacy_count/v1_count`（建议保留）。

## 五、边界

- 273 项测试（268 通过 / 5 跳过）保持不变，仅作为 1a-6 基线，**不代表 1a-7 已通过行为测试**；
- 未修改 `src/`、`tests/`、Backup/Export v1 契约与 CLI；
- 1a-7 编码前置条件（workspace schema、Backup v2 契约、fork 事务）已写入设计文档，复审通过后再进入 1a-7.2。

---

## 六、v0.3：六项实现细节决议的落实

| 决议 | 落实 |
| --- | --- |
| D1 不加 `shared_origin`；目标侧 `created_by_fork_event_id` | ADR §5；设计 §3.1；源 Agent 不因分化改写 Workspace；Registry 通过扫描根级事件派生关系 |
| D2 `identity.md` 宿主生成中性骨架 | ADR §8；设计 §3.2；不预填人格/关系/目标/经历/承诺；Agent 后续自述；不复制源文件 |
| D3 `current.md` 不继承 | ADR §8；设计 §3.2；新 Agent 空白/中性；handoff 留待后续 |
| D4 三方确认 + 宿主执行，无宿主时只能提案 | ADR §3、§7；设计 §5；用户 TTY 确认、无 `--yes`；Agent/分支回执来自可信宿主；无 Adapter 时禁止正式提交 |
| D5 fork ID 128-bit | ADR §5.1；设计 §4.1；`fork-YYYYMMDD-<32 hex>`，`crypto.randomBytes(16)`，UTC，重试复用，碰撞拒绝 |
| D6 Backup v2 保留计数语义 | ADR §11；设计 §10.2；`legacy_count`/`v1_count` 只统计卡片 schema 分布；零记忆三项为 0 |

### 事务语义修订（决议 §2）

- 状态改为 `proposed → confirmed → prepared → committed / aborted`；
- 第 5 步只叫“目标目录发布”，第 6 步原子发布 committed 事件才是逻辑提交；
- `prepared` 目标不得被 Registry 呈现为可用 Agent；锁外读到不一致必须报告待恢复或拒绝；
- 崩溃恢复矩阵见设计 §6.2；Backup 遇非空 staging 或未解决 prepared 中止；
- 确认时序：先生成预览/摘要，再收集三方确认，正式持锁后重扫并核对摘要；等待确认期间不持锁；
- 明确不声称跨目录 rename 与事件发布构成文件系统原子操作。

### 其他

- Backup v2 的 `agents[].workspace` 字段使用 `created_by_fork_event_id`；
- `origin_branch_id` 只冻结语义，字段实现可后置到 Adapter/Branch Runtime；
- 文档明确：无 Adapter 时 CLI 只能 `--preview`，不得声称完成真实三方确认。

### 本轮边界

- 未修改 `src/`、`tests/`、CLI 或 Backup/Export v1 契约；
- 273 项测试（268 通过 / 5 跳过）仍是 1a-6 基线；
- 外部三模型盲审材料见 `review_outbox/external_20261109/`。