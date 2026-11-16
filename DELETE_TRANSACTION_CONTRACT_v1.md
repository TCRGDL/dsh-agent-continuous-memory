# 删除事务契约 v1

**状态**：1b-0 冻结候选  
**适用范围**：单 Agent 的一次删除事务；根级单写者锁内  
**核心不变量**：证据不足时停止，不猜测恢复，不猜测继续删除；`(agent_id, memory_id)` 是删除账本的定位键。

## 一、事务标识与记录

一次删除对应唯一：

```text
txid = "del-<base36-millis>-<8 hex>"
```

journal 记录（v2 envelope 内的一条）：

```json
{
  "txid": "del-m6x0abc-1a2b3c4d",
  "agent_id": "agent_a",
  "memory_id": "mem-20261116-000000-abcdef",
  "original_name": "mem-20261116-000000-abcdef.md",
  "quarantine_name": "mem-20261116-000000-abcdef.del-m6x0abc-1a2b3c4d.md",
  "dev": "123456",
  "ino": "987654",
  "source_bytes": 912,
  "source_sha256": "64 lowercase hex",
  "phase": "prepared | quarantined | index_committed | cleanup_pending",
  "prepared_at": "canonical UTC",
  "quarantined_at": "canonical UTC | null",
  "index_committed_at": "canonical UTC | null",
  "tombstone_at": "canonical UTC | null",
  "tombstone_sha256": "64 lowercase hex | null",
  "durability": "dir_sync | file_fsync_only"
}
```

`dev`/`ino` 以十进制字符串保存（BigInt 精确）。`source_sha256` 是原卡完整字节摘要；恢复/墓碑写入前必须复核。不得保存卡片正文、标题、Persona 来源之外的记忆内容。

## 二、状态定义（每个状态都必须有文件系统证据）

设：

- `O` = `agents/<agent>/memories/<memory_id>.md`
- `Q` = `agents/<agent>/quarantine/<quarantine_name>`
- `J` = `agents/<agent>/deletion-journal.json` 中该 txid 的记录
- `M` = `agents/<agent>/deletion-active.json`（active marker）
- `I` = `agents/<agent>/index.json` 的 `last_committed_transaction_id`
- `T` = 根 `tombstones.jsonl` 中该 txid 的记录

### 2.1 `prepared`

| 事实 | 要求 |
|---|---|
| J | 存在，phase=`prepared`，txid/memory/身份/hash 完整 |
| M | 存在，txid/phase 与 J 一致（marker 可缺失但需报告） |
| O | 存在，dev/ino/sha256 与 J 一致 |
| Q | 不存在 |
| I | `last_committed_transaction_id != txid` |
| T | 不存在该 txid |

进入前必须持久化 J（fsync + 目录同步按 capability），然后写 M。允许下一步：rename O→Q（进入 `quarantined`），或安全 abort（删除 J/M，O 原样保留）。

### 2.2 `quarantined`

| 事实 | 要求 |
|---|---|
| J | phase=`quarantined`，`quarantined_at` 非空 |
| M | phase 一致 |
| O | 不存在 |
| Q | 存在，dev/ino/sha256 与 J 一致 |
| I | 不含 txid |
| T | 不含 txid |

进入前完成 rename 并复核 Q 身份。允许下一步：重建索引并提交（进入 `index_committed`），或恢复 O（安全回滚）。

### 2.3 `index_committed`

| 事实 | 要求 |
|---|---|
| J | phase=`index_committed`，`index_committed_at` 非空 |
| M | phase 一致 |
| O | 不存在 |
| Q | 存在，与 J 身份/hash 一致 |
| I | `last_committed_transaction_id === txid`（且 index 可读、agentId 正确） |
| T | 尚未要求存在 |

进入顺序必须是：**先原子写 index（含 txid）→ 再推进 J**。若 J 仍为 `quarantined` 但 I 已含 txid，恢复按“索引已提交”处理（见窗口 W3）。

允许下一步：append tombstone（进入 `cleanup_pending`）。**不得恢复原卡。**

### 2.4 `cleanup_pending`

| 事实 | 要求 |
|---|---|
| J | phase=`cleanup_pending`，`tombstone_at`/`tombstone_sha256` 非空 |
| M | phase 一致 |
| O | 不存在 |
| Q | 存在（清理前）或不存在（已清理但 J 未删） |
| I | txid 一致 |
| T | 存在 `(agent_id,memory_id)`，txid、source_sha256 与 J 一致 |

进入前必须 append tombstone 并 fsync；J 的 `tombstone_sha256` 是 tombstone 行字节摘要（不含换行或含换行按 TOMBSTONE_FORMAT 统一）。允许下一步：删除 Q，删除 J/M（进入 `complete`）。

### 2.5 `complete`（终态，不持久化 phase）

| 事实 | 要求 |
|---|---|
| J | 无该 txid |
| M | 不存在（或已清除） |
| O | 不存在 |
| Q | 不存在 |
| I | 可保留 `last_committed_transaction_id = txid` |
| T | 存在，且 durable |

`complete` 不是 journal 记录；它是“无 J/M/Q，且 T 存在”的事实。事务完成条件：T 存在且可验证，Q/J/M 清理完成。

## 三、合法迁移图

```text
prepared ──rename+verify──▶ quarantined ──index txid──▶ index_committed
    │                             │                          │
    │ abort                       │ abort restore            │ append tombstone
    ▼                             ▼                          ▼
 complete(no T)               complete(no T)             cleanup_pending
                                                              │
                                                              │ purge Q, remove J/M
                                                              ▼
                                                         complete(T exists)
```

