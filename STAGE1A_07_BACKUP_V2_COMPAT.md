# Stage 1a-7 Backup v2 兼容设计（Agent Persona Workspace）

- **版本**：v1.0（2026-11-09）
- **状态**：设计待复审；不实现代码
- **依据**：`ADR-AGENT-IDENTITY-002` v1.0、`STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md` v1.0
- **范围**：在 Backup v1 基础上增加 `workspace.json`（身份 + 人格注册表）；**不引入 fork/ 或 staging/**

## 一、目标与不变量

1. Backup v1 归档继续可验证、可读取；v1 字段语义不变；
2. v2 只增加一项 Agent 级权威文件：`agents/<agent_id>/workspace.json`；
3. 记忆卡字节不变（`personaId` 是卡片内可选字段，不改变 Backup 的卡片处理方式）；
4. 零记忆 Agent、空根、legacy Agent 仍然合法；
5. 不允许"忽略未知文件"伪兼容；未知条目 fail-closed；
6. Export 保持 v1 memory-only，不随 Backup 升级。

## 二、格式版本

| 版本 | 何时产生 | 内容 |
| --- | --- | --- |
| v1 | 1a-6 及更早 | 不含 `workspace.json`；现有 verifier 规则 |
| v2 | 1a-7.4 起新建备份 | 含 `workspace.json` 与 manifest 摘要 |

- Creator 在实现 v2 后，新建备份统一写 `format_version: 2`（即使根内全是 legacy Agent），保证行为确定；
- Verifier 按 `format_version` 分支：1 → 现有规则；2 → v2 规则；其他值 → invalid；
- 旧 v1 包不得被强制升级或重写。

## 三、Allowlist

### 3.1 根目录

保持不变：`agents`、`policy`、`backups`、`review_outbox`、`.lock`。

**不新增** `forks/`、`staging/`（身份分化已延期）。

### 3.2 Agent 目录

现有条目 + `workspace.json`：

```text
agents/<agent_id>/
  workspace.json          # 新增
  identity.md
  current.md
  memories/
  quarantine/
  deletion-journal.json
  index.json
```

- `workspace.json` 必须是普通文件、非符号链接、`nlink === 1`；
- 缺失 = legacy，合法；
- 出现其他未知条目 → 中止并指名。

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
  "attachments": "not_supported_in_1a"
}
```

### 4.2 `agents[]`

新增 `workspace` 对象：

```json
{
  "agent_id": "fenix",
  "memory_count": 3,
  "legacy_count": 1,
  "v1_count": 2,
  "status_counts": { "active": 2, "superseded": 1, "archived": 0 },
  "workspace": {
    "present": true,
    "format_version": 1,
    "template_version": 1,
    "main_persona_id": "main",
    "persona_count": 2
  }
}
```

- legacy Agent：`workspace: { "present": false, "format_version": null, "template_version": null, "main_persona_id": null, "persona_count": 0 }`；
- `persona_count = personas.length`，包含主人格；
- `memory_count = legacy_count + v1_count` 语义不变；
- `status_counts` 语义不变。

### 4.3 `files[]`

在现有条目基础上增加：

```json
{ "path": "snapshot/agents/fenix/workspace.json", "bytes": 321, "sha256": "…" }
```

- legacy Agent 不写该条目；
- files 的字节数与 SHA-256 必须与 ZIP 内实际内容一致（沿用 v1 校验）。

## 五、Verifier v2 规则

### 5.1 版本与结构

- `format_version === 2` 才进入本分支；`1` 走旧分支；其他值 invalid；
- 顶层字段沿用 v1 校验（重复 JSON key、未知 payload 路径、字节数与哈希、tombstone 0 字节、ledger 状态等）；
- 目录条目、路径穿越、大小写折叠等沿用 v1 规则。

### 5.2 workspace 与 manifest 联动

对每个有 `workspace.present: true` 的 Agent：

1. `files[]` 必须存在 `snapshot/agents/<id>/workspace.json`，且 bytes/sha256 一致；
2. 解析该文件，校验：
   - `format === "agentmemory-workspace"`；
   - `format_version === 1`（显式枚举，未知版本 invalid）；
   - `agent_id` 与目录名、manifest 条目一致；
   - `main_persona_id` 非空，且存在于 `personas[]`；
   - `personas[]` 非空，`persona_id` 唯一、格式合法、`status` ∈ `active|disabled`；
   - `persona_count` 与 `personas.length` 一致；
3. manifest 的 `workspace` 摘要字段必须与文件内容一致（`format_version`、`template_version`、`main_persona_id`、`persona_count`）。

对 `present: false`：

- `files[]` 不得出现该 Agent 的 `workspace.json`；
- 摘要字段必须为 null/0 的固定形态（见 4.2）。

### 5.3 未知字段

- v2 顶层 manifest、`agents[]`、`workspace` 摘要对象、`workspace.json` 均采用**显式允许键集合**；
- 未知键 → invalid（v2 分支）；
- v1 分支保持历史行为，不追溯收紧（旧包仍 valid）。

### 5.4 不做的事

- Verifier 不解析记忆卡内部的 `personaId`，不做内容级人格统计；
- 人格行为配置不在备份内，无法校验；
- 不做跨 Agent 引用或 fork 校验（已延期）。

## 六、Creator 行为

1. 根锁下扫描；
2. 对每个 Agent：
   - 严格枚举条目；`workspace.json` 存在则读取并校验；
   - 校验失败 → **中止整个备份**，不跳过、不降级为 legacy；
   - 复制原始字节到 `snapshot/agents/<id>/workspace.json`；
3. 生成 manifest v2；
4. 生成 ZIP 后调用 verifier 自检；失败不发布；
5. 发布前再次校验源文件 SHA-256 与锁。

## 七、legacy 与迁移

- 无 `workspace.json` 的 Agent：`present: false`，不推断主人格；
- 迁移创建 `workspace.json` 后，下一次备份自动成为 v2 且 `present: true`；
- 迁移不修改记忆卡，不补造 `personaId`；
- 迁移失败/中断不得留下半写 `workspace.json`（临时文件 + rename）。

## 八、Export 兼容

- Export 仍为 v1，payload 仅 `memories.jsonl` + 空 `tombstones.jsonl`；
- 卡片 `meta.personaId` 随行导出；
- workspace 与人格注册表不进入 Export；Import 阶段（1c）必须提示该缺失。

## 九、错误语义

| 情况 | 行为 |
| --- | --- |
| workspace.json 非法 JSON / schema 不符 | `IntegrityError`，备份中止，不发布 |
| agent_id 与目录不一致 | `IntegrityError` |
| main_persona_id 不存在 | `IntegrityError` |
| persona_id 重复/非法 | `IntegrityError` |
| 未知条目（Agent 目录/根） | `ValidationError`，中止并指名 |
| v2 归档缺 workspace 文件或摘要不符 | verifier invalid |
| legacy Agent 误带 workspace 文件 | verifier invalid |

## 十、测试清单（设计）

1. v1 旧包仍 valid；
2. v2 包（含 workspace）valid；
3. legacy Agent（present:false）valid，零记忆合法；
4. workspace 文件缺失/哈希不符 → invalid；
5. agent_id 与目录不一致 → invalid；
6. main_persona_id 缺失/不在 personas → invalid；
7. persona_id 重复/非法/status 越界 → invalid；
8. persona_count 与数组不符 → invalid；
9. 未知 workspace 键 → v2 invalid，v1 包仍 valid；
10. 非空未知 Agent 条目 → 备份中止；
11. 备份自检失败不发布；
12. 零记忆 + 空根 + 全 legacy 三种组合。

## 十一、待确认

1. 新建备份是否**一律** v2（建议是），还是根据是否存在 workspace 决定；
2. `template_version` 与 `workspace.format_version` 的双层版本是否保留；
3. 人格行为配置是否需要未来进入 Backup v3（本阶段明确不进入）。
