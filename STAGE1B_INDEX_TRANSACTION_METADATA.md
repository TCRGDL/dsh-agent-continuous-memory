# Stage 1b 索引事务元数据与活跃事务标记

**状态**：1b-0 冻结候选（rev2，修订 B1/B2/B3/B7）  
**目标**：让索引能证明“当前删除事务已提交”，同时让历史 tombstone 独立可验证，不依赖单个 `last_committed_transaction_id`。

## 一、索引格式 v2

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

- `deletion_commit_seq`：该 Agent **已完成删除提交的高水位**。每次成功提交删除 +1；只增不减；表示“此 Agent 已有 seq 个已提交删除事务”。
- `last_committed_transaction_id`：**seq 对应的高水位 txid**；`null` 当且仅当 seq=0。它不是通用索引 revision，也不是“最近一次索引写入”。
- 对当前活跃 journal 事务，只有 `last_committed_transaction_id === journal.txid` 才能证明该事务已提交（W3）。
- 对**历史已完成 tombstone**，不要求其 txid 等于当前 `last_committed_transaction_id`；每条 tombstone 自带 `deletion_commit_seq`，按该 Agent 的序号链独立验证。

### 1.2 多次删除示例

同一 Agent 依次删除 A、B：

| 步骤 | journal txid | index seq | index last txid | tombstone 行 |
|---|---|---:|---|---|
| T1 完成 | tx1 | 1 | tx1 | `(agent,txA,seq=1,tx1)` |
| T2 完成 | tx2 | 2 | tx2 | 上一条 + `(agent,txB,seq=2,tx2)` |

- tx1 的 tombstone 不再匹配当前 index last txid，但它自带 seq=1；历史验证按“该 Agent seq 1..2 连续、txid 唯一、source hash 有效”通过。
- 当前索引只用于判断**新的 pending 事务**是否已提交；历史 tombstone 以账本自身为持久事实。
- 跨 Agent 允许相同 memory_id；`txid` 仍全局唯一；每个 Agent 的 seq 独立从 1 开始。

### 1.3 索引提交时序

1. 扫描 memories（不含 quarantine）；
2. 读取旧 index（若存在）得到 `deletion_commit_seq`；校验旧 index 与该 Agent 的 tombstone 高水位一致；
3. 写入新 index：seq=old+1、last txid=txid；
4. `writeFileAtomic` 完成（temp fsync + rename）；
5. 读回验证 txid/seq/agent；
6. 才允许推进 journal 到 `index_committed`。

### 1.4 index 丢失/损坏与高水位重建

- 正常 `reindex()` 保留旧 index 的 seq/txid；不得重置。
- index 不存在/损坏/版本不支持：
  0. **若存在任何 pending J（非终态）且 Q 已出现**，直接 blocked/index_commit_evidence_lost：不得重建 index、不得按 W2 restore、不得写 T；保留 Q/J/M。
  1. 无 pending J 时，读取并严格验证根 `tombstones.jsonl`；
  2. 对目标 Agent 取 max `deletion_commit_seq` 及其 txid；
  3. 若账本合法（seq 连续、无重复），以 max/对应 txid 重建 v2 index；
  4. 若账本为空，seq=0/txid=null；
  5. 若账本损坏或该 Agent 的 seq 空洞，**不得**创建看似正常的新 index；`blocked`/`index_commit_evidence_lost`。
- 若存在 `quarantined` 或 `index_committed` journal 但 index 丢失/损坏：不能证明 commit 是否发生；fail-closed，不得重建一个不含 txid 的 index 再 restore，也不得写 T。
- 重建完成后，新的删除 seq 从高水位+1 开始；不得从 1 重来。

## 二、Active marker

### 2.1 文件与字段

```text
agents/<agent_id>/deletion-active.json
```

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

- `nonce` 与 journal 记录的 `marker_nonce` 是**同一个值**；journal 必须持久化该字段，marker 与它交叉校验。
- marker 只证明“存在活跃事务/声明阶段”，不是 commit 权威。
- 一个 Agent 最多一个非终态事务；marker 也只能一个。

### 2.2 允许的 marker 落后（B2 修复）

写入顺序仍是“journal 先、marker 后”，因此 J 比 M 新是**合法前驱状态**：

- M.phase 是 J.phase 的前驱（按 `prepared → quarantined → index_committed → cleanup_pending` 顺序，允许落后任意步）：有效；恢复以 J 为准，随后把 M 推进到 J 的阶段。
- M.phase === J.phase：有效。
- M.phase 比 J.phase **更靠后**：fail-closed `marker_ahead_of_journal`，不猜测。
- M.txid/agent_id/marker_nonce 与 J 不一致：fail-closed。
- M 缺失但 J 存在：可恢复，报告 `active_marker_missing`；由恢复重建 M 或完成事务。
- M 存在但 J 不存在：`orphan_active_marker`，fail-closed。

**不得**把“合法落后”当成损坏；也不得把 marker 的 phase 当作推进 J 的依据。J 始终是 phase 权威。

### 2.3 更新/清理顺序

