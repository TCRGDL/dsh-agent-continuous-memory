# 删除事务契约 v1（rev2）

**状态**：1b-0 冻结候选，修订 B1–B6  
**适用范围**：单 Agent 的一次删除事务；根级单写者锁内  
**核心不变量**：证据不足时停止，不猜测恢复，不猜测继续删除；`(agent_id, memory_id)` 是删除账本的定位键；`txid` 根账本全局唯一。

## 一、事务标识与记录

```text
txid = "del-<base36-millis>-<8 hex>"
marker_nonce = 16 lowercase hex（每个事务独立）
```

journal v2 记录：

```json
{
  "txid": "del-m6x0abc-1a2b3c4d",
  "marker_nonce": "0123456789abcdef",
  "agent_id": "agent_a",
  "memory_id": "mem-20261116-000000-abcdef",
  "original_name": "mem-20261116-000000-abcdef.md",
  "quarantine_name": "mem-20261116-000000-abcdef.del-m6x0abc-1a2b3c4d.md",
  "dev": "123456",
  "ino": "987654",
  "source_bytes": 912,
  "source_sha256": "64 lowercase hex",
  "source_persona_id": "main",
  "phase": "prepared | quarantined | index_committed | cleanup_pending",
  "deletion_commit_seq": 2,
  "prepared_at": "canonical UTC",
  "quarantined_at": "canonical UTC | null",
  "index_committed_at": "canonical UTC | null",
  "tombstone_at": "canonical UTC | null",
  "tombstone_sha256": "64 lowercase hex | null",
  "durability": "dir_sync | file_fsync_only"
}
```

- `deletion_commit_seq` 在进入 `index_committed` 时写入，等于 index 新 seq；此前为 null。
- `source_persona_id`：创建事务时从原卡可信 frontmatter 读取并固定；v2 为原 `persona_id`，Legacy/v1 为 `null`；删除/恢复不得改写。
- `marker_nonce` 与 active marker 的 `nonce` 同值；不拿 nonce 和 txid 比较。
- `dev`/`ino` 十进制字符串；`source_sha256` 原卡完整字节摘要；不保存正文。

## 二、状态定义

设 O=原卡路径、Q=quarantine、J=journal 记录、M=active marker、I=index、T=根 tombstone 行。

### 2.1 `prepared`

J 存在 phase=prepared，marker_nonce 完整；O 存在且 dev/ino/sha256 匹配；Q 不存在；I 不含 txid；T 不含。进入前 J durable，再写 M。

### 2.2 `quarantined`

J phase=quarantined，`quarantined_at` 非空；M 可以是 prepared（合法落后）；O 不存在；Q 存在且 dev/ino/sha256 匹配；I 不含 txid；T 不含。

### 2.3 `index_committed`

J phase=index_committed，`deletion_commit_seq` 非空；O 不存在；Q 存在且匹配；I.last_txid===txid 且 I.seq===J.deletion_commit_seq；T 未要求。

`tombstone_at` 在 index_committed 内分两步：`null`（尚未固定）→ 非空（已固定，不可变）。固定后即使 T 未 append、J 未到 cleanup_pending，也必须沿用该值；不得重新生成。

进入顺序：先写 index → 读回验证 → 再推进 J。J 仍 `quarantined` 但 I 已含 txid 时按 W3 继续。

### 2.4 `cleanup_pending`

J phase=cleanup_pending，`tombstone_at`/`tombstone_sha256`/`deletion_commit_seq` 非空；O 不存在；Q 存在（待清理）或不存在（已清理）；I txid/seq 匹配；T 存在，txid/agent/memory/source_sha256/source_bytes/source_persona_id/deletion_commit_seq 与 J 一致。

进入前 T **完整 durable**（文件 fsync + 目录同步成功）且读回验证；J 记录的 `tombstone_sha256` 是 tombstone 行的 **JSON 字节 + 末尾 LF** 的 SHA-256（唯一口径）。T 的 `source_persona_id` 必须与 J 完全一致；W4/W5 用 J 校验 T，Q 已 purge 时也不依赖原卡。
若平台 `dirSync=unsupported`：不得把 T 声明为 durable、不得进入 cleanup_pending/purge；保留 J=index_committed + Q，报告 `DURABILITY_LIMITED`，等待具备目录同步能力的环境/显式决策。

### 2.5 终态

本契约区分两个终态：

#### `aborted`（回滚终态）

