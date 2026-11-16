# Stage 1b-0：当前源码与锁边界审计

- **基线**：Stage 1a-7 已验收；本文只读审计，不修改生产代码
- **审计日期**：2026-11-16
- **源码提交基线**：`ff05821`（1a-7.6 rev2 验证日志）+ 当前工作树
- **审计方法**：逐文件阅读 `src/**`、`tests/**`、CLI；所有引用以当前源码为准，不沿用历史审计中的旧结论

## 一、删除与恢复调用图

### 1.1 生产删除入口

```text
CLI `delete --root --agent --id`
  └─ main(): AgentLock.acquire(root)                 src/cli.ts:224-226
     └─ MemoryService.remove(id)                     src/core/memory-service.ts:432
        ├─ assertWriteLock()                         src/core/memory-service.ts:169-184
        ├─ ensureRecovered()                         src/core/memory-service.ts:188-210
        ├─ store.read(id)                            src/storage/local-store.ts
        ├─ stageDeletion(store, id)                  src/storage/deletion.ts:313
        │  ├─ fileIdentity(original)                 src/core/fs-safe.ts
        │  ├─ store.quarantineDirPath(true)          src/storage/local-store.ts
        │  ├─ writeDeletionJournal(...)              src/storage/deletion.ts:282
        │  ├─ renameSync(original, quarantine)       src/storage/deletion.ts:348
        │  └─ fileIdentity(quarantine) 复核           src/storage/deletion.ts:358
        ├─ rebuildIndex(store)                       src/indexing/indexer.ts:28
        ├─ markIndexed(store, txid, id)              src/storage/deletion.ts:381
        └─ purgeStaged(store, staged)                src/storage/deletion.ts:455
```

**锁边界事实**：CLI 在调用 `service.remove` / `service.init` 前已获取根锁；但 `serviceFrom(args)` 当前**没有把该锁句柄传入** `MemoryService`（`src/cli.ts:230-233`、`329-333`）。`MemoryService.remove()` 与 `init()` 因 `assertWriteLock()` 缺少 `lock` 而拒绝执行（`LockError`）。这是 1a-7.4 引入根锁契约后遗留的 **CLI 可用性缺陷**，属于 fail-closed，不是安全绕过。1b-1 前应先修复为 `serviceFrom(args, false, lock)`；本轮设计不修改代码，仅登记为 `NEEDS_FIX`。

`MemoryService.remove` 的磁盘变更发生在所有校验之后：锁 → 恢复门 → 读卡 → 健康检查，然后才进入 `stageDeletion`。

### 1.2 恢复入口

```text
MemoryService.recoverDeletions()                     src/core/memory-service.ts:477-479
  ├─ assertWriteLock()
  └─ recoverDeletions(store)                          src/storage/deletion.ts:491
     ├─ readDeletionJournal(store)                    src/storage/deletion.ts:152
     ├─ quarantineDirPath(false)                      src/storage/local-store.ts
     ├─ lstat original / quarantine
     ├─ restoreStaged / purgeStaged
     └─ writeDeletionJournal(remaining)
```

`MemoryService.init`（:212-214）和所有受支持写路径会先 `assertWriteLock()`；读路径调用 `ensureRecovered()`（:188-210），有 pending journal 且无锁时抛 `RecoveryIncompleteError`，不会隐式恢复。该行为已由 `tests/recovery-lock.test.ts` 固定。

### 1.3 索引提交 / 重建入口

```text
MemoryService.reindex()                              src/core/memory-service.ts:497-501
  ├─ assertWriteLock()
  ├─ ensureRecovered()
  └─ rebuildIndex(store)                             src/indexing/indexer.ts:28

MemoryService.create / setStatus / remove
  └─ rebuildIndex(store)                             internal, same lock scope

CLI `reindex`
  ├─ main(): AgentLock.acquire(root)                  src/cli.ts:224-226
  └─ rebuildIndex(service.store)                     src/cli.ts:337-340
     ⚠ serviceFrom(args) 未把锁句柄传入 service；这里直接调用内部 rebuildIndex，
       锁由外层 CLI 持有，能工作，但不是 MemoryService 的受锁入口。

MemoryService.search(query)                          src/core/memory-service.ts:503-505
  ├─ ensureRecovered()
  └─ searchStore(..., canWriteUnderLock())
     ├─ 有锁：ensureIndex(store, true) → writeIndex
     └─ 无锁：ensureIndex(store, false) → buildIndex（临时，不落盘）
```

`buildIndex` 目前生成 `version: 1`、`agentId`、`generatedAt`、`entries`，没有事务 ID（`src/indexing/indexer.ts:57-77`）。`loadIndex` 只接受 `version === 1`（:109）。因此当前索引不能证明任一删除事务已提交。

