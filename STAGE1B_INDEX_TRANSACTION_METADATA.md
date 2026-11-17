# Stage 1b 索引事务元数据与活跃事务标记（rev3）

**状态**：1b-0 冻结候选，修订 B1/C6  
**目标**：按 journal phase + tombstone 证据定义精确的 index 高水位关系；历史 tombstone 独立验证。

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

规范缩写：I.seq := I.deletion_commit_seq；I.last_txid := I.last_committed_transaction_id。文档中的缩写不再指向其他字段。

### 1.1 精确语义

- `deletion_commit_seq`：该 Agent 的已提交删除高水位（只增不减）。
- `last_committed_transaction_id`：seq 对应的高水位 txid；null iff seq=0。
- 定义两个辅助值：
  - `L_max` / `L_last`：该 Agent 的 **历史 tombstone 高水位**，**排除当前 pending tx 的 T 行**；空历史时 L_max=0、L_last=null。
  - `S_T`：当前 pending tx 的 tombstone 行 seq（若 T 已存在）。
- 对当前 pending 事务，**不能只凭 `last_txid === J.txid` 判定提交**；必须按 §1.3 的阶段矩阵同时校验 seq/ledger/T。

### 1.2 多次删除示例

| 步骤 | journal | index seq | index last | tombstone |
|---|---|---:|---|---|
| T1 完成 | tx1 | 1 | tx1 | seq1 |
| T2 完成 | tx2 | 2 | tx2 | seq2 |
| W1/W2 新删除前 | tx3 prepared/quarantined | 2 | tx2 | 无 tx3 |
| W3 index 已写 | tx3 quarantined | 3 | tx3 | 无 tx3 |
| W4/W5 T 已写 | tx3 index_committed/cleanup | 3 | tx3 | seq3 |

历史 T1/T2 各自按 seq 链验证，不需要匹配当前 last txid。

## 一bis、Index 证据矩阵（B1/C6 冻结）

| 现场 | Tombstone | Index 应为 | 决策 |
|---|---|---|---|
| W1：J prepared，O 存在，Q 无 | 无当前 txid | 若 index 存在：seq=`L_max`、last=`L_last`；index 缺失也可 abort（O/Q 证明未 rename） | abort，删 M/J |
| W2：J prepared/quarantined，Q 存在，O 无 | 无当前 txid | **必须是有效 v2**：seq=`L_max`、last=`L_last`，且不含 txid | restore Q→O |
| W2bis：W2 但 index 缺失/损坏/版本不支持/seq 或 last 不符 | 无当前 txid | 无法验证 | blocked/index_commit_evidence_lost，禁止重建后 restore |
| W3：J quarantined，Q 存在 | 无当前 txid | **有效 v2 含 txid**：seq=`L_max+1`、last=txid | 继续删除 |
| W4：T 已 durable，J index_committed | 当前 T `seq=S_T` | 有效 v2：seq=`S_T`、last=txid | 补 J，purge |
| W5：Q 已 purge，J cleanup_pending | 当前 T `seq=S_T` | 有效 v2：seq=`S_T`、last=txid | 删 M/J，complete |
| 无 pending J | 历史 T | seq=`L_max`、last=`L_last` | 正常；index 缺失可由合法 ledger 重建 |

**任何其他组合 → blocked，不选一个“看起来合理”的 index。**

## 二、索引写入时序

删除 index 提交：

1. 扫描 memories（不含 quarantine）；
2. 校验当前 ledger、pending J、旧 index 满足 W1/W2/W3 对应证据；
3. 新 seq = `L_max + 1`，last=txid；
4. `writeFileAtomic`，temp fsync + rename；
5. 读回验证 txid/seq/agent；
6. 才允许推进 J 到 index_committed。

正常 reindex（无 pending）保留现有 index seq/txid；不得重置。

## 三、index 丢失/损坏与重建

- **无 pending J**：可读取合法 ledger，按 `L_max/L_last` 重建 v2 index；ledger 损坏/空洞/重复 → blocked。
- **有 pending J**：
  - W1（O 存在、Q 无、T 无）：index 缺失也可按 O/Q 证据 abort；若 index 存在，必须满足 W1 行。
  - W2/W3/W4/W5：index 缺失/损坏/版本不支持/矩阵不匹配 → `blocked/index_commit_evidence_lost`；**不得先重建一个不含 txid 的 index 再按 W2 restore**。
  - 有 T 的 W4/W5，若 index 丢失且 ledger 合法：仍 blocked，等待显式重建；不得据 ledger 直接 purge/complete。
