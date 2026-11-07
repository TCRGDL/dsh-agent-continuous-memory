# Stage 1a-7 设计：Agent Identity & Workspace（分支、Workspace 与显式分化）

- **版本**：v0.2（2026-11-07，依据复审决议 v0.1 修订）
- **状态**：设计待复审；**不修改业务代码**
- **配套**：`ADR-AGENT-IDENTITY-002`（v0.2）、`docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md`
- **一句话**：分支可以成长为姐妹，但不能因为复制了记忆就被系统误判为另一个人；也不能因为她们有共同过去，就永远被绑在同一份记忆里。

---

## 一、冻结的决策

| # | 决策 |
| --- | --- |
| 1 | 分化采用**物理复制**；复制范围是分化时刻通过完整性检查的 active/superseded/archived 卡片；不复制 quarantine；有未解决删除事务或扫描问题时禁止分化 |
| 2 | 复制**保留 memory ID**，逻辑主键为 `(agent_id, memory_id)`；`agentId` 必须改写为目标 Agent；来源由权威 fork 事件记录 |
| 3 | `workspace.json` 放在 `agents/<agent_id>/`；**Backup 升级 v2**；**Export 保持 v1**（memory-only） |
| 4 | Registry **由扫描派生**，不建根级权威 registry |
| 5 | 分化采用**三方确认 + 宿主执行**；确认绑定同一 `fork_event_id`、双方 `agent_id`、共同记忆清单摘要 |
| 6 | 阶段顺序正式采用 **1a-7 → 1b → 1c**；v0.9 保留为历史基线，通过 addendum 记录 |

---

## 二、现有代码与格式的约束（源码证据）

| # | 约束 | 证据 | 设计含义 |
| --- | --- | --- | --- |
| C1 | `agents/` 下每个目录都被当作独立 Agent | `src/core/paths.ts:36-60`；`src/backup/create.ts:239` 起；Export `source_agent_id`（`src/backup/verify.ts:53`） | 分支不得写成 `agents/<branch_id>/` |
| C2 | Agent 目录严格 allowlist，未知文件 fail-closed | `src/backup/create.ts:61-68` | `workspace.json` 必须走 Backup v2 |
| C3 | 根 allowlist 固定 | `src/backup/create.ts:60` | `forks/`、`staging/` 需在 v2 显式加入 |
| C4 | 读取时校验卡片 `agentId` 与 Store 一致 | `LocalMemoryStore` / scan | 副本必须重写 `agentId`，不能声明逐字节相同 |
| C5 | `origin` 是 `experienced/learned/inferred` | `src/core/memory-types.ts:96` | 不得复用为归属字段 |
| C6 | 根级单份 policy | `src/core/paths.ts:57` | 无 per-Agent/per-Branch ACL，只能承诺"不扩大授权" |
| C7 | 根级单写者锁 | `src/core/lock.ts` | 分支可并发计算，写记忆必须串行 |
| C8 | v0.9 无 1a-7 | 主计划书 | 通过版本化 addendum 变更顺序 |

---

## 三、概念与字段（最终）

### 3.1 身份层

| 字段 | 位置 | 规则 |
| --- | --- | --- |
| `agent_id` | 目录名 + 卡片 `agentId` | 沿用 `/^[a-z0-9][a-z0-9_-]{1,31}$/` |
| `workspace.json` | `agents/<id>/workspace.json` | 机器可验证元数据；可信宿主管理 |
| `identity.md` | `agents/<id>/identity.md` | 叙述性自我描述；与 workspace 分离 |
| `current.md` | `agents/<id>/current.md` | 当前状态；不参与身份判定 |

`workspace.json`（文件格式 v1，**不是** Backup 格式版本）：

```json
{
  "format": "agentmemory-workspace",
  "format_version": 1,
  "agent_id": "fenix",
  "display_name": "Fenix",
  "created_at": "2026-11-07T00:00:00.000Z",
  "template_version": 1,
  "fork_event_id": "fork-20261107-aaaaaa"
}
```

- 非分化 Agent：`fork_event_id: null`；
- 无该文件 = legacy，不虚构历史；
- 模板版本只描述 Workspace 结构，不覆盖已有身份/记忆。

### 3.2 分支与运行

| 字段 | 位置 | 规则 |
| --- | --- | --- |
| `origin_branch_id` | 卡片 meta（可选） | 来源标签；不改变所有者；阶段内也可用 `branch:<id>` 标签 |
| `persona_ref` | 宿主运行配置 | 性格/风格；不进入 `workspace.json` |
| `run_id` | 日志/诊断 | **不写卡片** |

### 3.3 分化

