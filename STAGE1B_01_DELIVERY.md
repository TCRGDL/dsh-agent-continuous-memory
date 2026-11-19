# Stage 1b-1 交付：FsOps 扩展、故障注入与 CLI 锁入口修复

- **版本**：v1.2（2026-11-19，响应 1b-1 复审 v0.2 B1–B2/N1）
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

### 1.2 openAppend 安全检查（复审 B3）

- `rootReal` 为**必需参数**；缺失时直接 `SecurityError`，不能把根边界变成可选项。
- 父目录必须 canonical（拒绝 symlink 组件），并校验目标位于 `rootReal` 内。
- 打开前 `lstat`：普通文件、`nlink === 1`；硬链接、symlink 拒绝。
- 不存在时使用 `O_CREAT|O_EXCL`；存在时拒绝路径替换。
- 打开后 `fstat` 复核 dev/ino、普通文件、nlink、16 MiB 上限。
- POSIX 下既有文件 mode 必须为 `0600`，否则 fail-closed；新建文件 mode 0600。Windows 使用 ACL，POSIX mode 检查跳过并说明。
- `O_APPEND`，创建 mode 0600；调用方写完后 `fsync`。
- `close()` 用 `lstat` 复核最终文件：普通单链接、dev/ino 未变；同时保存并复核 `rootReal`/`parentReal`，父目录被移动、替换为 symlink/junction 或越出 root 时拒绝。

### 1.3 目录同步能力

- `fsyncDir` 使用目录 fd + `fsync`。
- `durability()` 启动时探测并缓存 `dirSync: supported|unsupported`、`platform`、`fileFsync`。
- `syncDirectory(ops, dir)` 返回 `dir_sync` 或 `file_fsync_only`。
- 探测 supported 后操作阶段 EPERM/EIO 正常抛出，不降级。

### 1.4 删除/恢复路径注入与 durability gate（复审 B1）

`src/storage/deletion.ts` 已迁移：

- journal 读写/删除走 `store.fsOps`；
- quarantine 创建/rename/恢复/purge 走 FsOps；
- `renameWithRetry` 使用 `store.fsOps`；
- `fileIdentity`/`lstatOrNull`/`removeIfSameFile` 使用 `store.fsOps`；
- `txid`/`stagedAt` 来自 `store.fsOps.newTxid/clock`；
- journal/index/purge 父目录同步使用 `requireDirSync`，`file_fsync_only` 直接抛 `DurabilityLimitedError`，不再丢弃返回值。
- **O→Q rename 成功后的 fsyncDir 失败保留 Journal**：rename 与同步失败分开处理；只有证明 rename 未发生（Q 不存在）才删除 journal；已 rename 则保留记录并抛 `RecoveryIncompleteError`，恢复可依据 Q/J 还原 O。

新增 `DurabilityLimitedError`（`DURABILITY_LIMITED`）：

- `MemoryService.remove` 在进入 stage 前检查 `dirSync`；unsupported 时原卡、journal、quarantine、index 全部不动。
- `stageDeletion` 直接调用同样拒绝。
- 存在 pending journal 时 `recoverDeletions` 在 unsupported 下拒绝任何恢复/清理，证据保留。
- `purgeStaged` 在 unsupported 下拒绝 purge。
- 1b-1 的过渡策略：**不支持目录同步的平台不能完成删除/恢复，也不得清空证据**；后续 1b-3/1b-4 再实现 marker/tombstone 的受限等待流程（1b-0 C4）。

### 1.5 扫描与 memories 子目录贯通（复审 B2）

- `LocalMemoryStore.layout` 的 `memories/` 子目录 `ensureSafeSubdir` 传入 `this.fsOps`。
- `scanMemories(memoriesDir, agentId, read?, ops?)`：目录枚举用 `ops.readdir`，默认读取用 `readFileVerified(..., ops)`。
- `LocalMemoryStore.scan`、`indexing/rebuild-internal` 传入 `store.fsOps`。
- 删除前 `assertStoreHealthy()` 与 index rebuild 使用同一注入路径；readdir/openRead 故障会让删除在移动卡片前中止。

### 1.6 故障注入与 crash harness