- 无 T；
- O 存在，dev/ino/sha256 与 J 一致（W1/W2 回滚）；
- Q 不存在；
- J/M 已清理；
- I 不含该 txid。
- 用于 W1（rename 前 abort）和 W2（rename 后恢复原卡）。
- `pendingDeletions()` 不返回该事务。

#### `complete`（删除终态）

- T 存在且 durable（txid、source hash、seq 匹配）；
- O 不存在；
- Q 不存在；
- J/M 已清理；
- I 可保留 last txid/seq。
- 用于 W4/W5 完成删除。
- `pendingDeletions()` 不返回该事务。

不得用同一个 `complete` 既表示“无 T 回滚”又表示“有 T 删除”。

## 二bis、提交前预检（R5）

在创建 journal / rename / index commit 之前，根锁内必须：

1. 枚举 root 下所有已注册/可安全读取的 Agent，校验全局 ledger **以及所有 Agent 的 pending journal / active marker / quarantine 文件名**中不存在同一 txid（跨 Agent）；
2. 校验 (agent_id, memory_id) 不存在已有 tombstone（不同 txid）；
3. 校验目标 O 存在且身份/字节可读；
4. 校验本 Agent 当前无其他非终态事务；
5. 校验 index 的 seq 与 ledger 高水位一致。

任一失败：在不可逆 index commit 前停止，不改变 O、index 高水位或 ledger。append 前仍重复校验作为最后防线。

## 三、合法迁移图

```text
prepared ──rename+verify──▶ quarantined ──index+readback──▶ index_committed
    │                             │                              │
    │ abort                       │ restore                      │ T durable
    ▼                             ▼                              ▼
 aborted(no T)                aborted(no T)                cleanup_pending
                                                                   │
                                                                   │ purge Q, remove J/M
                                                                   ▼
                                                              complete(T exists)
```

禁止：跳过 quarantine/index/T 的迁移；index 提交后恢复 O；cleanup_pending 回退删除 T；修改 agent_id/memory_id/txid/source_sha256/deletion_commit_seq；多事务同 Agent 并行。

## 四、崩溃窗口与唯一决策（含 marker 边界）

### W1：J 已写，rename 未发生

证据：J prepared；O 匹配；Q 无；T 无；index 若存在必须是有效 v2，seq=L_max、last=L_last、不含 txid；index 缺失可由 O/Q 证据 abort。  
决策：`aborted`：先删 M 再删 J，O 原字节保留。
禁止：写 T、移 O。

### W2：rename 已发生，J 仍 prepared/quarantined

证据：O 无；Q 匹配；T 无；J phase 可为 prepared 或 quarantined；M phase 可落后；**有效 index v2 不含当前 txid，且 I.seq=L_max、I.last_txid=L_last（历史 ledger 高水位）**。
决策：`aborted`：restore Q→O，复核身份后**先删 M，再删 J**。

恢复后的二次崩溃窗口（R2）：

- 证据：O 存在且 dev/ino/sha256 匹配 J；Q 不存在；T 不存在；I 不含 txid；J/M 可能仍存在。
- 决策：已恢复成功，走 abort 清理：先删 M，再删 J；不得再次 rename、不得删除 O、不得写 T。
- 新增 checkpoint `deletion:original-restored`；崩溃后按本规则幂等完成。

若 index 缺失/损坏/不可验证，或无法证明当前 txid 未提交：**blocked/index_commit_evidence_lost**，保留 Q/J/M，不得先重建 index 再 restore。
若 O 被占用或 Q 身份不匹配：blocked，保留现场。

### W2bis：quarantined 且 index 证据丢失

证据：J=quarantined（或 prepared+Q 已出现），Q 匹配，O 无，T 无；index 缺失/损坏/版本不支持/seq 或 last 与合法 ledger 高水位不一致/无法验证。
决策：**blocked/index_commit_evidence_lost**。不得重建一个不含 txid 的 index 再按 W2 恢复 O，也不得写 T/purge。保留 Q/J/M，doctor 报告。

### W3：index 已提交，J 仍 quarantined

证据：Q 匹配；O 无；T 无；有效 index v2 含 txid，且 I.seq=L_max+1、I.last_txid=txid（L_max 为排除当前 tx 的历史 ledger 高水位）；J.tombstone_at 可为 null 或已固定。
决策：**继续删除**。若 J.tombstone_at 为空：生成固定 canonical UTC，先持久化到 J（phase 仍 index_committed），checkpoint `deletion:tombstone-time-fixed`；随后用该时间构造/append T。若已非空：直接复用，不得重新生成。T durable/读回后记录 hash 并推进 cleanup_pending。
禁止：恢复 O；在 time-fixed 之后重新生成时间。

