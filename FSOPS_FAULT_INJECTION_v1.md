# 1b FsOps 与故障注入契约 v1（rev2）

**状态**：1b-0 冻结候选，修订 B2/IV 项  
**原则**：生产和测试走同一条 FsOps 调用路径；故障注入不是 monkey-patch；不支持的平台能力必须显式声明。

## 一、现有能力（1a-7 基线）

`src/core/fsops.ts`：

```ts
interface FsOps {
  lstat(path): BigIntStats;
  openRead(path): number;
  openExclusive(path, mode): number;
  fstat(fd): BigIntStats;
  write(fd, buffer, offset, length): number;
  fsync(fd): void;
  close(fd): void;
  readAll(fd): Buffer;
  rename(from, to): void;
  unlink(path): void;
}
```

`createFaultFsOps(base, plans)` 使用 `op + at` 1-based 计数，每种 op 独立计数；错误默认 EIO。该语义必须保留。

## 二、1b 目标接口

```ts
interface FsOpsV1b extends FsOps {
  stat(path: string): BigIntStats;
  realpath(path: string): string;
  mkdir(path: string, mode: number): void;
  readdir(path: string): string[];
  openAppend(path: string, rootReal: string): number;
  fsyncDir(path: string): void;
  durability(): DurabilityCapabilities;
  clock(): Date;
  newTxid(now: Date): string;
  nonce(): string;
  checkpoint(name: string): void;
}

interface DurabilityCapabilities {
  fileFsync: true;
  dirSync: 'supported' | 'unsupported';
  platform: 'win32' | 'linux' | 'darwin' | 'other';
}
```

- 生产实现委托 `node:fs`；`checkpoint` no-op。
- `clock/newTxid/nonce` 是注入点：生产使用系统时钟/`crypto.randomBytes`；测试固定时间和随机源，以稳定验证 canonical UTC、txid 格式和唯一性。生产时间/随机逻辑集中在 FsOps 或事务依赖对象，不散落在 deletion.ts。
- `readdir` 返回排序名称；路径安全检查仍用 `lstat/realpath` 复核。
- `mkdir` 仅用于受控目录（quarantine/agent），调用方先 `ensureSafeSubdir`。

## 三、删除/恢复的调用路径必须迁移

| 操作 | 当前 | 1b |
|---|---|---|
| journal 原子替换 | `writeFileAtomic` → `ops` | 保持，补 `fsyncDir(agentDir)` |
| journal 删除 | `rmSync`（deletion.ts:285） | `ops.unlink`，补目录同步 |
| quarantine 创建 | `store.quarantineDirPath(true)` → `mkdirSync` | `ops.mkdir` + 安全路径复核 |
| rename 入/出 quarantine | `renameSync` | `ops.rename` + `fsyncDir`（按能力） |
| quarantine 清理 | `removeIfSameFile`（node fs） | `removeIfSameFile(..., ops)` |
| quarantine 扫描 | `readdirSync` | `ops.readdir` + 逐项 `lstat` |
| tombstone append | 无 | `ops.openAppend` + `write` + `fsync` + `fsyncDir` |
| index 原子写 | `writeFileAtomic(..., store.fsOps)` | 同，补目录同步 |

**生产同路径**：`LocalMemoryStore.fsOps` 必须传给 deletion/indexer/backup 的删除相关路径；不得在删除模块内部默认 `nodeFsOps`。测试通过 `LocalMemoryStore({fsOps})` 注入，CLI 生产用 `nodeFsOps`。

## 四、故障注入契约

保留：

```ts
{ op: 'rename', at: 2, error: EIO }
```

新增按事务阶段命名的 crash checkpoint（稳定名称）：

```text
deletion:journal-prepared
deletion:quarantine-renamed
deletion:journal-quarantined
deletion:marker-quarantined
deletion:index-written
deletion:journal-index-committed
deletion:marker-index-committed
deletion:tombstone-time-fixed
deletion:tombstone-durable
deletion:journal-cleanup-pending
deletion:marker-cleanup-pending
deletion:original-restored
deletion:quarantine-purged
deletion:marker-removed
deletion:journal-removed
```

