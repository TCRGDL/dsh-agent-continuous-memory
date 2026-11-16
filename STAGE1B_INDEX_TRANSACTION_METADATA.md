# Stage 1b 索引事务元数据与活跃事务标记

**状态**：1b-0 冻结候选  
**目标**：让索引能证明“某个删除事务已提交”，同时不让 marker 成为第二套真相。

## 一、索引格式 v2

当前 `MemoryIndex` 为 `version: 1`，字段：

```ts
{ version: 1, agentId, generatedAt, entries }
```

1b-3 升级为：

```ts
interface MemoryIndexV2 {
  version: 2;
  agentId: string;
  generatedAt: string;                  // canonical UTC
  last_committed_transaction_id: string | null;
  deletion_commit_seq: number;          // 0..Number.MAX_SAFE_INTEGER
  entries: IndexEntry[];
}
```

### 1.1 精确语义

- `last_committed_transaction_id`：**最后一个被这个索引文件实际应用的删除事务 txid**；`null` 表示该索引从未提交过删除事务。
  - 它不是“最近一次索引写入”的通用 revision，也不是“最近一次 create/archive”的 ID。
  - 删除提交时，必须在同一次 `writeFileAtomic(index.json)` 中写入该 txid；不能在索引写入后再补写。
- `deletion_commit_seq`：该 Agent 已提交删除事务的单调计数，只增不减；用于识别“index 被旧副本替换”与“空 index 重建丢失提交证据”。
  - 初始 0；每次成功提交删除 +1。
  - 索引重建（scan 重建）必须保留磁盘上旧 index 的 seq/txid；若旧 index 不存在或损坏，seq=0、txid=null，并且**不能**用新 index 证明任何 journal 的 `index_committed`。
- `agentId` 必须等于 store 的 agent；旧 index v1 或 agent 不符 → `loadIndex` 返回 null（现有行为），由 `ensureIndex` 重建。
- `entries` 仍为派生数据；不增加删除记录到 entries 中。

### 1.2 索引 v2 的写入时序

删除事务的 index 提交：

1. 扫描 memories（不含 quarantine）；
2. 构造 entries；
3. 读取旧 index（若存在）取得 `deletion_commit_seq`；
4. 写入新 index：`version:2`、`last_committed_transaction_id=txid`、`deletion_commit_seq=old+1`；
5. `writeFileAtomic` 完成（temp fsync + rename）；
6. 读回 index，验证 txid/seq/agent；
7. 只有验证通过后，才允许推进 journal 到 `index_committed`。

失败处理：index 写入失败或读回不一致 → 不推进 journal；若卡片已 quarantine，按 `quarantined` 恢复路径处理（不得写 tombstone）。

### 1.3 索引重建与提交证据丢失

- `reindex()` 正常重建：保留旧 index 的 `last_committed_transaction_id` 与 `deletion_commit_seq`，不重置。
- index.json 被删除 / 损坏 / 版本不支持：重建为 seq=0、txid=null。此时若 journal 中有 `index_committed`：
  - 不能证明该事务已提交；
  - 恢复必须 **fail-closed**，报告 `index_commit_evidence_lost`；
  - 不得根据“卡片不在 memories”推断已提交，也不得恢复原卡。
- 新 index 的 `generatedAt` 变化不构成提交证据。

## 二、Active marker

### 2.1 文件

```text
agents/<agent_id>/deletion-active.json
```

内容：

```json
{
  "format": "agentmemory-deletion-active",
  "format_version": 1,
  "agent_id": "agent_a",
  "txid": "del-...",
  "phase": "prepared | quarantined | index_committed | cleanup_pending",
  "nonce": "16 lowercase hex",
  "updated_at": "canonical UTC"
}
```

- 只允许一个 marker；多 marker/多 txid → fail-closed。
- marker 是**意图/活跃性提示**，不是删除是否提交的权威证据；权威证据是 journal + index txid + tombstone。
- marker 缺失但 journal 存在：恢复可继续，但报告 `active_marker_missing`；不得把缺失当作无事务。
- marker 存在但 journal 无对应 txid：fail-closed，报告 `orphan_active_marker`；不得自动删除 marker。
- marker 的 `agent_id` 必须等于目录 Agent；`nonce` 每次事务新生成，用于识别过期 marker；`txid`/`phase` 必须与 journal 完全一致。