### 1.4 删除 journal 的文件路径

| 操作 | 位置 | 机制 |
|---|---|---|
| 读取 | `readDeletionJournalFile` :81-149 | `readFileVerified`，拒绝链接/硬链接；JSON 数组严格校验；重复 txid/memoryId 拒绝 |
| 读取包装 | `readDeletionJournal` :152-154 | `join(store.agentDirPath(), 'deletion-journal.json')` |
| 写入 | `writeDeletionJournal` :282-301 | `writeFileAtomic(agentDir, 'deletion-journal.json', json)`；空记录时 `rmSync` |
| 删除 | 同上 :284-286 | 仅当 `records.length === 0` 且文件存在 |
| 路径 | `JOURNAL_NAME` :67 | 固定 `deletion-journal.json` |

写入使用 `writeFileAtomic`（`src/core/fs-safe.ts`）：temp O_EXCL → fsync → rename → 失败清理 temp；**没有目录 fsync**。

### 1.5 quarantine 路径

| 操作 | 位置 | 机制 |
|---|---|---|
| 创建 | `stageDeletion` :320 `quarantineDirPath(true)` | `ensureSafeSubdir(..., true)` |
| 扫描 | `recoverDeletions` :501-509 | `quarantineDirPath(false)` + 逐条 lstat |
| 移动入 | :348 `renameSync(original, quarantine)` | 直接 `node:fs`，不经 FsOps |
| 恢复 | `restoreStaged` :438 `renameSync(quarantine, original)` | 直接 `node:fs` |
| 清理 | `purgeStaged` :470 `removeIfSameFile` | `fs-safe`，但 `unlink` 走 `nodeFsOps` 默认 |
| 孤儿 | 无 | 当前**不扫描**无 journal 记录的 quarantine 文件 |

命名规则：`quarantineName = ${memoryId}.${txid}.md`（:325）。`txid = del-<base36 time>-<8 hex>`（:324）。

### 1.6 Backup / Export 对删除状态的现有行为

- `src/backup/create.ts:185-270`：备份前 `assertNoPendingDeletions(rootReal, agentId, agentPath)`；journal 非空即拒绝；quarantine 非空即拒绝；扫描只读 `memories/`。
- `src/backup/create.ts:405-407`：tombstones 固定 0 字节；:435 `deletion_ledger = {status:'unavailable_in_1a', complete:false, tombstone_count:0}`。
- `src/backup/export.ts:312`：`tombstonesJsonl = ''`；:346 同样固定 ledger。
- `src/backup/verify.ts`：
  - v1/v2 Backup/Export 的 `deletion_ledger.status` 必须是 `unavailable_in_1a`、`complete:false`、`tombstone_count:0`（:223-234）；
  - `snapshot/tombstones.jsonl` / `tombstones.jsonl` 非空即 invalid（:517-519、:878-880）；
  - 缺少 tombstone payload invalid（:602-603、:872）。
- 结论：当前 Archive 格式**不能承载任何真实 tombstone**，1b 必须引入新格式分支。

### 1.7 FsOps 覆盖面

`src/core/fsops.ts` 当前只有：
`lstat`、`openRead`、`openExclusive`、`fstat`、`write`、`fsync`、`close`、`readAll`、`rename`、`unlink`。

删除/恢复实际使用但**不在 FsOps**：
- `mkdirSync`（quarantine/agent 目录）；
- `readdirSync`（quarantine 扫描、根扫描）；
- `realpathSync`（安全路径）；
- `fsync` 目录（当前完全缺失）；
- 删除路径的 `renameSync`/`rmSync` 直接调用（deletion.ts:23、348、361、438）；
- `writeFileAtomic` 的 rename/unlink 虽经 `ops`，但 `fsync` 目录未做。

`createFaultFsOps` 已支持 `op + at` 计数，且现有测试语义必须保留。`FsOps` 尚无 crash checkpoint、append、mkdir、readdir、dir-fsync。

### 1.8 可到达的生产路径