禁止迁移：

- `prepared` → `index_committed`（跳过 quarantine）；
- `quarantined` → `cleanup_pending`（跳过 tombstone 前的 index 提交）；
- `index_committed` → `quarantined` / restore O；
- `cleanup_pending` → 删除 T 后回退；
- 任何阶段修改 `agent_id`、`memory_id`、`source_sha256`、`txid`；
- 已存在 txid 的 T 再次 append 不同内容；
- 多事务并行（同一 Agent 同时存在两条非终态 J）。

## 四、六类崩溃窗口与唯一决策

### W1：J 已写，rename 未发生

证据：J prepared，O 存在且身份匹配，Q 不存在，I 无 txid，T 无。

决策：**abort**。删除 J/M，不移动 O；报告 `aborted_before_quarantine`。  
禁止：把 O 当成已删除；创建 tombstone。

### W2：rename 已发生，J 仍 prepared（或 quarantined 未推进）

证据：O 不存在，Q 存在且 dev/ino/sha256 匹配，I 无 txid，T 无。

决策：**恢复 O**（未被索引提交）。rename Q→O，复核身份后删除 J/M；报告 `restored_after_interrupted_quarantine`。  
若 O 已被其他文件占用或 Q 身份不匹配：**fail-closed**，保留 Q/J/M，报告 `needs_attention`。  
禁止：继续删除、写 T。

### W3：index 已提交，J 仍 quarantined

证据：Q 存在身份匹配，O 不存在，I 含 txid，T 无，J phase 可能 `quarantined` 或 `index_committed`。

决策：**继续删除**。补齐 J 的 `index_committed`（若需要），append T，进入 cleanup。  
禁止：恢复 O；因为索引已提交，恢复会造成“索引/磁盘复活冲突”。

### W4：T 已 durable，J 仍 index_committed（或 tombstone 已写）

证据：T 存在 txid/source hash 匹配，Q 存在，O 不存在，I 含 txid，J 尚无 `cleanup_pending`。

决策：推进 J 为 `cleanup_pending`，记录 T 的 hash，随后 purge Q。  
禁止：再次 append 不同 T；删除 Q 之前跳过 J 推进（会导致下次无法证明 T 是本事务的）。

### W5：Q 已 purge，J/M 未删

证据：O 不存在，Q 不存在，T 存在匹配，I 含 txid，J phase=`cleanup_pending`。

决策：删除 J/M，报告 `completed_after_purge`。  
禁止：重建 O；重新 append T。

### W6：证据矛盾/损坏

包括但不限于：

- J 损坏、重复 txid/memoryId、未知字段、phase 非法；
- M 存在但 txid/phase/agent 不匹配；
- I 损坏、agentId 不对、txid 与 J 矛盾；
- T 截断、重复 `(agent,memory)`、txid 冲突、source hash 不符；
- O 与 Q 同时存在且身份相同/不同；
- Q 身份不匹配 J；O 身份不匹配 J；
- 多活跃 J；孤儿 Q 无 J。

决策：**停止自动恢复**，不移动/删除任何文件；保留全部现场；`memory doctor` 输出明确分类。禁止猜测哪一个是“真正”的文件。

## 五、幂等与重复执行

- `recoverDeletions` 对同一状态重复执行必须幂等：完成的分支不再重复写；`needs_attention` 记录保持原样。
- 同一 txid 的 T 已存在且内容完全一致：视为已持久化，不重复 append。
- 同一 txid 的 T 存在但内容不同：fail-closed，不能覆盖。
- `cleanup_pending` 的 purge 若 Q 不存在但 T 有效：完成 J/M 清理，不报错。
- `index_committed` 的 index 若已含 txid：不重复写 index；只推进后续证据。

## 六、完成条件与不可逆点

- **不可逆点**：index 提交（`last_committed_transaction_id = txid`）后，不再允许恢复原卡。
- **删除历史提交点**：T 行 fsync 且（若支持）目录同步成功；J 记录 `tombstone_sha256` 后，T 才算本事务的 durable 证据。
- **事务完成**：T 存在 + O/Q 均不存在 + J/M 清理完成。
- 任何时刻不得只凭“文件不在”判定完成；必须核对 I、T、J 三者。

## 七、与现有 `staged/indexed` 的兼容

1b-3 首次受锁读取旧 journal 时：

| 旧 phase | 新映射 | 处理 |
|---|---|---|
| `staged` + O 存在 + Q 缺 + 身份匹配 | `prepared` | 可 abort |
| `staged` + O 缺 + Q 存在 + 身份匹配 | `quarantined` | 可 restore |
| `indexed` | `index_committed` | 继续写 T，**不恢复** |
| 其他/证据冲突 | 不变 | fail-closed，doctor 报告 |

旧 journal 没有 `source_sha256`/`tombstone_*`：迁移时从 Q 或 O 的当前字节计算（只在身份与旧记录 dev/ino 匹配时），无法证明则 fail-closed。旧 `indexed` 无法证明 index txid（旧 index v1 无 txid）：按“索引可能已提交”处理，但不得自动恢复；报告 `legacy_indexed_unprovable` 并要求人工/1b-3 迁移决策。该迁移不在 1b-0 实施。

## 八、事务原子性边界

- 本契约不使用跨文件原子事务；它使用“先写证据、再做不可逆动作、重启按证据矩阵决策”。
- 每一次磁盘变更前后都要 fsync/目录同步（按 capability）；不能把 rename 成功当作 durable。
- 所有写路径必须在根锁内；任何恢复/诊断不得在锁外修改 J/M/I/T/Q/O。