- 新增 `support/crash-fsops.ts`、`support/crash-child.ts`；
- `createCrashFsOps` 在指定 checkpoint 后真实终止子进程（POSIX SIGKILL，Windows exit 99）；
- `support/crash-child.ts` 通过真实 FsOps append 后崩溃，父进程验证行持久化；不带 checkpoint 时正常退出并可继续 append；
- 测试验证删除路径注入：`rename` 故障后原卡保留、quarantine 为空；`readdir`/`openRead` 故障时删除在 stage 前中止。

### 1.7 CLI 入口修复

- `CLI init`：`serviceFrom(args, false, lock)`，使用外层已获取的同一锁；
- `CLI delete`：同上；
- `CLI reindex`：改为 `service.reindex()`，不再直接 `rebuildIndex(service.store)`。

## 二、测试

新增/扩充：

- `tests/fsops-v1b.test.ts`（22 条）：openAppend root/symlink/hardlink/路径替换/0600/16 MiB/close 复核、durability、故障计数、clock/txid/nonce、crash harness、删除和扫描注入、unsupported gate。
- `tests/cli-lock-fixes.test.ts`（8 条）：init/delete/reindex 成功、锁冲突、失败后释放锁、pending recovery。
- `tests/recovery-lock.test.ts` 使用 `testFsOps` 验证 supported 恢复路径；unsupported 路径在 fsops-v1b 中单独测试。

### 实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5 / TS 5.9.3）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 462 / pass 449 / fail 0 / skipped 13
pnpm test:single                 tests 462 / pass 449 / fail 0 / skipped 13
```

跳过项（13）：10 条为 Windows 无法创建文件/目录符号链接或重命名打开目录（含 openAppend symlink、close symlink swap、父目录 swap、既有符号链接测试），3 条为 Windows 上 POSIX mode/ACL 差异（含既有 0600 模式检查）。`openAppend` 硬链接、普通文件替换、16 MiB、crash 子进程在 Windows 实际执行；Linux 由复审环境执行。

## 三、限制与后续

1. 本阶段未实现 journal v2/index v2/marker/tombstone/恢复状态机；现有 `staged/indexed` 行为保留，仅底层操作路径已切换。
2. Windows `dirSync=unsupported` 下删除/恢复一律 fail-closed，原卡与证据保留；这是 1b-3 前的过渡行为，不是完整删除事务。
3. `file_fsync_only` 在删除路径不可继续；后续 1b-3 必须按 1b-0 C4 实现在 `index_committed + Q` 处等待，而不是 purge。
4. 1b-0 N1（W3 先补 J=index_committed/seq，再固定 tombstone_at）和 N2（W5 + file_fsync_only 是矛盾现场）留给 1b-3/1b-4。
5. `openAppend` 已强制 root；1b-3 Tombstone writer 仍必须在追加前检查 `current_size + line_bytes <= 16 MiB`。
6. 未改 Backup/Export v1/v2 行为，未实现 v3 Creator/Verifier。

## 四、变更文件

```text
src/core/fsops.ts             FsOpsV1b、nodeFsOps、openAppend/durability/clock/checkpoint、fault wrapper、父目录 close 复核
src/core/fs-safe.ts           ensureSafeSubdir 接受 FsOpsV1b；syncDirectory
src/core/errors.ts            DurabilityLimitedError
src/core/memory-service.ts    删除前 durability gate
src/storage/deletion.ts       journal/quarantine/restore/purge 全部经 store.fsOps；requireDirSync；unsupported 拒绝；rename 与同步失败分离
src/storage/local-store.ts    fsOps 类型 V1b；memories/quarantine/remove/root mkdir 接入
src/storage/scan.ts           readdir/readFileVerified 经 FsOps
src/indexing/indexer.ts       index 写后目录同步
src/indexing/rebuild-internal.ts  scan 传 store.fsOps
src/cli.ts                    init/delete/reindex 锁传递与 reindex 入口
src/index.ts                  导出 FsOpsV1b/DurabilityCapabilities/TOMBSTONE_MAX_BYTES/DurabilityLimitedError
support/crash-fsops.ts        真实子进程 crash 注入
support/crash-child.ts        crash harness 子进程
support/test-fsops.ts         测试用 supported durability 能力
support/service-fixture.ts    默认注入 testFsOps
tests/fsops-v1b.test.ts       22 条
tests/cli-lock-fixes.test.ts  8 条
tests/recovery-lock.test.ts   supported 恢复路径使用 testFsOps
scripts/run-tests.ts          注册新测试
```