### 2.2 创建/推进/清理顺序

1. `prepared`：先原子写 journal，再写 marker（marker 失败 → 事务保持 prepared，可重试/回滚，不 rename）。
2. `quarantined`：rename + 身份复核后，先推进 journal，再更新 marker。
3. `index_committed`：index durable 且读回验证后，先推进 journal，再更新 marker。
4. `cleanup_pending`：tombstone durable 后，先推进 journal（写 tombstone hash），再更新 marker。
5. `complete`：purge Q 后删除 journal 记录；最后删除 marker。marker 删除失败 → 保留 marker 并报告，不得让下一次事务误用。

## 三、四类证据的权威关系

| 证据 | 证明什么 | 不能证明什么 |
|---|---|---|
| journal record | 事务存在、阶段、文件身份、source hash、tombstone hash | 索引是否已提交（除非 phase=index_committed 且 index 对上） |
| index v2 txid/seq | 某个删除已实际应用到索引 | journal/tombstone 是否已推进 |
| active marker | 当前有一个活跃事务，及其声明阶段 | 删除是否已提交（不能单独作为 commit 证据） |
| tombstone line | 删除历史 durable、可防复活 | 当前磁盘清理是否完成 |

**权威优先级**：index txid 对“已提交”最有力；journal 对“事务身份/阶段”最有力；tombstone 对“历史删除”最有力；marker 仅辅助。任何两者矛盾 → fail-closed，不选一个“看起来更可靠”的。

### 3.1 交叉验证规则

- J.phase=`index_committed` ⇒ I.txid 必须是同一 txid；否则 `journal_index_mismatch`。
- J.phase=`cleanup_pending` ⇒ T 必须存在且 hash 匹配；否则 `tombstone_missing_or_mismatch`。
- I.txid 存在但 J 不存在 ⇒ 可能已完成（T 存在则正常）或 journal 丢失；若 T 不存在 → `orphan_index_commit`，fail-closed。
- M.txid 存在但 J 不存在 ⇒ `orphan_active_marker`，fail-closed。
- T 存在但 I.txid 不通向该 txid ⇒ `tombstone_without_index_commit`，fail-closed（除非这是历史已完成事务且 I 的 seq 已推进过；此时必须由 1b-3 的 ledger 历史核对规则证明，不在 v1 自动猜测）。
- 多个 J 非终态 ⇒ fail-closed（1b 约束单活跃事务）。

## 四、marker 的过期/替换

- marker 不设自动过期；只有完成/显式 abort 才删除。
- marker 中 `nonce` 与 journal 的 `txid` 不匹配 → 视为不同事务残留，fail-closed。
- 进程重启后不删除 marker；由恢复按 journal 决策。
- marker 文件必须经安全读取：拒绝链接/硬链接、BOM、重复 JSON key、未知字段、非 canonical UTC。

## 五、索引与 marker 的写入 durability

- `index.json`：`writeFileAtomic` + file fsync；目录同步按 `FsOps.durability()` 声明。
- marker：同样原子写 + file fsync；目录同步按能力声明。
- 如果平台 `dir_sync=unsupported`：
  - 记录 `durability: "file_fsync_only"`；
  - 不得声称目录项已 durable；
  - `memory doctor`/manifest 必须显式报告该限制；
  - 不允许把 unsupported 静默写成 supported。

## 六、旧 index 迁移

- `loadIndex` 见 `version:1`：返回 null（当前行为），由重建生成 v2。
- 重建时不得把“旧 index 没有 txid”当作“无删除历史”；journal 中若有 `index_committed`，必须走 `index_commit_evidence_lost` fail-closed。
- 不提供“把 v1 索引原地升级并保留不存在的事务证据”的假证明。

## 七、公共 API 边界

- `rebuildIndex` / `ensureIndex` 保持内部模块函数；`src/index.ts` 不导出。
- 受支持的持久化入口只有 `MemoryService.reindex()`（要求根锁）。
- `MemoryService.search()` 无锁时不得写 index；有锁时可刷新。
- `memory doctor` 只读，不创建 marker、不推进 journal、不写 index/tombstone。