- 生产 `checkpoint` no-op。
- 测试用 `CrashFsOps`：命中 checkpoint 后，在调用点之后 `process.kill(pid,'SIGKILL')` 或 `process.exit(99)`；不得在写入前终止。
- checkpoint 必须在对应 durable 操作之后调用；每个 checkpoint 只触发一次。
- 必须由真实子进程执行（`spawnSync(process.execPath, ...)`），父进程等待非零退出后重启恢复；不得同进程直接调用 `recoverDeletions()` 冒充崩溃。
- journal/marker 之间的每个边界都有 checkpoint，覆盖“J 已推进、M 仍落后”的合法窗口。

### 4.1 错误分类

| 错误 | 分类 | 契约 |
|---|---|---|
| EIO, ENOSPC, EACCES, EPERM, ELOOP, ENOTDIR | 中止 | 保留 journal 现场，不推进 phase |
| EBUSY, EAGAIN, EINTR | 可重试 | 仅 rename/remove 有限重试；不得无限 |
| fsync 失败 | 中止 | 该写入不算 durable；不继续推进 |
| fsyncDir ENOTSUP/EPERM 且启动探测 unsupported | 能力限制 | 记录 `file_fsync_only`；不谎报 dir_sync |
| fsyncDir EPERM/EIO 且探测 supported | 中止 | fail-closed；不得降级 |
| 读回 hash/identity 不符 | 中止 | 保留现场 |

### 4.2 每个失败必须证明的状态

操作前后检查：

- 原始卡字节/身份；
- journal 字节/JSON；
- index 是否存在、txid/seq；
- tombstone 字节/行；
- quarantine 文件及身份；
- active marker；
- 不得出现 `.tmp`、重复记录、半写文件。

## 五、目录同步能力

- POSIX：`open(dir, O_RDONLY)` + `fsync` 通常可用；`durability()` 返回 supported。
- Windows：目录打开/`fsync` 可能失败；返回 `dirSync: 'unsupported'`。
- 不支持时不自动失败，但必须显式：
  - journal 记录 `durability: "file_fsync_only"`；
  - Backup/Export v3 manifest 记录 `ledger_durability`（源账本等级）；
  - `memory doctor` 显示；
  - 不得写“目录已同步”。
- 启动探测结果缓存；不得仅凭一次操作 EPERM 静默降级。

## 六、append 安全

`openAppend(path, rootReal)` 必须（`rootReal` 为必需参数）：

1. 路径经 `ensureSafeSubdir` 解析，拒绝 symlink/junction/越界；
2. 打开前 `lstat` 确认为普通文件且 `nlink === 1`（拒绝硬链接）；不存在时用 `openExclusive` 创建后关闭再 append（或 O_CREAT|O_EXCL|O_APPEND）；
3. 打开后 `fstat` 与打开前 dev/ino 一致；
4. 使用 `O_APPEND`，mode 0600；
5. 关闭前 `fsync`；关闭后再次 `lstat` 确认 dev/ino 未变；
6. 任何一步不符 fail-closed，不写入。

tombstone 账本最大 **16 MiB**；Backup/Export/doctor 共用同一常量；append 前检查上限，超限 fail-closed。

## 七、测试辅助

- 保留 `createFaultFsOps`；新增 `createCrashFsOps`、`runChildScenario`，放 `support/`，不得被 `node --test` 发现为测试文件。
- 计数器 `calls` 保持只读快照语义。
- 故障注入不改变生产路径；生产 `nodeFsOps` 的 checkpoint 是 no-op，durability 为真实探测。

## 八、范围边界

不实现：真实分布式锁、多写者事务、文件系统快照、网络文件系统语义、完整 1b 状态机（后续子阶段实现）。

## 九、父目录同步集合（C5）

| 操作 | 必须同步的父目录 |
|---|---|
| 创建/替换 journal | `agents/<agent>/` |
| 创建/更新 active marker | `agents/<agent>/` |
| 创建/重建 index | `agents/<agent>/` |
| rename O → Q | `agents/<agent>/memories/` 与 `agents/<agent>/quarantine/` |
| rename Q → O（恢复） | `quarantine/` 与 `memories/` |
| purge Q | `quarantine/` |
| 删除 journal/marker | `agents/<agent>/` |
| 首次创建 tombstone | root（`<memory_root>/`） |
| append tombstone | root（`<memory_root>/`） |
| Backup/Export 输出文件 | 输出目录（归档发布方负责） |

- 任何 rename 必须对源/目标父目录都尝试同步；只同步一个不算完整。
- 平台 `dirSync=unsupported` 时按 C4 规则：不得进入 cleanup/complete；不得将“文件 fsync”写成“目录已同步”。
- 目录同步失败（supported 平台）→ 中止，不推进 phase。
