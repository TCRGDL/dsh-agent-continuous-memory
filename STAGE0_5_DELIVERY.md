# 阶段 0.5 补充修正交付：journal 缺失判定与 indexed 恢复边界

- **范围**：删除日志读取、恢复判定、恢复报告、对应测试；未实现 FsOps、索引事务 ID、tombstone、锁、真实子进程崩溃、partial 视图
- **基线**：`main` @ `62f540b` → 本轮提交

---

## 一、journal 缺失判定：只认 ENOENT

新增 `fs-safe.lstatOrNull()`：

```ts
try { return lstatSync(path); }
catch (e) { if (e.code === 'ENOENT') return null; throw e; }
```

`readDeletionJournal()` 改用它——**只有确认 ENOENT 才返回 `[]`**；`EACCES/EIO/ENOTDIR` 等一律包装成 `JournalCorruptError`（`details` 带原始错误）。

同样的规则扩散到所有"这个文件在不在"的判断：

| 位置 | 改动 |
| --- | --- |
| `fileIdentity()` | 由"任何错误都返回 null"改为 ENOENT→null，其他错误抛出 |
| `ensureSafeSubdir()` | 逐级 `lstatOrNull`，访问失败不再被当成"目录不存在" |
| `ensureRootDir()` | 同上 |
| `recoverDeletions()` 的原卡/隔离卡存在性 | `lstatOrNull(...) !== null` |
| `stageDeletion()` 的隔离目标占用检查 | 同上 |
| `restoreStaged()` 的原路径占用检查 | 同上 |
| `writeDeletionJournal()` 的空日志清理 | 同上 |

**首次初始化不会被破坏**：新建 Agent 时目录确实不存在，`lstatOrNull` 返回 null，走创建分支；只有"存在但读不到"才报错。

---

## 二、indexed 恢复分支

| 磁盘状态 | 现在 |
| --- | --- |
| 原卡路径存在（隔离卡在或不在） | 保留隔离文件与 journal，`needsAttention`，**不 purge、不 clear** |
| 原卡路径不存在 + 隔离卡存在且身份匹配 | 继续清理（`purged`） |
| 原卡路径不存在 + 隔离卡不存在 | 记录过期，`cleared` |

新增两条测试：

- `indexed_deletion_with_reappeared_original_blocks_recovery`
- `indexed_deletion_with_missing_quarantine_and_original_present_keeps_journal`

两条都断言：不 purge、journal 保留、后续 `list()` 抛 `RecoveryIncompleteError`。

---

## 三、journal 整体校验

在逐条校验之后增加两道整份校验：

- 重复 `txid` → 拒绝
- 重复 `memoryId` → 拒绝

理由：两条记录指向同一事务或同一张卡时，"先处理哪条"没有正确答案，而猜测正是本模块拒绝做的事。测试 `duplicate transaction records are rejected wholesale` 覆盖两种重复。

---

## 四、测试夹具不再依赖 inode 分配策略

原来用"删除后立即重建文件"制造身份替换，在 Linux 上可能复用刚释放的 inode，导致 `dev+ino` 看起来相同。现在统一改为：

```ts
const parked = `${file}.parked`;
renameSync(file, parked);       // 旧 inode 仍被占用
writeFileSync(file, 'new');     // 新文件必然拿到不同身份
```

修改的用例：

- `tests/deletion.test.ts` → `recovery refuses to purge a quarantined file whose identity changed`
- `tests/recovery-fail-closed.test.ts` → `mismatched_original_file_is_never_overwritten`、`recovery_attention_is_reported_by_init`、`ordinary_cli_operation_does_not_bypass_pending_recovery`
- `tests/write-safety.test.ts` → `reports a partial commit when the file was replaced`

没有放宽任何断言，身份检查原样保留。

---

## 五、过程中发现并修掉的真实缺陷

严格校验上线后，`remove()` 在 Windows 上**每次都失败**，报 "deletion journal could not be updated"。根因：

