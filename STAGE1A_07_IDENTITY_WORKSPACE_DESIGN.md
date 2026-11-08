# Stage 1a-7 设计：Agent Identity & Workspace（分支、Workspace 与显式分化）

- **版本**：v0.3（2026-11-09，依据六项实现细节决议与事务语义修订）
- **状态**：设计待复审；**不修改业务代码**
- **配套**：`ADR-AGENT-IDENTITY-002`（v0.3）、`docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md`
- **一句话**：分支可以成长为姐妹，但不能因为复制了记忆就被系统误判为另一个人；也不能因为她们有共同过去，就永远被绑在同一份记忆里。

---

## 一、冻结的决策

| # | 决策 |
| --- | --- |
| 1 | 物理复制；只复制通过完整性检查的 active/superseded/archived；不复制 quarantine；有未解决事务或扫描问题禁止分化 |
| 2 | 保留 memory ID，主键 `(agent_id, memory_id)`；副本改写 `agentId`；来源由权威 fork 事件记录 |
| 3 | `workspace.json` 放在 `agents/<id>/`；Backup 升 v2；Export 保持 v1 memory-only |
| 4 | Registry 派生；不建根级权威 registry |
| 5 | 三方确认 + 可信宿主执行；无宿主能力时只能提案/预览，不能正式提交 |
| 6 | 阶段顺序 1a-7 → 1b → 1c（addendum 记录） |
| 7 | 不增加 `shared_origin`；目标侧字段为 `created_by_fork_event_id`，源 Agent 不因分化改写 Workspace |
| 8 | `identity.md` 由宿主生成中性骨架；`current.md` 不继承（含只读快照） |
| 9 | fork ID 为 `fork-YYYYMMDD-<32 位十六进制>`（128-bit，UTC 日期） |
| 10 | Backup v2 保留 `legacy_count` / `v1_count` 原语义 |

---

## 二、现有约束（源码证据）

| # | 约束 | 证据 | 设计含义 |
| --- | --- | --- | --- |
| C1 | `agents/` 下每个目录都被当作独立 Agent | `src/core/paths.ts:36-60`；`src/backup/create.ts:239` 起；`src/backup/verify.ts:53` | 分支不得写成 `agents/<branch_id>/` |
| C2 | Agent 目录严格 allowlist | `src/backup/create.ts:61-68` | `workspace.json` 必须走 Backup v2 |
| C3 | 根 allowlist 固定 | `src/backup/create.ts:60` | `forks/`、`staging/` 需在 v2 显式加入 |
| C4 | 读取校验卡片 `agentId` | `LocalMemoryStore` / scan | 副本必须改写归属，不能声明逐字节相同 |
| C5 | `origin` 是认识论来源 | `src/core/memory-types.ts:96` | 不得复用为归属字段 |
| C6 | 根级单份 policy | `src/core/paths.ts:57` | 无 per-Agent/per-Branch ACL |
| C7 | 根级单写者锁 | `src/core/lock.ts` | 写记忆串行；事务全程持锁 |
| C8 | v0.9 无 1a-7 | 主计划书 | 通过 addendum 变更顺序 |

---

## 三、Workspace 与字段

### 3.1 `workspace.json`（文件格式 v1）

```json
{
  "format": "agentmemory-workspace",
  "format_version": 1,
  "agent_id": "fenix",
  "display_name": "Fenix",
  "created_at": "2026-11-09T00:00:00.000Z",
  "template_version": 1,
  "created_by_fork_event_id": "fork-20261109-7c2d...（32 hex）"
}
```

- `created_by_fork_event_id` 可空：普通创建为 `null`；
- 它表示"创建本 Agent 的分化事件"，**不表示**"本 Agent 参与过的全部事件"；
- 源 Agent 的 Workspace 不因派出分支而改写；
- 无该文件 = legacy，不虚构历史；
- 由可信宿主管理；模型工具不得修改身份字段。

### 3.2 叙述文件

- `identity.md`：宿主生成中性骨架（用途、维护边界、"尚未形成自我描述"），不预填人格/关系/目标/经历/承诺；Agent 在首次可信运行时自述；不得复制源 Agent 的 identity；
- `current.md`：新 Agent 生成空白/中性状态；**不继承**源 `current.md`（包括只读快照）；
- 未来的上下文交接另立 handoff 对象，不在 1a-7。

### 3.3 分支与运行

- `origin_branch_id`（可选）：只表示来源，不改变所有权；1a-7 冻结语义，是否落字段可后置到 Adapter/Branch Runtime；
- `persona_ref`：宿主运行配置，不进身份字段；
- `run_id`：只进日志，**不写卡片**。

---

## 四、权威 fork 事件

### 4.1 位置与内容

`<root>/forks/<fork_event_id>.json`，committed 后不可原地修改。

