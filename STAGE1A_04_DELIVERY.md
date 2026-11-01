# 阶段 1a-4 交付：部分 FsOps 注入与故障注入基础设施

- **版本**：2026-11-01
- **依据**：复审 v0.2 §6 的建议顺序（先冻结接口与注入点，再逐步接入）
- **设计文档**：`STAGE1A_04_DESIGN.md`
- **范围**：接口、生产实现、故障注入、接入现有写入/读取路径；不含单写者锁、backup/export、完整 FsOps 覆盖

---

## 一、接口

`src/core/fsops.ts` 冻结 10 个同步操作：`lstat / openRead / openExclusive / fstat / write / fsync / close / readAll / rename / unlink`。

**这是"部分 FsOps 注入"**：目录创建、目录遍历、realpath、scan 与删除恢复路径**不在**接口内，仍直接调用 `node:fs`。

- `lstat`、`fstat` 返回 **BigIntStats**，沿用 1a-2 的精确身份语义；
- `write` 允许短写，`writeAll` 负责循环；
- 生产实现 `nodeFsOps` 直接委托 `node:fs`；
- 接入的方法：`writeExclusive`、`writeExclusiveUsing`、`writeFileAtomic`、`readFileVerified`、`removeIfSameFile`、`fileIdentity`、`lstatOrNull`、`renameWithRetry`（均可选 `ops`，默认 `nodeFsOps`）。

## 二、故障注入

```ts
const ops = createFaultFsOps(nodeFsOps, [{ op: 'rename', at: 1, error: ioError('...') }]);
```

- 按**每种操作各自的 1-based 调用序号**计数，故障只触发一次；
- 不同操作的计数互不影响（`lstat` 调用不会推进 `write` 的计数）；
- 注入的 `FsOps` 可直接传给 `MemoryService({ fsOps: ops })`。

注入点与预期行为见设计文档 §2 表格（打开、写、fsync、close、fstat、lstat、openRead、readAll、rename、unlink）。

## 三、接入范围

| 路径 | 接入 |
| --- | --- |
| `writeExclusive` / `writeExclusiveUsing` | 是 |
| `writeFileAtomic` | 是 |
| `indexer.writeIndex` / `indexer.loadIndex` | 是（显式传 `store.fsOps`） |
| `readFileVerified` | 是 |
| `removeIfSameFile` | 是 |
| `LocalMemoryStore.write/read` | 是（构造参数 `fsOps`） |
| `MemoryService` | 是（`options.fsOps` 透传） |
| `card-update.ts`、`deletion.ts` | 否，1b 统一接入 |
| 目录创建、realpath、scan | 否，本阶段不在接口内 |

## 四、顺带的行为变化

`writeExclusiveUsing` 在写完、关闭前调用 `fsync(fd)`：

- 仅表示**已向操作系统发出文件内容同步请求**，不构成物理持久性保证；
- 目录项仍未同步，1b 需要目录同步能力与崩溃恢复测试；
- 幂等归档的"零写入"路径不受影响（不触发写）。

## 五、测试（新增 8 条，合计 169）

- `fault_injection_fires_on_the_nth_call_only`
- `fault_plan_does_not_leak_between_operations`
- `write_file_atomic_cleans_temp_when_rename_fails`
- `write_exclusive_removes_owned_file_when_fsync_fails`
- `create_with_failing_open_leaves_no_card`（含"故障只触发一次，重试成功"）
- `production_fsops_round_trips_exclusive_write_and_verified_read`

既有 161 条测试全部保持通过；索引接线补正后总计 169 条。

### 实测（Windows 11 / Node 24.21.0，同一轮）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 169 / pass 166 / fail 0 / skipped 3
```

## 六、已知限制 / 留给后续

1. **不是完整 FsOps**：目录创建、realpath、scan 遍历、删除恢复路径仍走 `node:fs` 直调，1b 补齐。
2. **没有抗断电保证**：只做文件内容 fsync，未做目录 fsync；没有崩溃注入矩阵。
3. **单写者锁未实现**（1a-5）：多个进程同时写同一库仍不受支持。
4. **故障注入未用于恢复测试**：本轮只验证单点失败后的清理与传播，不验证"进程在任意调用边界被 kill 后恢复"。
5. `fsOps` 是可选注入点，不改变任何对外语义；省略时行为与 1a-3 完全一致（除新增 fsync）。

## 七、请重点检查

1. 接口是否足够窄——是否应该在 1a-4 就把目录操作也收进来，还是保持现状留到 1b。
2. `fsync` 放在 close 之前、rename 之前是否合理；是否应在 1a 阶段就补目录 fsync（可能显著影响 Windows 性能）。
3. 故障注入按"每操作独立计数"是否符合后续故障矩阵的需要。

## 八、复审决定与接线补正

1. **接口范围：批准最小接口**，目录操作留 1b；文档统一称"部分 FsOps 注入"。
2. **fsync 顺序批准**；本轮不加目录 fsync，Windows 不得把不支持的目录同步静默视为成功（1b 处理）。
3. **故障计数批准** `op + at`；1b 再加事务阶段命名检查点。

补正：`indexer.writeIndex()` / `loadIndex()` 现在显式传递 `store.fsOps`，服务级注入可覆盖 `index.json` 的替换与读取。新增：

- `create_with_failing_index_replace_rolls_back_the_card`（rename 第 1 次失败 → 卡片回滚、无 `.tmp`、无 `index.json`）；
- `index_read_failure_propagates_from_injected_open_read`（`openRead` 与 `readAll` 故障均从 `loadIndex()` 传播）。

`STAGE1A_PLAN.md` 已修正 1a-4 / 1a-5 的任务内容对调。