- 本机 NTFS 的 `ino` 是 `29273397578691620`，超过 `Number.MAX_SAFE_INTEGER`
- 我最初用 `Number.isSafeInteger` 校验 `dev/ino`，于是自己写出的合法记录被自己判为非法

修复：改为"有限、非负、整数"（`Number.isInteger` 而不是 `isSafeInteger`），并注明 Windows 文件 ID 可能超出安全整数范围、比较时始终用同一批数值而不是字符串重解析。

另加一个稳定性修正：`writeFileAtomic` 的 `rename` 在 Windows 上偶尔被 AV/索引器短暂占用（`EPERM/EBUSY/EAGAIN`），现在做最多 6 次、10–60 ms 退避的重试；其他错误照旧直接抛出并清理临时文件。

---

## 六、`ordinary_cli_operation_does_not_bypass_pending_recovery` 现在真的启动 CLI

原用例只调用 `MemoryService.create()`，名不副实。现在用 `spawnSync(process.execPath, ['src/cli.ts', 'list', ...])` 启动子进程，断言：

- 退出码 1
- stderr 含 `RECOVERY_INCOMPLETE` 与该记忆 ID

无法 spawn 的环境会 `t.skip` 并给出原因，不伪装通过。

---

## 七、测试与类型检查（同一轮，目标 Windows）

```
os: Windows 11 (win32 x64)
node: v24.21.0
pnpm: 11.28.5
tsc: 5.9.3
AGENT_MEMORY_ROOT=<temp-dir>（真实记忆库未被触碰）

pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 105 / pass 102 / fail 0 / skipped 3 / exit=0
```

连续 4 次运行结果一致（均为 105/102/0/3），排除之前的偶发失败。

跳过项（3，均为平台能力）：

- `memory directories and files are owner-only on POSIX` — Windows 无 mode 语义
- `the policy file is owner-only on POSIX` — 同上
- `refuses a file link to a memory file` — Windows 创建文件符号链接需管理员权限

---

## 八、仍未解决（留到阶段 1b）

1. 恢复测试仍是进程内构造 journal，**没有真实子进程终止**。
2. **孤儿隔离文件**仍不诊断（恢复只遍历 journal）；将来由 `memory doctor` 负责，不能永久不可见。
3. 没有 `last_committed_transaction_id`、tombstone、活跃事务标记，所以"索引已提交、状态未落盘"继续按未提交保守处理。
4. journal 单文件读改写，同 Agent 并发删除会互相覆盖；无单写者锁。
5. partial 只读视图未实现；journal 损坏时读写都失败（刻意 fail-closed）。
6. `dev/ino` 超出安全整数时只能做"同一进程内一致比较"，不能跨序列化精确重建；跨平台迁移不应依赖 inode。

---

## 九、改动文件

| 文件 | 改动 |
| --- | --- |
| `src/core/fs-safe.ts` | 新增 `lstatOrNull`；`fileIdentity`/`ensureSafeSubdir`/`ensureRootDir` 改用错误码判定；`renameWithRetry` |
| `src/storage/deletion.ts` | ENOENT-only 读取；重复记录拒绝；indexed 分支检查原卡；`dev/ino` 校验放宽到非安全整数；全部存在性判断改用 `lstatOrNull` |
| `src/core/memory-service.ts` | 诊断接口注释明确为逃生通道；失败信息带原始错误 |
| `tests/recovery-fail-closed.test.ts` | 重写：10 条用例（含 2 条 indexed 冲突、1 条重复记录、1 条真实 CLI 子进程） |
| `tests/deletion.test.ts`、`tests/write-safety.test.ts` | 身份替换夹具改为"先 rename 保留旧 inode" |
| `docs/pnpm-verify.txt` | 追加本轮 CURRENT 区块，历史区块保留 |

---

## 十、给复审的结论

阶段 0.5 的两项缺口（journal 缺失判定、indexed 原卡冲突）已按建议修复，并补上重复记录校验与测试夹具稳定性。仍然只有保守恢复：不猜测、不重建索引掩盖冲突、不因可用性放宽 fail-closed。