### W3b：J 时间已固定，T 尚未 append

证据：J phase=index_committed、tombstone_at 非空、T 不存在、Q 匹配、O 无、I txid/seq 匹配。
决策：复用 J.tombstone_at 构造 canonical T 行并 append；不得重新生成时间；读回后记录 hash，推进 cleanup。新增 checkpoint deletion:tombstone-time-fixed。

### W4：T 已 durable，J 仍 index_committed

证据：T 匹配；J.tombstone_at 非空且 `T.deleted_at === J.tombstone_at`；Q 存在；O 无；I.seq=T.deletion_commit_seq、I.last_txid=txid；J phase 未到 cleanup_pending。
决策：补 J `cleanup_pending`/tombstone hash，purge Q。
若 J.tombstone_at 为空：blocked（方案 A 下 W4 不应出现空时间；不得从 T 静默补齐）。若非空但不一致：blocked。
禁止：重复 append 不同 T；跳过 J 推进 purge。

### W5：Q 已 purge，J/M 未删

证据：Q 无；O 无；T 匹配；J.tombstone_at 非空且 `T.deleted_at === J.tombstone_at`；I.seq=T.deletion_commit_seq、I.last_txid=txid；J cleanup_pending。
决策：若 T 为完整 durable，先删 M 再删 J，`complete`；若 T 仅 file_fsync_only，则**不得 purge/complete**，保留 Q/J/M 并报告 DURABILITY_LIMITED。若 M 已缺失，仍按此规则。
禁止：重建 O；重复 append T；在 J 删除后再留下 M。

### W6：证据矛盾

J 损坏/重复/未知字段/非法 phase；M txid/agent/nonce 不符，或 M phase 比 J 更靠后；I 损坏/agent 不符/txid/seq 矛盾；T 截断/重复 key/重复 `(agent,memory)`/txid 冲突/source hash 不符；O/Q 同时存在或身份不符；多活跃 J；孤儿 Q。

决策：blocked，不移动/删除/覆盖；doctor 报告；**marker 合法落后不是 W6**。  
禁止：猜测恢复或继续删除。

### 4.1 marker 边界崩溃

- J 已推进、M 仍是前驱：合法；恢复以 J 为准，推进 M。
- J 与 M 同阶段：合法。
- M 比 J 更靠后：blocked。
- M 缺失：可恢复，报告 `active_marker_missing`。
- M 有值但 J 无：blocked。
- M/J nonce 不一致：blocked。

## 五、幂等与重复执行

- 完成分支重复执行不改文件。
- T 已存在且内容完全一致：幂等，不 append。
- T 已存在但内容不同/不同 Agent：blocked。
- cleanup_pending + Q 已无 + T 有效：若 T 完整 durable 且 J/T 时间一致，先删 M 再删 J，complete；时间不一致/为空 → blocked。
- index_committed + I 已含 txid/seq：不重复写 I，只推进后续。

## 六、完成条件与不可逆点

- 不可逆点：index 提交（I.txid/seq 与 J 对应）后，禁止恢复 O。
- 删除历史提交点：T 行 fsync 且（如支持）目录同步；J 记录 hash/seq。
- `complete`：T **完整 durable** + O/Q 无 + J/M 清理（先删 M 后删 J）；`file_fsync_only` 不得进入 complete。
- `aborted`：O 匹配 + T 无 + Q 无 + J/M 清理（先删 M 后删 J）。
- 不得只凭“文件不在”判定任何终态。

## 七、旧 journal 兼容（B3）

旧 `staged`：

| 现场 | 映射 |
|---|---|
| O 存在 + Q 无 + 身份匹配 | `prepared`，可 abort |
| O 无 + Q 存在 + 身份匹配 | `quarantined`，可 restore |
| 其他 | blocked |

旧 `indexed`：

- 旧 index v1 没有 txid，**不能**映射为 `index_committed`；
- 分类为 `legacy_indexed_unprovable`；
- 不自动写 T、不 purge Q、不恢复 O、不删除 J；blocked，doctor 报告；
- 仅 1b-3 显式迁移路径（有额外审计证据/人工确认）可继续；本契约不定义自动转换。
- 旧记录没有 `source_sha256`/seq：从 Q 身份匹配的当前字节计算；无法证明则 blocked。

## 八、原子性边界

不使用跨文件原子事务；采用“先写证据、再做不可逆动作、重启按证据矩阵”。所有写必须在根锁内；任何恢复/诊断不得在锁外修改 O/Q/J/M/I/T。