```json
{
  "format": "agentmemory-fork",
  "format_version": 1,
  "fork_event_id": "fork-20261109-<32hex>",
  "source_agent_id": "fenix",
  "target_agent_id": "fenix-2",
  "created_at": "2026-11-09T00:00:00.000Z",
  "status": "committed",
  "confirmed_by": [
    { "role": "user", "confirmed_at": "...", "method": "tty-phrase" },
    { "role": "source_agent", "confirmed_at": "...", "method": "host-receipt", "receipt_id": "..." },
    { "role": "branch", "confirmed_at": "...", "method": "host-receipt", "receipt_id": "..." }
  ],
  "common_memory_cutoff": "2026-11-09T00:00:00.000Z",
  "common_memory_count": 42,
  "common_memory_digest": "<sha256 of canonical manifest>",
  "memories": [
    {
      "memory_id": "mem-20260101-000001-aaaaaa",
      "source_sha256": "...",
      "bytes": 1234,
      "status": "active",
      "target_path": "agents/fenix-2/memories/mem-20260101-000001-aaaaaa.md",
      "target_sha256": "..."
    }
  ],
  "target_workspace_sha256": "..."
}
```

- `common_memory_digest` 对规范化清单（按 memory_id 排序、逐行序列化）计算；
- 时间戳只描述时刻，截面证明靠清单与摘要；
- 事件 ID：`fork-YYYYMMDD-` + `crypto.randomBytes(16).toString('hex')`，UTC 日期；重试复用同一 ID，碰撞拒绝并重新提案。

### 4.2 状态

`proposed` → `confirmed` → `prepared` → `committed` / `aborted`

- `proposed`：仅预览与摘要，无目标目录；
- `confirmed`：三方回执齐全；
- `prepared`：目标目录已写入 staging 或已发布，但未逻辑提交；
- `committed`：唯一提交完成状态；Registry 才把目标视为可用；
- `aborted`：显式终止，保留证据，不覆盖。

---

## 五、确认协议

### 5.1 用户确认

- 真实交互式 TTY 展示：源/目标身份、共同记忆数量与摘要、复制范围、权限限制、后果；
- 要求输入明确短语或完整事件 ID；
- **不提供 `--yes`**，非 TTY 环境只能 `--preview`（生成提案，不提交）。

### 5.2 源 Agent / 分支确认

- 必须来自可信宿主管理的、分别认证的运行上下文；
- 宿主签发一次性、短时效回执，绑定：`fork_event_id`、双方 `agent_id`、分支标识、`common_memory_digest`；
- CLI 只验证/消费宿主回执；不接受 `--confirmed-by`、任意 JSON 字段、普通文件或同一用户代输入；
- 无宿主能力时：只能创建待确认提案，**不得声称完成真实三方确认**，不得启用正式提交。

### 5.3 时序

1. 生成事件 ID → 扫描源 → 生成清单/摘要/预览；
2. 收集三方确认，**不长期持有全局写锁**；
3. 正式持锁后重新扫描并核对摘要；源状态变化 → 旧确认失效，重新预览与确认；
4. 任一方拒绝/缺席/过期/摘要变化/目标冲突 → 不提交。

---

## 六、分化事务与崩溃恢复

### 6.1 提交序列

```text
1. staging/fork-<event>/ 写目标骨架
2. 逐卡复制（改写 agentId），记录源/目标 SHA-256
3. 生成规范化清单与 common_memory_digest
4. 写 forks/<event>.json（status=prepared），含清单与目标摘要
5. 目标目录发布：rename staging/fork-<event>/ → agents/<target>/
6. 原子发布 committed 事件（同目录临时文件 + rename）
7. 清理 staging 残留
```

- 第 5 步只是"目标目录发布"，**第 6 步才是逻辑提交**；
- 不声称跨目录操作是文件系统原子事务；这是持锁、可恢复的多步骤事务；
- 锁覆盖整个写事务；等待确认期间不持锁。

### 6.2 崩溃状态矩阵（fail-closed）

| 磁盘状态 | Registry / Backup 行为 | 恢复动作 |
| --- | --- | --- |
| staging 残留，无事件 | 不列为 Agent；Backup 中止 | 清理 staging（需确认无事件引用） |
| staging + prepared，无 target | 不列为 Agent | 校验 staged 摘要；匹配则继续 5/6，不匹配则标记 aborted |
| target 存在 + prepared | **不列为可用 Agent**；Backup 中止 | 校验 target 摘要与事件；匹配则发布 committed，不匹配则隔离并报告 |
| target + committed | 正常列出 | 无 |
| committed，无 target | 报告损坏，不自动重建 | 人工介入；不得静默重建 |
| prepared 事件 + 源已变化 | 不提交 | 摘要不匹配 → aborted 或重新提案 |
| 重复事件 ID，目标不同 | 拒绝 | 不覆盖既有事件 |
| staging 非空 | Backup 中止 | 恢复或人工清理 |

### 6.3 幂等

同一事件重试：committed 且目标摘要匹配 → 幂等成功；目标不匹配或事件冲突 → 拒绝。不得生成新事件 ID 规避幂等。

---

## 七、复制细节