| 字段 | 位置 | 规则 |
| --- | --- | --- |
| `fork_event_id` | `forks/<id>.json` + 双方 workspace 引用 | 唯一权威事件；workspace 中只是引用/缓存 |
| `source_agent_id` / `target_agent_id` | fork 事件 | 分化双方 |
| `confirmed_by` | fork 事件 | user / source_agent / branch 三条确认记录（时间、方式、主体） |
| `common_memory_*` | fork 事件 | 规范化清单 + 摘要 + 数量 + 截断时间 |
| `status` | fork 事件 | `committed` / `aborted`（发布后不可原地改写） |

**不使用 `parent_agent_id`**；姐妹关系由共同 `fork_event_id` 推导。

---

## 四、分化协议

### 4.1 三方确认（宿主执行）

1. **原 Agent** 确认该分支不再只是任务延展，并认可分化后双方独立；
2. **拟分化分支**确认愿意以独立身份继续；
3. **用户**作最终授权；
4. **可信宿主**验证身份绑定、确认记录、权限、源状态，并实际执行创建。

- 三方确认绑定：`fork_event_id`、`source_agent_id`、`target_agent_id`、共同记忆清单摘要、操作预览；
- 任一方未确认、授权过期、目标冲突、源状态变化 → 取消或重新确认；
- 模型只能提议，不能执行或伪造确认；
- 确认记录是审计性交互声明，不宣称能证明模型的主观意愿。

### 4.2 前置检查

- 持根级 `AgentLock`；
- 源 Agent 无 `deletion-journal.json` 未解决记录、`quarantine/` 为空、扫描无 issue；
- 目标 `agent_id` 合法且不存在；
- `fork_event_id` 不存在（幂等重试除外）；
- 磁盘空间检查（至少源记忆总字节 × 2）。

### 4.3 提交序列（单一权威事件 + 可恢复）

```text
1. 写 staging/fork-<event>/（目标骨架：memories/ + workspace.json）
2. 逐卡复制：读取源字节 → 解析 → 改写 agentId → 写目标卡 → 记录源/目标摘要
3. 生成规范化共同记忆清单与 common_memory_digest
4. 写 forks/<event>.json（status=prepared，含清单、三方确认、目标摘要）
5. 原子 rename staging/fork-<event>/ → agents/<target>/
6. 更新 forks/<event>.json 为 committed（rename 替换，保持唯一权威）
7. 清理 staging 残留
```

- **单一提交点**是第 5 步 rename；第 4 步的 prepared 事件可恢复；
- 崩溃恢复：
  - 有 prepared 事件、无目标目录 → 重新执行复制（校验摘要）或标记 aborted；
  - 有目标目录、事件 prepared → 校验目标摘要，匹配则提交 committed，不匹配则隔离并报告；
  - 有 committed 事件、无目标目录 → 报告损坏，不静默重建；
- 重复请求同一 `fork_event_id`：committed 且目标匹配 → 幂等成功；目标不匹配或事件冲突 → 拒绝，绝不覆盖；
- 源 Agent 只读：不修改记忆、不修改 `identity.md` / `current.md`；源 workspace 只写 `fork_event_id` 引用（或事件列表缓存），不构成第二份权威。

### 4.4 复制细节

- 复制 active / superseded / archived；
- 不复制：`quarantine/`、`index.json`、`deletion-journal.json`、`policy`；
- **不盲目复制 `identity.md`**：目标生成自己的身份元数据与 `identity.md`；源 `identity.md` 不进入目标；
- `current.md`：不复制为持续状态；如需继承，只能作为一次性只读快照并在 fork 事件中注明来源，不得与源同步；
- 每张副本：保留 memory ID、正文、经历时间、状态、tags、sourceRefs；仅改写 `agentId`；可选加 `fork:<event_id>` 标签；
- 复制清单每条记录：`memory_id`、`source_sha256`、`bytes`、`status`、`target_path`、`target_sha256`；
- `common_memory_digest` = 对规范化清单（按 memory_id 排序后逐行）计算 SHA-256；
- 时间戳只描述分化时刻，不作为截面证明。

### 4.5 memory ID 与引用

- `(agent_id, memory_id)` 是逻辑主键；跨 Agent 重复合法；
- 所有 `sourceRefs` / `supersedes` 解析限定在当前 Agent 命名空间；
- 未来 Import 遇到同 Agent 同 ID 必须显式冲突处理，不得静默覆盖。

---

## 五、Workspace 初始化与 legacy 迁移

- 新 Agent：宿主创建 `agents/<id>/{workspace.json, identity.md, current.md, memories/}`；
- 既有 Agent（无 workspace.json）：识别为 legacy；**不自动生成**身份历史；
- 迁移命令（1a-7.2，显式执行）：创建 workspace.json，`template_version` 记录当前；不覆盖 `identity.md` / `current.md` / 记忆；
- 迁移可重复执行：已存在且 `agent_id` 一致 → no-op；不一致 → 报错；
- `workspace.json` 只由宿主/管理命令写入；模型工具不得修改 `agent_id`、`fork_event_id`、模板版本。

