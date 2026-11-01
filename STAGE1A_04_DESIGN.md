# 阶段 1a-4：部分 FsOps 注入与故障注入基础设施

- **版本**：2026-11-01
- **前置**：1a-3 已按复审 v0.2 验收
- **范围**：冻结最小 `FsOps` 接口与故障注入点，接入现有写入/读取路径；不做完整多进程写支持、不做 WAL、不做 1b 恢复状态机

---

## 1. 接口（已冻结）

`src/core/fsops.ts`：

```ts
export interface FsOps {
  lstat(path: string): BigIntStats;
  openRead(path: string): number;
  openExclusive(path: string, mode: number): number;
  fstat(fd: number): BigIntStats;
  write(fd: number, buffer: Buffer, offset: number, length: number): number;
  fsync(fd: number): void;
  close(fd: number): void;
  readAll(fd: number): Buffer;
  rename(from: string, to: string): void;
  unlink(path: string): void;
}
```

约束：

1. 全部同步——与现有调用方式一致，本阶段不引入 async。
2. `lstat`/`fstat` 返回 **BigIntStats**：身份比较沿用 1a-2 的精确语义。
3. `write` 允许短写，调用方必须循环（`writeAll` 已如此）。
4. 生产实现 `nodeFsOps` 直接委托 `node:fs`。**并非所有文件系统调用都可注入**：只有 `writeExclusive` / `writeExclusiveUsing` / `writeFileAtomic` / `readFileVerified` / `removeIfSameFile` / `fileIdentity` / `lstatOrNull` / `renameWithRetry` 接受可选 `ops`，默认 `nodeFsOps`，现有调用点零改动。目录创建、realpath、scan 遍历、删除恢复路径不在本接口内。
5. 本阶段只覆盖写/读/替换/清理所需的操作，不包含目录遍历、realpath、mode 设置等（仍由现有函数直接处理）。

## 2. 故障注入点清单

| 注入点 | 失败时应当发生 |
| --- | --- |
| `openExclusive` | 抛错，调用方不认为文件已创建 |
| `write` | 抛错；`writeExclusiveUsing` 按身份删除自己的半成品 |
| `fsync` | 抛错；同上，文件不留在磁盘上 |
| `close` | 抛错被忽略（写结果已确定），不得覆盖原始错误 |
| `fstat` | 抛错 → 身份为 `null` → 后续清理不删未知文件 |
| `lstat` | 抛错向上传播（ENOENT 仅在 `lstatOrNull` 中转为 null） |
| `openRead` | 抛错向上传播，不读取未验证文件 |
| `readAll` | 抛错向上传播，不产生半份内容 |
| `rename` | 抛错；`writeFileAtomic` / `card-update` 删除临时文件，原文件不动 |
| `unlink` | 抛错被 `removeIfSameFile` 吞掉并返回 false（清理失败不等于删除成功） |

`createFaultFsOps(base, plans)` 的 `plans` 为 `{ op, at, error? }`，按**每种操作各自的调用序号**计数，故障只触发一次；不同操作的计数互不影响。

## 3. 本轮接入范围

| 路径 | 是否接入 |
| --- | --- |
| `writeExclusive` / `writeExclusiveUsing`（卡片创建、临时文件） | 是 |
| `writeFileAtomic`（index.json、journal、policy 等原子替换） | 是（经由默认 ops；调用方可显式传） |
| `readFileVerified`（卡片、索引、策略的安全读取） | 是 |
| `indexer.writeIndex` / `indexer.loadIndex` | 是（显式传 `store.fsOps`） |
| `removeIfSameFile`（清理自己的文件） | 是 |
| `LocalMemoryStore.write/read` | 是——`fsOps` 构造参数 |
| `MemoryService` | 是——`options.fsOps` 透传 |
| `card-update.ts`（归档替换） | 否，仍用默认 ops；1b 统一接入 |
| `deletion.ts`（隔离/恢复） | 否，仍用默认 ops；1b 统一接入 |
| 目录创建、realpath、scan 遍历 | 否，本阶段不在接口内 |

## 4. 顺带的行为变化

`writeExclusiveUsing` 在写完字节后、关闭前调用 `fsync(fd)`，顺序为 
`open → writeAll → fsync(file fd) → close → rename`。

这只表示**向操作系统发出文件内容同步请求**，不代表绝对物理持久性；目录项未同步。
1b 需要定义目录句柄同步的平台能力，Windows 上不得把不支持的目录同步静默当作成功。

## 5. 测试

`tests/fsops.test.ts`（6 条）：

- `fault_injection_fires_on_the_nth_call_only`
- `fault_plan_does_not_leak_between_operations`
- `write_file_atomic_cleans_temp_when_rename_fails`
- `write_exclusive_removes_owned_file_when_fsync_fails`
- `create_with_failing_open_leaves_no_card`
- `production_fsops_round_trips_exclusive_write_and_verified_read`

既有 161 条测试在接入 `fsOps` 默认参数后全部保持通过。

## 6. 本轮不做

- 不实现单写者锁（1a-5）。
- 不做 backup/export（1a-6）。
- 不做完整 FsOps 覆盖（目录、realpath、scan、删除恢复路径），不做故障注入矩阵驱动的恢复测试。
- 不声称抗断电：`fsync` 只覆盖文件内容，不含目录项。
- 不改变任何对外 API 语义；`fsOps` 是可选注入点。

## 7. 复审决定（已冻结）

1. **接口范围：保持最小接口。** 目录创建、realpath、目录遍历、scan 与删除恢复路径留到 1b；文档必须称为"部分 FsOps 注入"，不得声称整个记忆库的文件系统操作都可注入。
2. **fsync：保留当前顺序，本轮不加目录 fsync。** 仅声明"已对文件内容发出 fsync 请求"；目录项同步与平台能力检测留给 1b。
3. **故障计数：保留 `op + at`（每操作独立 1-based）。** 1b 再增加事务阶段级命名检查点或全局调用轨迹，用于精确模拟崩溃窗口，不替换当前机制。

## 8. 接线补正（复审发现）

`indexer.ts` 的 `writeIndex()` 与 `loadIndex()` 原先未传 `store.fsOps`，服务级注入无法覆盖 `index.json`。本轮已补：

    writeFileAtomic(dir, "index.json", json, store.fsOps);
    const text = readFileVerified(file, "index file", store.fsOps).toString("utf8");

新增测试：`create_with_failing_index_replace_rolls_back_the_card`（rename 注入 → 卡片回滚、无临时文件、无 `index.json`）与 `index_read_failure_propagates_from_injected_open_read`（`openRead` / `readAll` 故障从 `loadIndex()` 传播）。