- 复制 active / superseded / archived；
- 不复制：quarantine、index、journal、policy、identity.md、current.md；
- 每卡保留：memory ID、正文、经历时间、状态、tags、sourceRefs；仅改写 `agentId`；
- 可选标签 `fork:<event_id>` 供人读，不作为权威来源；
- 源 Agent 只读；不修改其 Workspace 的 `created_by_fork_event_id`；
- 所有引用解析限定在当前 Agent 命名空间。

---

## 八、Workspace 初始化与 legacy

- 新 Agent：宿主创建 `workspace.json`、中性 `identity.md`、空白 `current.md`、`memories/`；
- 既有 Agent 无 workspace.json → legacy；不自动生成身份历史；
- 迁移显式执行：写 `workspace.json`（`created_by_fork_event_id: null`），不覆盖已有 identity/current/记忆；
- 迁移幂等：已存在且 agent_id 一致 → no-op；不一致 → 报错；
- 模型工具不得写身份字段。

---

## 九、派生 Registry

1. 目录名通过 `agent_id` 校验；
2. `workspace.json.agent_id` 必须匹配目录；
3. 无 workspace = legacy；
4. `prepared` 目标不列为可用 Agent；状态不一致报告"待恢复"；
5. 格式错误、链接目录、身份不匹配 → 报告异常，不静默跳过；
6. 姐妹关系扫描根级 fork 事件派生；
7. 允许可重建缓存，不建根级权威 registry。

---

## 十、Backup v2 契约

### 10.1 allowlist

- 根：`agents`、`policy`、`backups`、`review_outbox`、`.lock`、`forks`、`staging`；
- Agent：现有条目 + `workspace.json`；
- `staging/` 必须为空；存在未解决 `prepared` 事件时中止或先恢复。

### 10.2 manifest

- `format_version: 2`；
- `agents[]` 增加：
  ```json
  "workspace": { "present": true, "format_version": 1, "template_version": 1, "created_by_fork_event_id": null }
  ```
- `files[]` 增加 `snapshot/agents/<id>/workspace.json`、`snapshot/forks/<event>.json`（仅 committed）；
- **`legacy_count` / `v1_count` 保留原语义**：只统计记忆卡 schema 分布，`memory_count = legacy_count + v1_count`；零记忆 Agent 三项为 0；workspace/fork 不混入计数。

### 10.3 verifier

- 按 `format_version` 分支：1 → 现有规则；2 → 新规则 + 引用完整性（workspace 的 `created_by_fork_event_id` 必须存在且 committed；源/目标与事件一致）；
- v1 归档继续可验证；
- v2 未知条目 fail-closed；workspace 与目录不一致、非空 staging、prepared 事件、缺失 fork 事件 → invalid；
- 计数校验：类型、非负、总数关系。

### 10.4 Export

- 保持 v1：单 Agent memory-only；
- 不含 workspace/fork/policy/attachments；
- 未来需要身份元数据时另立 Export v2。

---

## 十一、权限与并发

- policy 为根级全局，无 per-Agent/per-Branch ACL；
- 只能承诺不扩大授权；不得声称新 Agent 自动拥有独立默认拒绝策略；
- 根级单写者锁：分支可并发计算，写记忆必须串行；不做多写者协调。

---

## 十二、最小实现路径

| 步骤 | 内容 | 测试要点 |
| --- | --- | --- |
| 1a-7.1 | 冻结设计/ADR/计划 addendum（本轮） | 文档一致性 |
| 1a-7.2 | workspace.json 读写、legacy 识别、显式迁移、派生 registry | legacy=无文件；不覆盖 identity/current；迁移幂等；不一致报错 |
| 1a-7.3 | Backup v2：allowlist、manifest、creator、verifier 双版本 | v1 旧包仍 valid；v2 valid；缺 fork/非空 staging/prepared → invalid；计数不变 |
| 1a-7.4 | CLI `agent list/status`（只读） | legacy 显示、异常报告、不写文件 |
| 1a-7.5 | 分化提案/预览 + 事务状态机 + 宿主回执验证接口；正式提交需宿主能力 | 三方缺一拒绝；agentId 改写；ID 保留；摘要匹配；prepared 不可用；崩溃矩阵；幂等；源只读 |
| 1a-7.6 | 分支字段语义冻结（可后置实现） | 不产生空元数据 |

1a-7.5 测试使用 **fake host** 提供回执；没有真实 Adapter 时，CLI 只能 `--preview`，不得正式提交。

不进入 1a-7：分支运行时、调度器、并发协调、per-branch ACL、跨设备同步、自动分化、Restore/Import、tombstone。

---

## 十三、待复审确认

1. 宿主回执的具体格式与签名/attestation 机制（1a-7.5 前需冻结接口）。
2. TTY 确认短语的形式（输入完整事件 ID vs 固定短语）。
3. 崩溃恢复中"隔离"目标的存放位置（建议 `staging/quarantine-<event>/`）。
4. v2 备份是否包含 `aborted` 事件（建议包含 committed + aborted，便于审计；prepared 则中止）。
5. `origin_branch_id` 是否 1a-7 落字段（建议只冻结语义，字段后置）。