---

## 六、派生 Registry

扫描 `agents/`：

1. 目录名必须通过 `agent_id` 校验；
2. 有 `workspace.json` → 解析并校验 `agent_id` 与目录一致；
3. 无 → legacy；
4. 链接目录、格式错误、身份不匹配 → **报告异常**，不静默跳过；
5. 姐妹关系由 `fork_event_id` 分组；
6. 允许可重建缓存（memory/磁盘），不建立根级权威 registry。

---

## 七、Backup v2 契约（设计）

### 7.1 allowlist 变化

- 根：`agents`、`policy`、`backups`、`review_outbox`、`.lock`、**`forks`**、**`staging`**；
- Agent：现有条目 + **`workspace.json`**；
- `staging/` 在备份前必须为空；非空视为未完成分化，中止并提示恢复。

### 7.2 manifest

- `format_version: 2`；`format: agentmemory-backup` 不变；
- `agents[]` 每项增加：
  ```json
  "workspace": { "present": true, "format_version": 1, "template_version": 1, "fork_event_id": "..." }
  ```
- `files[]` 增加 `snapshot/agents/<id>/workspace.json` 与 `snapshot/forks/<event>.json`；
- `snapshot_mode` / `created_at` / `deletion_ledger` 语义不变。

### 7.3 verifier

- `verifyArchive` 按 `format_version` 分支：1 → 现有严格规则；2 → 新规则 + 引用完整性（workspace 引用的 fork 事件必须存在）；
- v1 归档继续可验证，不得因为升级而拒绝旧包；
- v2 对未知 Agent 条目/根条目仍 fail-closed；
- 非空 `staging/`、workspace 与目录名不一致、fork 引用缺失 → invalid。

### 7.4 Export

- **保持 v1**：单 Agent memory-only；不含 workspace/fork 元数据、policy、attachments；
- 分化副本的 `agentId` 已改写，因此导出的是目标 Agent 自己的卡片；
- 未来需要携带身份元数据时，另立 Export v2，不捆绑升级。

---

## 八、权限与并发（如实描述）

- 当前 policy 为根级全局，无 per-Agent/per-Branch ACL；
- 只能保证：分化与分支**不扩大**授权；分支不得超过 Agent 权限；宿主可按任务进一步收窄；
- 新 Agent 不会自动获得"独立默认拒绝策略"——该能力尚不存在；
- 根级单写者锁：分支可并发计算，写记忆必须串行；不做多写者协调。

---

## 九、最小实现路径

| 步骤 | 内容 | 测试要点 |
| --- | --- | --- |
| 1a-7.1 | 冻结本设计 + ADR-002 + 计划 addendum（本轮，无代码） | 文档一致性 |
| 1a-7.2 | `workspace.json` 读写、legacy 识别、显式迁移、派生 registry | 无文件=legacy；不覆盖 identity/current；重复迁移幂等；链接/不一致报错 |
| 1a-7.3 | Backup **v2**：allowlist、manifest、creator、verifier 分支；v1 兼容 | v1 旧包仍 valid；v2 新包 valid；缺 fork 事件 invalid；staging 非空中止 |
| 1a-7.4 | CLI `agent list/status`（只读） | legacy 显示、异常报告、不创建文件 |
| 1a-7.5 | 分化事务：确认记录、staging、复制改写、权威事件、恢复 | 三方缺一拒绝；agentId 改写；ID 保留；摘要匹配；重试幂等；崩溃点恢复；源只读 |
| 1a-7.6 | 分支来源标签 `origin_branch_id`（可选字段） | 旧卡默认 null；导出保留；不改变所有者 |

不进入 1a-7：分支运行时、调度器、并发协调、per-branch ACL、跨设备同步、自动分化、Restore/Import、tombstone。

---

## 十、待复审确认的实现细节

1. `workspace.json` 中 `fork_event_id` 之外是否还需要 `shared_origin` 别名（建议不要，单一字段）。
2. 目标 `identity.md` 的首版内容由谁生成（宿主模板 vs 用户输入）；本轮只要求不复制源文件。
3. `current.md` 是否允许"只读初始快照"继承；建议 1a-7 不继承，保持简单。
4. 三方确认在 CLI 的交互形式（交互式确认/TTY vs 宿主 API）；确认记录如何防伪。
5. fork 事件文件命名与 ID 格式：建议 `fork-YYYYMMDD-<6位随机>`，与 memory ID 风格一致。
6. Backup v2 是否保留 `agents[].legacy_count/v1_count` 字段（建议保留，统计含义不变）。

---

## 十一、明确不做

- 不修改 1a-6 的 Backup/Export **v1** 行为；
- 不实现分支运行时、调度器、消息总线；
- 不实现 per-branch / per-Agent ACL；
- 不实现自动分化、Restore/Import、tombstone、防复活；
- 本轮不写任何业务代码。
