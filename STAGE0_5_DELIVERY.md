# 阶段 0.5 交付（当前有效版本：修订 4）

- **版本**：修订 4 ／ 2026-10-28。本文是唯一有效的交付说明；修订 1–3 的内容已并入此处，旧数字见文末附录 A（**已失效，不得引用**）。
- **范围**：删除日志读取、恢复判定、文件身份精度、恢复报告、对应测试。未实现 FsOps、单写者锁、tombstone、索引事务 ID、真实子进程崩溃、partial 只读视图。

---

## 一、本轮（修订 4）改动

### 1.1 `readFileVerified()` 使用精确 BigInt 统计

`src/core/fs-safe.ts`：

```ts
const before = lstatSync(path, { bigint: true });
...
const after = fstatSync(fd, { bigint: true });
if (after.ino !== before.ino || after.dev !== before.dev ||
    after.size !== before.size || after.nlink > 1n) { throw ... }
```

- `dev`、`ino`、`size` 全部以 BigInt 精确比较；`nlink` 用 `> 1n` 判断。
- 符号链接、非普通文件、硬链接、打开后身份或大小变化的防护全部保留。
- 之前用 number 统计时，超过 2^53 的 ID 在 `stat` 转 number 的那一刻就已经舍入，两个不同文件可能被判为同一个。

### 1.2 journal 身份字段规范

| 项 | 规定 |
| --- | --- |
| 类型 | JSON 字符串（不是 number） |
| 格式 | `^(0\|[1-9][0-9]*)$` —— 只允许十进制数字，无正负号、无指数、无空白、无前导零 |
| 取值范围 | `0 … 18446744073709551615`（2^64−1，即 unsigned 64-bit） |
| 写入 | `record.dev.toString(10)` / `record.ino.toString(10)` |
| 读取 | 正则校验 → `BigInt(value)` → 范围校验 |

拒绝示例：`"007"`、`"+7"`、`" 7"`、`"7 "`、`"0x10"`、`"1e3"`、`""`、`"18446744073709551616"`。

**旧格式兼容策略**：

| 旧字段 | 处理 |
| --- | --- |
| number 且安全整数、非负 | 精确转 BigInt（无损失） |
| number 但超出安全整数 | 拒绝整份 journal —— 精度已丢失，无法恢复 |
| 非规范字符串 | 拒绝 |

不会把已经舍入的 double 转成字符串再声称"恢复精度"。

---

## 二、此前修订（仍有效，已并入本文）

1. journal 缺失判定只认 `ENOENT`（`lstatOrNull`），`EACCES/EIO/ENOTDIR` 一律报错。
2. `indexed` 阶段若原卡路径重新出现，保留隔离文件与 journal，报 `needsAttention`，不 purge、不 clear。
3. 重复 `txid` / 重复 `memoryId` 拒绝整份 journal。
4. `markIndexed(store, txid, memoryId)` 必须恰好命中一条 `staged` 记录，否则 `IntegrityError`，调用方不继续 purge。
5. 每个公共操作先跑恢复；未解决抛 `RecoveryIncompleteError`；`init()` 返回报告。
6. 审查包扫描标签 `clean` → `no_pattern_match`。
7. 测试夹具先 rename 保留旧 inode 再创建替代文件；CLI 恢复测试真正 `spawnSync`。

---

## 三、测试

本轮新增：

- `reads a multi-megabyte file byte for byte`
- `rejects a file that gained a hard link, then accepts it again`
- `file identity is exact bigint, not a rounded number`
- `journal_identity_rejects_non_canonical_decimal`
- `journal_identity_rejects_out_of_range`

沿用（均为上轮新增）：`mark_indexed_requires_existing_transaction`、`mark_indexed_rejects_unexpected_phase`、`index_committed_without_journal_record_does_not_purge`、`identity_above_safe_integer_round_trips_exactly`、`distinct_large_identities_are_not_merged`、`legacy_numeric_identity_that_lost_precision_is_rejected`。

### 实测（Windows 11 / Node 24.21.0，同一轮）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 116 / pass 113 / fail 0 / skipped 3
```

跳过项（3，平台能力）：POSIX 模式位 ×2、文件符号链接（Windows 需管理员）。

---

## 四、仍未解决（阶段 1b）

1. 真实子进程崩溃测试（当前为进程内构造 journal）。
2. 孤儿隔离文件诊断（恢复只遍历 journal）。
3. 索引事务 ID、tombstone、活跃事务标记 —— "索引已提交、状态未落盘"仍按未提交保守处理。
4. 单写者锁；journal 单文件读改写，多进程并发写会互相覆盖。
5. partial 只读视图；journal 损坏或恢复未解决时读写都失败（刻意 fail-closed）。
6. `dev/ino` 只在本机同一文件系统内可比，不可移植到备份或另一台机器。

---

## 五、改动文件

| 文件 | 改动 |
| --- | --- |
| `src/core/fs-safe.ts` | `readFileVerified` 改用 BigInt 统计；`lstatOrNull`；`renameWithRetry` |
| `src/storage/deletion.ts` | BigInt 身份、规范十进制字符串、范围校验、重复拒绝、`indexed` 原卡冲突、严格 `markIndexed` |
| `src/core/memory-service.ts` | 恢复闸门、`init()` 返回报告、诊断逃生通道说明 |
| `src/cli.ts` | 恢复摘要输出、错误 `details` 打印 |
| `tests/*` | 见第三节 |
| `docs/pnpm-verify.txt` | 历史批次 + 当前批次 |

---

## 附录 A：历史版本（已失效，仅存档）

| 版本 | 当时的做法 | 为什么失效 |
| --- | --- | --- |
| 修订 1–2 | `FileIdentity` 用 number `dev/ino`，`dev/ino` 以 JSON number 持久化 | Windows 文件 ID 超过 2^53，身份比较会舍入；两个文件可能被判为同一个 |
| 修订 1 | 测试结果 102 项 / 99 通过 / 3 跳过 | 已被本轮取代 |
| 修订 2 | 测试结果 105 项 / 102 通过 / 3 跳过 | 已被本轮取代 |
| 修订 3 | 测试结果 111 项 / 108 通过 / 3 跳过（v0.3 复审对象） | 已被本轮取代 |
| 修订 3 | journal 身份为"十进制字符串"，但校验只要求 `^\d+$` | 允许 `007`、前导零等非规范形式，且未做 2^64 范围校验 |

历史批次日志仍保留在 `docs/pnpm-verify.txt` 中，标注为 HISTORICAL；当前基线以该文件末尾 `CURRENT` 区块为准。
