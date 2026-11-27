# Stage 1a-7 Backup / Export v2 兼容设计（复审修订版）

> 身份语义修订（2026-11-27）：本文档中与“不同 AI 个体可共用 `agent_id`”相关的旧表述，已被 `docs/adr/ADR-AGENT-IDENTITY-003.md` 与 v1.0 计划 §3.3 修订。实现约束仍有效，但不得推导出跨 AI 个体共享身份。

- **版本**：v1.3（2026-11-10，第三轮复审修订：Registry 完整性关系、Export v2 顺序、personaId 定稿）
- **状态**：已冻结（Accepted）；1a-7.1 实现依据
- **依据**：`ADR-AGENT-IDENTITY-002` v1.3、`STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md` v1.3
- **范围**：Backup v2（workspace + registry + v2 counts）与 Export v2（JSONL v2 + counts）；v1 永久可验证

## 一、不变量

1. Backup v1 / Export v1 归档永久可验证；v1 字段语义不变；
2. 新归档按版本分支，不重写旧包；
3. 不允许"忽略未知文件/字段"伪兼容；
4. 零记忆 Agent、空根、未初始化 Agent 仍合法；
5. 新格式必须**先部署 Creator/Verifier，再允许写入新数据**。

## 二、格式版本

| 格式 | v1 | v2 |
| --- | --- | --- |
| Backup | 无 workspace/registry；legacy+v1 计数 | 含 workspace/registry；legacy+v1+v2 计数 |
| Export | JSONL legacy/v1；两计数 | JSONL 增加 v2；三计数 |

- 升级后新建备份/导出统一写 v2；
- Verifier 按 `format_version` 分支：1 → 旧规则；2 → 新规则；其他 → invalid。

## 二点五、Registry 的保证范围

- Registry 能发现：workspace 单独缺失、workspace 哈希不符、workspace 未登记、registry 与 workspace 同时存在但不一致；
- 两类历史它无法证明：① registry 与所有 workspace 同时丢失；② **某个 Agent 的 workspace 与其 registry 条目被一起删除**（根级 registry 仍在也发现不了）；
- 本机制是本地一致性检测，不是不可篡改的身份历史证明；
- 不引入外部注册系统；Restore/Import 必须把 registry 缺失如实报告。

## 三、Allowlist

### 3.1 根目录 v2

`agents`、`policy`、`backups`、`review_outbox`、`.lock`、**`workspace-registry.json`**。

不新增 `forks/`、`staging/`（分化延期）。

### 3.2 Agent 目录 v2

现有条目 + **`workspace.json`**：

```text
agents/<agent_id>/
  workspace.json     # 新增
  identity.md
  current.md
  memories/
  quarantine/
  deletion-journal.json
  index.json
```

- `workspace.json` / `workspace-registry.json` 必须是普通文件、非链接、`nlink === 1`；
- 未知条目 → 中止并指名。

## 四、Manifest v2

### 4.1 顶层

```json
{
  "format": "agentmemory-backup",
  "format_version": 2,
  "created_at": "2026-11-09T00:00:00.000Z",
  "snapshot_mode": "exclusive_root_lock",
  "agents": [ ... ],
  "files": [ ... ],
  "indexes": "omitted_rebuild_on_restore",
  "runtime_lock": "omitted",
  "policy": { "included": true, "restore_requires_explicit_opt_in": true },
  "deletion_ledger": { "status": "unavailable_in_1a", "complete": false, "tombstone_count": 0 },
  "attachments": "not_supported_in_1a",
  "workspace_registry": "present | absent"
}
```

- `workspace_registry`：根级 registry 是否进入本次快照；
- 旧 v1 manifest 无该字段，不受影响。

### 4.2 `agents[]`

```json
{
  "agent_id": "fenix",
  "memory_count": 4,
  "legacy_count": 1,
  "v1_count": 2,
  "v2_count": 1,
  "status_counts": { "active": 3, "superseded": 1, "archived": 0 },
  "workspace": {
    "state": "initialized",
    "present": true,
    "format_version": 1,
    "template_version": 1,
    "main_persona_id": "main",
    "persona_count": 2
  }
}
```

`workspace.state` 取值：

| state | 条件 | 备份行为 |
| --- | --- | --- |
| `initialized` | registry 有条目 + workspace 存在且 hash 一致 | 正常打包 |
| `uninitialized` | registry 无条目 + workspace 缺失 | 正常打包，标记未初始化 |
| `pre_workspace_root` | registry 缺失 + 全根无 workspace | 正常打包，标记过渡态 |
| `unregistered_workspace` | registry 无条目 + workspace 存在 | **中止** |
| `missing_workspace` | registry 有条目 + workspace 缺失 | **中止** |
| `corrupt_workspace` | hash 不匹配 / 非法 workspace | **中止** |
| `registry_absent_with_workspace` | registry 缺失 + 任一 workspace 存在 | **中止** |