| 路径 | 是否公开 | 是否持锁 | 证据 |
|---|---:|---|---|
| `MemoryService.create` | 是（`src/index.ts`） | 要求 `options.lock` | `memory-service.ts:218` + `write-authorization.test.ts` |
| `MemoryService.archive/unarchive` | 是 | 要求锁 | 同上 + `schema-v2.test.ts` |
| `MemoryService.remove` | 是 | 要求锁 | `write-authorization.test.ts` |
| `MemoryService.recoverDeletions` | 是 | 要求锁 | `recovery-lock.test.ts` |
| `MemoryService.reindex` | 是 | 要求锁 | `recovery-lock.test.ts` |
| `CLI delete` | 是 | CLI 已取锁但未传给 service → 当前 fail-closed | `cli.ts:329-333` |
| `CLI reindex` | 是 | CLI 锁 + 直接 `rebuildIndex` | `cli.ts:337-340` |
| `LocalMemoryStore.write/remove` | 公开导出但需内部 capability | 不直接持锁，服务层负责 | `write-authorization.ts`；`public_*` tests |
| `deletion.ts` 的 `stageDeletion`/`markIndexed`/`restoreStaged`/`purgeStaged` | 仅内部/测试 import | 无自身锁 | 生产仅 service 调用 |
| `rebuildIndex`/`ensureIndex` | 内部；`src/index.ts` 不导出 | 无自身锁 | `public_api_does_not_export_*` tests |

测试直接 import 内部函数不等于生产公开 API；1b 设计不得把测试 seam 当授权入口。

## 二、journal 格式审计结论

**结论：1b-0 不将 `deletion-journal.json` 改为 JSONL；保留单文件 JSON 数组，但升级为版本化对象。** 理由：

1. 当前所有受支持修改路径都在 `MemoryService` 的根锁内（`remove`/`recoverDeletions`/`init`）；`stageDeletion`/`markIndexed`/`restoreStaged`/`purgeStaged` 只能由这些路径调用。CLI 直接 `delete` 因锁未传入而 fail-closed，不存在并发绕过。
2. 单写者根锁使 append-only 的并发收益不成立；改 JSONL 会引入迁移、截断尾行、重复行、部分追加等新问题。
3. 现有 JSON 数组的严格重复校验（txid/memoryId）和原子替换已经适合“最多一个活跃删除事务”的 1b 契约。
4. 1b-3 只增加版本化 envelope（`format`/`format_version`/`agent_id`/`records`），保留 v1 数组读取兼容；迁移在首次受锁写入时原子完成。不得在本轮预先改格式。

需要补强的不是追加格式，而是：记录字段（agent_id、source sha256、tombstone hash、phase）、单活跃事务约束、以及 journal 与 index/marker/tombstone 的交叉验证。

## 三、已发现的实现缺口（登记，不在 1b-0 修复）

| ID | 缺口 | 影响 | 建议阶段 |
|---|---|---|---|
| A1 | CLI delete / init 未把根锁传入 serviceFrom | 两个命令 fail-closed，功能不可用 | 1b-1 前最小修复 |
| A2 | CLI `reindex` 直接调用内部 `rebuildIndex`，绕过 `MemoryService.reindex()` 的 `assertWriteLock`/`ensureRecovered` | 入口一致性缺陷；CLI 外层锁仍生效，不是无锁绕过 | 1b-1 改为 `service.reindex()` |
| A3 | journal 只有 `staged/indexed`，无 `prepared/quarantined/index_committed/cleanup_pending` 证据 | 无法唯一判定 index committed 窗口 | 1b-3 |
| A4 | index v1 无 `last_committed_transaction_id` | 无法证明删除已提交 | 1b-3 |
| A5 | 无 active marker、无 tombstone | 无删除历史，无防复活依据 | 1b-2/1b-3 |
| A6 | 删除/恢复直接 `renameSync`/`rmSync`，无完整 FsOps | 无法在真实子进程/故障注入下精确验证 | 1b-1 |
| A7 | 无目录 fsync 能力声明 | durable 语义不完整 | 1b-1 |
| A8 | 不扫描孤儿 quarantine | 无法报告潜在证据丢失 | 1b-5 |
| A9 | Backup/Export v2 tombstone 固定空 | 恢复后无法防复活 | 1b-2 |
| A10 | 无 partial read / doctor | 未结清事务期间只能 fail-closed | 1b-5/1b-6 |

## 四、测试证据映射

- 删除当前行为：`tests/deletion.test.ts` 8 条（stage/index/purge、恢复、身份变化）。
- 恢复 fail-closed：`tests/recovery-fail-closed.test.ts`、`tests/recovery-lock.test.ts` 9 条。
- 锁/授权：`tests/write-authorization.test.ts` 20 条、`tests/lock.test.ts`。
- 索引：`tests/indexer.test.ts` 12 条；`tests/recovery-lock.test.ts` 搜索不落盘。
- Backup/Export tombstone 空约束：`tests/backup-archive.test.ts`、`tests/backup-create.test.ts`、`tests/export-create.test.ts`。
- CLI delete/reindex 的现有测试：当前没有成功路径测试；这是 A1 未被 1a-7.6 发现的直接原因。
