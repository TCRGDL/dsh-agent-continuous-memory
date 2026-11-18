# Stage 1b-1 交付：FsOps 扩展、故障注入与 CLI 锁入口修复

- **版本**：v1.0（2026-11-18）
- **依据**：`AgentMemory_STAGE1B_01_TASKBOOK_v1.0.md`、Stage 1b-0 冻结设计（review v0.6）
- **范围**：FsOpsV1b、目录同步能力、openAppend、clock/txid/nonce、checkpoint、删除路径注入、CLI init/delete/reindex 修复
- **未做**：journal v2、index v2、active marker、tombstone、W1–W6 恢复状态机、Backup/Export v3

## 一、实现内容

### 1.1 FsOpsV1b

`src/core/fsops.ts` 在保留原 `FsOps` 方法的同时新增：

- `stat`、`realpath`、`mkdir`、排序后的 `readdir`；
- `openAppend`；
- `fsyncDir`、`durability()`；
- `clock()`、`newTxid()`、`nonce()`；
- `checkpoint()`（生产 no-op）。

`nodeFsOps` 现在是 `FsOpsV1b`；`createFaultFsOps` 保留原有 `op + at`、1-based、每种 op 独立计数、默认 EIO 语义，并覆盖全部新方法。

共享账本上限 `TOMBSTONE_MAX_BYTES = 16 MiB`，由 `src/index.ts` 导出。

### 1.2 openAppend 安全检查

- 父目录必须 canonical（拒绝 symlink 组件）；可选 `rootReal` 参数校验不越界；
- 打开前 `lstat`：普通文件、`nlink === 1`；硬链接拒绝；
- 不存在时使用 `O_CREAT|O_EXCL`；存在时拒绝路径替换；
- 打开后 `fstat` 复核 dev/ino、普通文件、nlink、16 MiB 上限；
- `O_APPEND`，创建 mode 0600；
- 调用方写完后 `fsync`；`close()` 再核对路径 dev/ino，被替换则 `SecurityError`；
- 任一步失败 fail-closed。

### 1.3 目录同步能力

- `fsyncDir` 使用目录 fd + `fsync`。
- `durability()` 启动探测并缓存 `dirSync: supported|unsupported`、`platform`、`fileFsync`。
- `syncDirectory(ops, dir)` 返回 `dir_sync` 或 `file_fsync_only`；`file_fsync_only` 不被表述为完整目录持久性。
- 探测 supported 后操作阶段 EPERM/EIO 正常抛出，不降级。

### 1.4 删除/恢复路径注入

`src/storage/deletion.ts` 已迁移：

- journal 读写/删除走 `store.fsOps`；
- quarantine 创建/rename/恢复/purge 走 FsOps；
- `renameWithRetry` 使用 `store.fsOps`；
- `fileIdentity`/`lstatOrNull`/`removeIfSameFile` 使用 `store.fsOps`；
- `txid`/`stagedAt` 来自 `store.fsOps.newTxid/clock`；
- journal/index/purge 父目录同步按契约调用 `syncDirectory`。

`LocalMemoryStore.quarantineDirPath`、`remove`、`ensureSafeSubdir`、`indexer.writeIndex` 也已接入 `store.fsOps`。`ensureSafeSubdir` 新增可选 `FsOpsV1b` 参数，默认 `nodeFsOps`，不改变旧调用方。

### 1.5 故障注入与 crash harness

- 新增 `support/crash-fsops.ts`、`support/crash-child.ts`；
- `createCrashFsOps` 在指定 checkpoint 后真实终止子进程（POSIX SIGKILL，Windows exit 99）；
- `support/crash-child.ts` 通过真实 FsOps append 后崩溃，父进程验证行持久化；不带 checkpoint 时正常退出并可继续 append；
- 测试同时验证注入点在删除路径：`rename` 故障后原卡保留、quarantine 为空。

### 1.6 CLI 入口修复

- `CLI init`：`serviceFrom(args, false, lock)`，使用外层已获取的同一锁；
- `CLI delete`：同上；
- `CLI reindex`：改为 `service.reindex()`，不再直接 `rebuildIndex(service.store)`；
- 成功路径测试覆盖 init、delete、reindex。

## 二、测试

新增 `tests/fsops-v1b.test.ts`（11 条）：

`stat_realpath_mkdir_and_sorted_readdir`、`openAppend_appends_and_close_verifies_identity`、`openAppend_rejects_hardlink_and_oversized_ledger`、`openAppend_rejects_symlink_when_platform_allows`、`openAppend_rejects_path_replacement_before_close`、`durability_probe_is_cached`、`durability_supported_and_unsupported_are_distinct`、`fault_injection_counts_new_operations`、`clock_txid_nonce_can_be_injected`、`crash_harness_child_exits_and_line_survives`、`deletion_rename_is_injected_through_store_fsops`。

新增 `tests/cli-lock-fixes.test.ts`（3 条）：

`cli_init_uses_the_lock_it_acquired`、`cli_delete_passes_the_acquired_lock_to_the_service`、`cli_reindex_uses_the_locked_service_entry`。

### 实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5 / TS 5.9.3）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 446 / pass 436 / fail 0 / skipped 10
node --test                      tests 446 / pass 436 / fail 0 / skipped 10
```

跳过项：Windows 无法创建文件符号链接的 1 条新测试，加原有 9 条平台跳过；`openAppend` 硬链接、路径替换、账本上限在 Windows 实际执行。Linux 完整回归由复审环境执行，本机无 WSL，不伪报 Linux 结果。

## 三、限制与后续

1. 本阶段未实现 journal v2/index v2/marker/tombstone/恢复状态机；现有 `staged/indexed` 行为保留，仅底层操作路径已切换。
2. `file_fsync_only` 目前只作为 `syncDirectory` 返回值；1b-3 必须按 1b-0 C4 在进入 cleanup/complete 前阻止它。
3. 1b-0 N1（W3 先补 J=index_committed/seq，再固定 tombstone_at）和 N2（W5 + file_fsync_only 是矛盾现场）留给 1b-3/1b-4 实现与测试。
4. `openAppend` 的父目录 canonical 检查针对目录组件；root 越界检查仅在调用方传入 `rootReal` 时生效，tombstone 写入必须传 root。
5. 未改 Backup/Export v1/v2 行为，未实现 v3 Creator/Verifier。

## 四、变更文件

```text
src/core/fsops.ts             FsOpsV1b、nodeFsOps、openAppend/durability/clock/checkpoint、fault wrapper
src/core/fs-safe.ts           ensureSafeSubdir 接受 FsOpsV1b；syncDirectory
src/storage/deletion.ts       journal/quarantine/restore/purge 全部经 store.fsOps
src/storage/local-store.ts    fsOps 类型 V1b；quarantine/remove/root mkdir 接入
src/indexing/indexer.ts       index 写后目录同步
src/cli.ts                    init/delete/reindex 锁传递与 reindex 入口
src/index.ts                  导出 FsOpsV1b/DurabilityCapabilities/TOMBSTONE_MAX_BYTES
support/crash-fsops.ts        真实子进程 crash 注入
support/crash-child.ts        crash harness 子进程
tests/fsops-v1b.test.ts       新增 11 条
tests/cli-lock-fixes.test.ts  新增 3 条
scripts/run-tests.ts          注册新测试
```