- `index_committed` 且 index 丢失、T 无 → blocked，不恢复、不写 T。
- 只有 `W1` 的 O/Q 证据可以绕过 index 缺失；这是“未 rename/未提交”可证明的特例，不是通用重建。

## 四、Active marker

文件 `agents/<agent>/deletion-active.json`：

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

- marker `nonce` 与 journal `marker_nonce` 同值；journal 持久化该字段。
- marker 只证明活跃事务/声明阶段，不是 commit 权威。
- 一个 Agent 最多一个非终态事务；不同 Agent 可各自 pending。

### 4.1 合法落后

- M.phase 是 J.phase 的前驱（允许落后任意步）：有效；恢复以 J 为准，随后推进 M。
- M.phase === J.phase：有效。
- M.phase 更靠后：`marker_ahead_of_journal`，blocked。
- M.txid/agent/marker_nonce 与 J 不一致：blocked。
- M 缺失、J 存在：可恢复，报告 `active_marker_missing`。
- M 存在、J 不存在：`orphan_active_marker`，blocked（清理顺序保证终态不会产生此状态）。

### 4.2 顺序

`prepared`：写 J → 写 M；`quarantined`：rename/verify → J → M；`index_committed`：index durable → J → M；`cleanup_pending`：T durable → J → M；`complete`：purge Q → 删 M → 删 J。每个 J/M 边界有 checkpoint。

## 五、四类证据权威关系

| 证据 | 证明 | 不能证明 |
|---|---|---|
| journal | 事务身份、阶段、文件身份、source hash、marker_nonce、tombstone hash/seq | 单独证明 index 提交 |
| index v2 | 按矩阵证明当前 pending 的 pre/post commit 高水位 | 历史每条 T 的独立合法性 |
| marker | 活跃事务存在与声明阶段 | 提交是否完成 |
| tombstone | 删除历史 durable（含 per-agent seq） | 当前磁盘清理完成 |

规则：

- 历史 T：schema/全局 txid/同 Agent seq 连续；不要求匹配当前 index last txid。
- 当前 pending：严格按 §一bis 矩阵；任何 seq/last/T 组合不符 → blocked。
- 若 T 存在且 I.seq != T.seq 或 I.last != txid → blocked。
- 若 T 不存在且 I 含 txid：要求 `I.seq=L_max+1`、last=txid；否则 blocked。
- 若 T 不存在且 I 不含 txid：要求 `I.seq=L_max`、last=L_last；否则 blocked。
- 无 pending：I.seq 必须等于 L_max；若 I.seq>L_max 且无 pending → `ledger_lag_without_pending`，blocked。

## 六、marker/durability

- index/marker 原子写 + file fsync；目录同步按 FsOps durability。
- `dirSync=unsupported` 记录 `file_fsync_only`；index/marker 可写，但**不得**让删除事务进入 cleanup/complete（见 DELETE contract C4）。
- doctor 报告 `DURABILITY_LIMITED`。

## 七、旧 index / 旧 journal

- 旧 index v1：重建 v2；高水位从合法 ledger 的 L_max/L_last 重建；无 pending 才能重建。
- 旧 `indexed`：分类 `legacy_indexed_unprovable`；旧 index v1 无 txid，不能映射为 `index_committed`，默认 blocked，不自动 T/purge/restore。
- 旧 `staged`：按 O/Q 映射 prepared/quarantined；身份匹配才允许 abort/restore。

## 八、单活跃事务与全局 txid

- 每 Agent 最多一个非终态事务；不同 Agent 可并存。
- 新事务预检扫描 root 下所有 Agent 的 pending journal、active marker、quarantine 文件名；任一不可读/损坏 fail-closed。
- marker 缺失不能掩盖 J；J 缺失但有 M → blocked。

## 九、公共 API

- `rebuildIndex`/`ensureIndex` 不导出 `src/index.ts`；公共持久化入口只有 `MemoryService.reindex()`（持锁）。
- 无锁 search 不落盘；有锁可刷新。
- doctor 只读。
