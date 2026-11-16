# 1b FsOps 与故障注入契约 v1

**状态**：1b-0 冻结候选  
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
  // metadata / paths
  stat(path: string): BigIntStats;
  realpath(path: string): string;
  mkdir(path: string, mode: number): void;
  readdir(path: string): string[];

  // append-only tombstone
  openAppend(path: string): number;

  // durability
  fsyncDir(path: string): void;
  durability(): DurabilityCapabilities;

  // deterministic test checkpoint
  checkpoint(name: string): void;
}

interface DurabilityCapabilities {
  fileFsync: true;
  dirSync: 'supported' | 'unsupported';
  platform: 'win32' | 'linux' | 'darwin' | 'other';
}
```

- 生产实现直接委托 `node:fs`；`checkpoint` 为 no-op。
- `fsyncDir` 在平台不支持时抛 `ENOTSUP`/`EPERM`，由调用方捕获并读取 `durability()` 声明；**不得吞掉后当成成功**。
- `readdir` 返回排序后的名称，保证确定性；不返回 `Dirent`，因为安全路径检查必须用 `lstat`/`realpath` 再验证。
- `mkdir` 仅用于受控目录（quarantine/agent），必须配合 `ensureSafeSubdir`；不在 FsOps 内做路径解析策略。

## 三、删除/恢复的调用路径必须迁移

| 操作 | 当前 | 1b |
|---|---|---|
| journal 原子替换 | `writeFileAtomic` → `ops` | 保持，补 `fsyncDir(agentDir)` |
| journal 删除 | `rmSync`（deletion.ts:285） | `ops.unlink`，并补目录同步 |
| quarantine 创建 | `store.quarantineDirPath(true)` → `mkdirSync` | `ops.mkdir` + 安全路径复核 |
| rename 入/出 quarantine | `renameSync` | `ops.rename` + `fsyncDir`（按能力） |
| quarantine 清理 | `removeIfSameFile`（node fs） | `removeIfSameFile(..., ops)` |
| quarantine 扫描 | `readdirSync` | `ops.readdir` + 逐项 `lstat` |
| tombstone append | 无 | `ops.openAppend` + `ops.write` + `ops.fsync` + `ops.fsyncDir` |
| index 原子写 | `writeFileAtomic(..., store.fsOps)` | 同，补目录同步 |

**生产同路径**：`LocalMemoryStore` 持有的 `fsOps` 必须传给 `deletion.ts`/`indexer.ts`/`backup` 的删除相关路径；不得在删除模块内部默认 `nodeFsOps`。测试通过 `LocalMemoryStore({fsOps})` 注入，CLI 生产用 `nodeFsOps`。

## 四、故障注入契约

保留：

```ts
{ op: 'rename', at: 2, error: EIO }
```

新增可读的 crash checkpoint（按事务阶段命名，稳定不变）：

```text
deletion:journal-prepared
deletion:quarantine-renamed
deletion:index-written
deletion:journal-index-committed
deletion:tombstone-durable
deletion:journal-cleanup-pending
deletion:quarantine-purged
deletion:journal-removed
```

- 生产 `checkpoint` no-op。
- 测试用 `CrashFsOps` 包装真实 ops：当命中指定 checkpoint 时，在**该调用点之后**（调用方已经完成对应写入）执行 `process.kill(process.pid, 'SIGKILL')` 或 `process.exit(99)`；不得在写入前终止，否则窗口含义不对。
- checkpoint 必须在 durable 操作之后调用；例如 `deletion:index-written` 必须在 index `writeFileAtomic` 成功且读回验证后。
- 每个 checkpoint 只触发一次；未命中不产生副作用。
- 测试必须由真实子进程执行（`spawnSync(process.execPath, ...)`），父进程等待非零退出后重启恢复；不得在同进程直接调用 `recoverDeletions()` 冒充崩溃。

### 4.1 错误分类

| 错误 | 分类 | 契约 |
|---|---|---|
| EIO, ENOSPC, EACCES, EPERM, ELOOP, ENOTDIR | 中止 | 保留 journal 现场，不推进 phase；恢复按证据矩阵 |
| EBUSY, EAGAIN, EINTR | 可重试 | 仅对 rename/remove 有限重试（现有 `renameWithRetry` 语义）；不得无限重试 |
| fsync 失败 | 中止 | 该写入不算 durable；不得继续推进 |
| fsyncDir 失败（ENOTSUP/EPERM） | 能力限制 | 读 `durability()`；记录 `file_fsync_only`；不得谎报 dir_sync |
| 读回 hash/identity 不符 | 中止 | fail-closed，保留现场 |

### 4.2 每个失败必须证明的状态

测试需在操作前后检查：

- 原始卡字节/身份；
- journal 字节/JSON 内容；
- index 是否存在、txid/seq；
- tombstone 字节/行；
- quarantine 文件及身份；
- active marker；
- 不得出现 `.tmp`、重复记录、半写文件。

## 五、目录同步能力

- POSIX：`open(dir, O_RDONLY)` + `fsync(fd)` 通常可用；`fsyncDir` 返回 supported。
- Windows：打开目录/`fsync` 可能失败；`durability()` 返回 `dirSync: 'unsupported'`。
- 设计不要求 Windows 自动失败；要求**显式记录**：
  - journal 记录 `durability: "file_fsync_only"`；
  - Backup/Export v3 manifest ledger 记录 `durability`；
  - `memory doctor` 显示该限制；
  - 不得写“目录已同步”。
- 若未来平台能力探测可用，可在 1b-1 增加 `probeDirSync()` 缓存结果；探测本身不得写用户数据。

## 六、测试辅助

- `createFaultFsOps` 保留；新增 `createCrashFsOps` 与 `runChildScenario` 测试辅助，放在 `support/`，不得被 `node --test` 发现为测试文件。
- 计数器 `calls` 保持只读快照语义。
- 故障注入不得改变生产路径；生产 `nodeFsOps` 的 checkpoint 是 no-op，durability 由真实探测返回。

## 七、范围边界

本契约不实现：
- 真实分布式锁；
- 多写者事务；
- 文件系统快照；
- 网络文件系统语义；
- 完整 1b 删除状态机（由后续子阶段实现）。