1. prepared：写 J → 写 M；
2. quarantined：rename+verify → 推进 J → 更新 M；
3. index_committed：index durable+读回 → 推进 J → 更新 M；
4. cleanup_pending：T durable → 推进 J（含 hash/seq）→ 更新 M；
5. complete：purge Q → 删除 M → 删除 J 记录（先 M 后 J，避免 orphan marker）。

每个“J 写”和“M 写”之间都必须有 crash checkpoint；崩溃后按 J 的阶段和 marker 落后规则恢复，不把中间状态当损坏。

## 三、四类证据的权威关系

| 证据 | 证明什么 | 不能证明什么 |
|---|---|---|
| journal | 事务身份、阶段、文件身份、source hash、marker_nonce、tombstone hash/source seq | 单独证明 index 已提交 |
| index v2 txid/seq | 当前高水位已提交删除 | 历史每条 tombstone 的独立合法性 |
| active marker | 活跃事务存在与声明阶段 | 提交是否完成 |
| tombstone 行 | 删除历史 durable（含 per-agent seq） | 当前磁盘清理完成 |

**规则**：

- 当前 pending：J.phase=index_committed ⇒ I.txid === J.txid；否则 mismatch。
- 历史 tombstone：验证自身 schema、全局 txid 唯一、同 Agent seq 连续；不要求匹配当前 I.last_txid。
- I.seq 必须 >= 该 Agent 的 ledger max seq。若有 pending J/M，只允许 `I.seq === ledger_max + 1` 且 `I.last_txid === J.txid` 且 J 已进入 index_committed/quarantined 的合法窗口；任意其他差 → `ledger_lag_mismatch`，blocked。若无 pending J/M，I.seq 必须等于 ledger max（无 ledger 时 seq=0）。
- I.seq < ledger max → `index_behind_ledger`，blocked（不能以旧 index 证明新删除）。
- T 存在但 J 不存在且 seq <= I.seq：视为历史完成；若 seq 找不到对应历史链，blocked。
- T 存在但 seq > I.seq：blocked（T 不能被旧 index 解释）。

## 四、marker 替换/过期

- 不自动过期；只有完成/安全 abort 才删除。
- marker nonce 与 J.marker_nonce 不一致 → blocked。
- marker txid 不同 → blocked。
- marker 文件安全读取：拒绝链接/硬链接、BOM、重复 key、未知字段、非法 phase/UTC。

## 五、durability

- index/marker 原子写 + file fsync；目录同步按 `FsOps.durability()`。
- `dirSync=unsupported` 时记录 `durability: "file_fsync_only"`；doctor/manifest 必须显示，不谎报。
- `fsyncDir` 的 EPERM 只有在**启动探测明确返回 unsupported** 时才可降级；操作中在 supported 平台上出现 EPERM → fail-closed，不静默降级。

## 六、旧 index / 旧 journal 迁移（B3 修复）

### 6.1 旧 index v1

- `loadIndex` 见 version 1：重建 v2；高水位从合法 tombstone ledger 重建，不能凭空保留不存在的 txid。
- 旧 v1 index 没有 txid，不能证明任何旧 `indexed` journal 已提交。

### 6.2 旧 journal `indexed`

旧 v1 index 无 txid 时，旧 `indexed` 记录**不能映射为新的 `index_committed` 状态**。分类为：

```text
legacy_indexed_unprovable
```

- 含义：旧代码曾在索引重建后写入 `indexed`，但当前证据不能证明具体 txid 提交到哪个 index。
- 处理：不自动追加 tombstone、不 purge Q、不恢复 O、不删除 J；`blocked`，doctor 列出，等待 1b-3 的显式迁移决定/人工确认。
- 只有在同时满足以下条件时，才可由 1b-3 的受控迁移路径继续：
  1. 旧 index 已被替换为 v2 且能证明该 txid（例如 1b-3 之前的人工迁移记录）；
  2. Q 身份/hash 与 J 完全匹配；
  3. 账本中没有冲突的 `(agent,memory)` 或 txid；
  4. 迁移动作本身有审计记录。
- 本设计不定义自动把 `legacy_indexed_unprovable` 转成 T 的规则；默认人工/1b-3 决策。

## 七、单活跃事务作用域

- 采用**每 Agent 最多一个非终态事务**，不是全根一个。新事务的全局 txid 预检必须扫描 root 下所有 Agent 的 pending journal、active marker 和 quarantine 文件名；任一 Agent 的 journal 损坏/无法枚举即 fail-closed，不能只查 ledger。
- 根锁保证同一时刻只有一个写者；不同 Agent 的不同 pending journal 可以在同一 root 共存。
- Backup（全根）要求所有 Agent 无 pending；Export（单 Agent）要求源 Agent 无 pending，但根 ledger 是全局的，若其他 Agent 正在追加，乐观双扫描必须检测到并中止（见 Archive 文档）。
- `recoverDeletions` 一次处理一个 Agent；不得跨 Agent 猜测。

## 八、公共 API 边界

- `rebuildIndex`/`ensureIndex` 不导出 `src/index.ts`；公共持久化入口只有受锁 `MemoryService.reindex()`。
- `MemoryService.search` 无锁不落盘；有锁可刷新。
- doctor 只读，不创建 marker/index/tombstone。