- `present:true` 时字段非空；`present:false` 时 `format_version/template_version/main_persona_id` 为 null，`persona_count` 为 0；
- `memory_count = legacy_count + v1_count + v2_count`。

### 4.3 `files[]`

增加：

```json
{ "path": "snapshot/workspace-registry.json", "bytes": 412, "sha256": "…" }
{ "path": "snapshot/agents/fenix/workspace.json", "bytes": 321, "sha256": "…" }
```

- legacy / uninitialized Agent 不写 workspace 文件；
- registry 缺失时不写 registry 条目，`workspace_registry: "absent"`。

## 五、Verifier v2

### 5.1 结构与版本

- `format_version === 2` 进入本分支；`1` 走旧分支；其他 invalid；
- 沿用 v1：重复 JSON key、payload 路径白名单、字节数/SHA-256、tombstone 0 字节、ledger 状态、目录条目拒绝等；
- v2 顶层/`agents[]`/`workspace`/registry 使用**显式允许键集合**；未知键 invalid。

### 5.2 registry 与 workspace 联动

1. `workspace_registry: "present"` 时：
   - `files[]` 必须有 `snapshot/workspace-registry.json`；
   - 解析：`format`、`format_version === 1`、`updated_at`、`agents`；
   - 每个 entry 的 `workspace_sha256` 必须是 64 hex；
2. 对每个 Agent：
   - `workspace.state === "initialized"` → registry 必须有该条目；workspace 文件必须存在且 SHA-256 等于 registry 记录；`workspace.json.agent_id` 与目录一致；
   - `state === "uninitialized"` → registry 无条目，files 无 workspace；
   - `state === "pre_workspace_root"` → registry absent，所有 Agent 均为该状态；
   - 其余状态出现在归档中 → invalid（Creator 本应中止）。
3. **Registry 与已初始化 workspace 的一一对应**（强制不变式）：
   - `registry.agents` 的每个条目，必须在归档中存在对应的、`workspace.state === "initialized"` 的 Agent；**出现多余条目 → invalid**；
   - 每个 `initialized` Agent 必须同时具备 workspace 文件与 registry 条目，缺任一项 → invalid；
   - `workspace.present === false` 的 Agent，其 `v2_count` 必须为 `0`（未初始化的 Agent 不可能携带 v2 卡）→ 否则 invalid。

### 5.3 workspace.json 校验

- `format === "agentmemory-workspace"`；
- `format_version === 1`；
- `agent_id` 与目录/manifest 一致；
- `main_persona_id` 必须为 `"main"` 且在 `personas[]`；
- 主人格条目 `status` 必须为 `active`，不得停用；
- `personas[]` 1–64、`persona_id` 唯一且合法、`status` 合法；
- `config_ref` 必须满足设计文档的正则与路径约束；
- `persona_count` 与数组长度一致；
- 摘要字段与文件内容一致；
- 重复 key、未知字段、非法时间/长度 → invalid。

### 5.4 计数

- 三计数非负整数，`memory_count = legacy + v1 + v2`；
- 零记忆 Agent 三项为 0；
- v2 verifier 不做卡片内容级 schema 计数（沿用 v1 边界：由 Creator 负责）；但 Creator 必须按 `schema_version` 显式分支，未知版本中止。

### 5.5 Creator 行为

1. 根锁下扫描；
2. 读取 registry（若有）并校验；
3. 对每个 Agent 判定 `workspace.state`；异常状态直接中止；
4. 严格枚举条目；复制原始字节；
5. 生成 manifest v2（含 state、三计数、registry 摘要）；
6. 自验证后发布；失败不发布。

## 六、Export v2

### 6.1 Manifest

```json
{
  "format": "agentmemory-export",
  "format_version": 2,
  "created_at": "…",
  "source_agent_id": "fenix",
  "snapshot_mode": "optimistic_double_scan",
  "memory_count": 4,
  "legacy_count": 1,
  "v1_count": 2,
  "v2_count": 1,
  "status_counts": { ... },
  "files": [ memories.jsonl, tombstones.jsonl ],
  "deletion_ledger": { ... },
  "attachments": "not_supported_in_1a",
  "relationships": "not_supported_in_1a",
  "policy": "not_exported"
}
```

