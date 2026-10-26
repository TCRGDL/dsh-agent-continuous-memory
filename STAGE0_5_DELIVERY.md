# 阶段 0.5 交付：删除日志恢复安全修正

- **范围**：只改删除日志读取、恢复判定、恢复结果报告与对应测试
- **未做**（按约定留给后续）：Schema 迁移、Adapter、完整 FsOps、事务四态、tombstone、索引事务 ID、单写者锁
- **基线**：`main` @ `62f540b` + 本轮的未提交改动

---

## 一、基线报告的修正

`STAGE0_BASELINE_AUDIT.md` 已更新：

1. **§5A 第 1 行改写**。原文说"journal 写入后、rename 前崩溃会直接丢弃记录"，这是错的：当前代码先判原路径是否存在。现在补充说明——恢复会先比对原卡 `dev+ino` 与日志，匹配才清除过期记录，不匹配则保留并报 `needsAttention`；本轮又把这条判定收紧成显式分支并有测试。
2. **§2 增加两批日志的对照表**。`docs/pnpm-verify.txt` 里的 79/76 是隔离式删除合入**之前**的批次，95/92 是 005 包那一批，本轮是 102/99。历史区块原样保留，文件末尾标 `CURRENT` 的才是当前基线。
3. **§9 第 1 项换成显式映射表**：旧 `kind` 在读取投影里映射，卡片文件一个字节都不改，原值以 `legacy_kind` 标签带出。

---

## 二、fail-closed 行为

### 1. 只有"日志确实不存在"才算没有事务

`readDeletionJournal()` 现在分四种结果：

| 情况 | 结果 |
| --- | --- |
| 文件不存在 | 返回 `[]`（唯一的"空"） |
| 文件存在但读不了（目录、链接、EACCES…） | 抛 `JournalCorruptError` |
| 不是合法 JSON / 不是数组 | 抛 `JournalCorruptError` |
| 记录字段不合法 | 抛 `JournalCorruptError`，`details` 逐条列出 |

### 2. 记录严格校验

校验项：`txid` 形如 `del-<base36>-<8hex>`；`memoryId` 符合 `MEMORY_ID_RE`；`phase ∈ {staged, indexed}`；`stagedAt` 可解析；`dev/ino` 为非负安全整数；`originalName` 必须恰为 `<memoryId>.md`；`quarantineName` 必须恰为 `<memoryId>.<txid>.md`。

**任何一条不合法，整份日志作废**，不会挑着"看起来正常"的记录去 rename 或删除。

### 3. 恢复判定（staged）

| 磁盘状态 | 处理 |
| --- | --- |
| 原卡在 + 隔离卡在 | 什么都不动，报 `needsAttention`（两边都在，证据矛盾） |
| 原卡在 + 隔离卡不在 + 原卡身份匹配 | 判定"移动未发生"，清除过期记录（`cleared`） |
| 原卡在 + 隔离卡不在 + 原卡身份不匹配 | **不动原卡**，保留记录，报 `needsAttention` |
| 原卡不在 + 隔离卡在 | 校验隔离卡身份后移回（`restored`）；身份不符则保留并报 |
| 两边都不在 | 证据丢失，保留记录并报 `needsAttention` |

### 4. `init()` 不再吞掉报告

`init(): RecoveryReport`；若 `needsAttention` 非空，抛 `RecoveryIncompleteError`（`details` 为逐条原因）。CLI 的 `init` 只有在恢复完全干净时才打印 "initialised"。

### 5. 普通命令不能绕过恢复

`create / read / list / remove / reindex / search / contextForModel` 开头都会跑一次恢复，**不缓存**——一次失败删除留下的记录，下一次调用必须看见。存在未解决项时全部抛 `RecoveryIncompleteError`，写操作不会落盘。

`pendingDeletions()` 与 `recoverDeletions()` 保持显式语义，不自动触发。

---

## 三、新增测试（7 条）

`tests/recovery-fail-closed.test.ts`：

1. `corrupt_deletion_journal_is_not_treated_as_empty`
2. `unreadable_deletion_journal_blocks_mutations`
3. `a journal record with an invalid structure is rejected wholesale`（附加）
4. `crash_after_journal_before_rename_is_recovered_safely`
5. `mismatched_original_file_is_never_overwritten`
6. `recovery_attention_is_reported_by_init`
7. `ordinary_cli_operation_does_not_bypass_pending_recovery`

全部在临时记忆库上运行（`mkdtemp`），不触碰 `H:\workwork\AgentMemory`。

---

## 四、实际执行记录

```
=== CURRENT BATCH (stage 0.5) ===
os:   Windows 11 (win32 x64)
node: v24.21.0
pnpm: 11.28.5
tsc:  5.9.3

pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 102 / pass 99 / fail 0 / skipped 3 / exit=0
```

跳过项（3）：

- `memory directories and files are owner-only on POSIX` — Windows 无 mode 语义
- `the policy file is owner-only on POSIX` — 同上
- `refuses a file link to a memory file` — Windows 创建文件符号链接需管理员权限

完整记录见 `docs/pnpm-verify.txt`（历史 + 当前两批）。

---

## 五、尚未解决（明确不在本轮）

1. **恢复只在进程内模拟**：测试直接构造 journal 并调用恢复，没有真实子进程终止（测试策略 §4 要求 1b 再做）。
2. **孤儿隔离文件**：恢复只遍历 journal，`quarantine/` 里没有记录的文件不会被诊断（v0.9 §5.5）。本轮未加。
3. **索引侧证据**：没有 `last_committed_transaction_id`、tombstone、活跃事务标记，所以"索引已提交、状态未落盘"的窗口仍无法与"未提交"区分——本轮明确不猜，一律按未提交处理（保守方向）。
4. **journal 并发**：单文件读改写，同 Agent 并发删除会互相覆盖；无锁（1b）。
5. **恢复开销**：每个公共操作都跑一次恢复（无 journal 时只是一次 `existsSync`，有 journal 时读一次 JSON）。个人规模可接受，若成为瓶颈再引入缓存 + 显式失效。
6. **行为变化**：journal 损坏或恢复未解决时，**读操作也会失败**。这是刻意的 fail-closed，但会让 `list`/`search` 在库不健康时不可用；如果希望"只读仍可看安全子集"，那是 v0.9 §5.7 的 partial 视图，属于后续任务。

---

## 六、改动文件

| 文件 | 改动 |
| --- | --- |
| `src/core/errors.ts` | 新增 `JournalCorruptError`、`RecoveryIncompleteError` |
| `src/storage/deletion.ts` | 严格读取与校验；恢复分支重写；`RecoveryReport.cleared` |
| `src/core/memory-service.ts` | `ensureRecovered()`（不缓存）+ 七个操作入口调用；`init()` 返回报告 |
| `src/cli.ts` | `init` 打印恢复摘要；错误处理打印 `details` |
| `tests/deletion.test.ts` | 隔离目视测试改用 store 级接口（服务层现在会自动恢复） |
| `tests/recovery-fail-closed.test.ts` | 新增 7 条 |
| `docs/pnpm-verify.txt` | 历史 + 当前两批记录 |
| `STAGE0_BASELINE_AUDIT.md` | §2、§5A、§9 修正 |