### 6.2 JSONL

- v2 卡：`record_format: "v2"`，`meta` 含 `schemaVersion: 2` 与 `personaId`；
- **`personaId` 固定放在 `meta` 内，不设独立顶层字段**（已定，不再作为开放问题）；
- v1 卡：`record_format: "v1"`；
- legacy 卡：`record_format: "legacy"`；
- 每行仍含 `source_record_sha256`（源文件字节）。

### 6.3 Verifier

- Export v1 分支不变；
- Export v2：三计数求和一致；`record_format` 枚举扩展为 `legacy|v1|v2`；workspace/registry 不得出现在 payload；
- 行级语义仍不做完整校验（沿用 1a-6.3 边界），但计数与 JSONL 行数必须一致（Creator 保证，Verifier 校验 manifest 自洽）。

## 七、实施顺序与过渡窗口

| 步骤 | 内容 | 前置 |
| --- | --- | --- |
| 1a-7.1 | Backup v2 Creator/Verifier（workspace/registry 可读、v2 counts、v1 兼容） | 无 |
| 1a-7.2 | workspace 初始化/迁移 + registry 写入 | 1a-7.1 已交付 |
| 1a-7.3 | **Export v2 Creator/Verifier**（JSONL v2 记录与三计数） | 1a-7.1/7.2 已交付 |
| 1a-7.4 | 完整 schema v2 读写支持，**启用 v2 卡片写入** | 1a-7.1 与 1a-7.3 都已交付 |
| 1a-7.5 | CLI 只读 | — |
| 1a-7.6 | 回归与过渡测试 | 以上全部 |

约束：

- Workspace 写入不得早于 Backup v2 部署（旧 Creator 会 fail-closed）；
- **v2 卡片写入不得早于 Backup v2 与 Export v2 部署**；Export v2 不得与卡片 v2 合并成一步；
- v2 parser/serializer 可以提前实现，但在上述两个 Verifier 就绪前，生产环境禁止启用 v2 写入；
- 旧 v1 Creator 无法识别 v2 卡片，因此升级前的 `v2_count` 必须为 0；升级后 Creator 遇到未知 `schema_version` 中止。

## 八、错误语义

| 情况 | 行为 |
| --- | --- |
| workspace/registry 非法 JSON/schema | `IntegrityError`，备份中止 |
| agent_id 不一致 | `IntegrityError` |
| main_persona 缺失/重复/非法 | `IntegrityError` |
| registry 条目与 workspace hash 不符 | `IntegrityError` |
| registry 有多余条目（无对应 initialized Agent） | `IntegrityError` |
| `initialized` Agent 缺 workspace 文件或缺 registry 条目 | `IntegrityError` |
| `workspace.present:false` 但 `v2_count > 0` | `IntegrityError` |
| 未知条目 | `ValidationError`，中止并指名 |
| v2 归档缺文件/摘要不符 | verifier invalid |
| 未知 schema_version 卡片 | `IntegrityError`（Creator） |

## 九、测试清单

1. v1 Backup/Export 旧包仍 valid；
2. v2 Backup（initialized/uninitialized/pre_workspace_root）valid；
3. registry 缺失 + 无 workspace → valid；
4. registry 缺失 + 有 workspace → 中止；
5. registry 有条目 + workspace 缺失 → 中止；
6. hash 不符 → 中止；
7. workspace 字段缺失/重复/非法时间/超长 → invalid；
8. persona_id 重复/非法/status 越界 → invalid；
9. 三计数求和；零记忆；
10. 未知字段 → v2 invalid，v1 旧包仍 valid；
11. v2 卡片在 Backup/Export 中正确计数与 `record_format`；
12. 未知 schema_version 卡片 → Creator 中止；
13. 过渡窗口：先部署备份、后写 workspace 的顺序测试；
14. 迁移中断后的 registry/workspace 状态判定；
15. registry 多余条目（有 registry 无对应 initialized Agent）→ invalid；
16. `initialized` Agent 缺 workspace 文件或缺 registry 条目 → invalid；
17. `workspace.present:false` 且 `v2_count > 0` → invalid；
18. Export v2 先于 v2 卡片写入的顺序测试（v2 卡出现前 Export v2 已可用）。

## 十、待确认

1. `workspace_registry: "absent"` 的备份是否允许 Restore（1c 需显式提示）；
2. registry 是否包含 `display_name` 摘要（建议不，避免元数据漂移）。

已定：Export v2 的 `personaId` 放在 `meta`，不设独立字段（原第 3 项已关闭）。
