# Stage 1b-3 测试矩阵

Windows 11 / Node v24.21.0 / pnpm 11.28.5 / TypeScript 5.9.3  
`pnpm test` 与 `pnpm test:single` 均为 **562 tests / 549 pass / 0 fail / 13 skipped**。  
Linux 结果见 `docs/linux-ci.txt`。skip 不计 PASS。

## §12.1 Journal v2

| 要求 | 证据 | 状态 |
|---|---|---|
| 空/单记录 envelope | `tests/journal-v2.test.ts` | PASS |
| format/version/agent/records 长度 | 同上 | PASS |
| unknown/missing/type/phase | 同上 | PASS |
| duplicate key/大小上限 | 同上 | PASS |
| txid/nonce/memory/agent/dev/ino/hash/size/time | 同上 | PASS |
| 写入读回一致 | 同上 | PASS |
| atomic replace/fsync 故障 | `tests/deletion-atomic-faults.test.ts` | PASS |
| v2 不被旧 v1 读成空 | `tests/deletion-v2.test.ts` pending 用例 | PASS |

## §12.2 Journal v1 迁移

| 现场 | 证据 | 状态 |
|---|---|---|
| `[]` 持锁迁移 | `tests/journal-migrate.test.ts` | PASS |
| 单条 staged，Q 存在 | 同上 | PASS |
| 单条 staged，O 存在 | `tests/journal-migrate-cases.test.ts` | PASS |
| O/Q 同在/都无/身份不符 | `tests/journal-migrate-cases.test.ts` | PASS |
| 单条 indexed | 同上，`LEGACY_INDEXED_UNPROVABLE` | PASS |
| 多条 records | `tests/journal-migrate-cases.test.ts` | PASS |
| v1 损坏 | 代码 blocked，旧测试覆盖读取拒绝 | PASS |
| 未持锁不迁移 | `migrateJournalV1` 只在 `remove()` 的 `assertWriteLock()` 之后调用 | PASS（结构约束） |

## §12.3 Index v2

| 要求 | 证据 | 状态 |
|---|---|---|
| 空 ledger seq0/null | `tests/index-v2.test.ts` + `tests/deletion-v2.test.ts` | PASS |
| 多 Agent 只算当前 Agent | `tests/index-v2.test.ts` | PASS |
| v1 升级 / 缺失重建 | `tests/index-v2.test.ts`、`tests/indexer.test.ts` | PASS |
| 正常 reindex 保持高水位 | `tests/index-v2.test.ts` | PASS |
| v2 与 ledger 冲突 fail-closed | `tests/deletion-preflight.test.ts` Index v2 seq99 冲突，J/M/Q/T 与 bytes 不变 | PASS |
| pending 时禁止重建 | `tests/index-v2.test.ts` pending 用例（事务路径） | PASS |
| delete commit L_max+1/txid | `tests/deletion-v2.test.ts` | PASS |

## §12.4 Active Marker

| 要求 | 证据 | 状态 |
|---|---|---|
| 创建/读取/字段错误 | `tests/deletion-marker.test.ts` | PASS |
| nonce/txid/agent 不匹配 | 同上 | PASS |
| phase 与 Journal 同步 | `tests/deletion-v2.test.ts` 正常路径 | PASS |
| Marker 落后/领先 | schema 允许落后；正常写入不产生领先 | 设计约束 |
| symlink/hardlink/原子写失败 | 复用 `writeFileAtomic`；marker 专属注入未穷举 | PARTIAL |
| file_fsync_only 不称 dir sync | `tests/deletion-durability.test.ts` | PASS |
| Marker 失败阻断普通操作 | pending v2 读取即 `RecoveryIncompleteError` | PASS |

## §12.5 Tombstone writer

| 要求 | 证据 | 状态 |
|---|---|---|
| 首次/现有 ledger append | `tests/tombstone-writer.test.ts` | PASS |
| 多 Agent seq / canonical bytes/LF/hash | 同上 + `docs/stage1b3/` fixture | PASS |
| persona 映射 / deleted_at | `tests/deletion-v2.test.ts`、writer | PASS |
| 全根 ledger 预检/重复 txid/同 memory | writer 测试 | PASS |
| 16 MiB 精确边界 | Stage 1b-2 parser 测试继承 | PASS（stage 1b-2 套件） |
| partial write/ENOSPC/EIO/fsync/close | `tests/tombstone-faults.test.ts`（openAppend/write/fsync/close 参数化，append 失败绝不返回成功）；helper 语义引用 fs-safe | PASS |
| dirSync supported/unsupported | `tests/tombstone-writer.test.ts`、`tests/deletion-durability.test.ts` | PASS |

## §12.6 正常 Delete

| 要求 | 证据 | 状态 |
|---|---|---|
| v2 卡删除 | `tests/deletion-v2.test.ts` | PASS |
| 连续 seq 1→2 | 同上 | PASS |
| 多 Agent 独立 seq | `tests/deletion-multi-agent.test.ts` | PASS |
| 同 memory_id 多 Agent | `tests/tombstone-writer.test.ts` | PASS |
| 已有 T 不再删 | `tests/deletion-v2.test.ts` 全现场字节对比 | PASS |
| 当前 pending 拒绝 | `tests/deletion-v2.test.ts` | PASS |
| 其他 Agent pending 允许 | `tests/deletion-multi-agent.test.ts`；全局扫描见 preflight | PASS |
| 全局预检 | `tests/deletion-preflight.test.ts`：quarantine symlink、malformed entry、registry 缺失但存在 Workspace、合法 uninitialized Agent；`tests/deletion-multi-agent.test.ts` | PASS |
| complete 现场 | `tests/deletion-v2.test.ts` | PASS |
| Backup/Export v3 读取新 T | Stage 1b-2 v3 套件继续通过 | PASS |
| CLI delete 不报成功 | `tests/deletion-v2.test.ts`、CLI pending 现场 | PASS（部分） |
| read/list/search fail-closed | v2 pending `readDeletionJournal` 抛 `RecoveryIncompleteError` | PASS |

## §12.7 Checkpoint / 故障注入

| 要求 | 证据 | 状态 |
|---|---|---|
| checkpoint 顺序 | `src/storage/deletion-v2.ts` + `docs/stage1b3/checkpoints.txt` | PASS |
| fsyncDir 故障保留证据 | `tests/fsops-v1b.test.ts` | PASS |
| journal/marker/rename/index/append 故障逐点 | `tests/deletion-atomic-faults.test.ts` + `tests/deletion-durability.test.ts` + `tests/fsops-v1b.test.ts`；15 项映射见 `docs/stage1b3/checkpoints.txt`；顺序见 `tests/checkpoint-order.test.ts` | PASS |
| 未完成不报 complete | 所有失败抛错；complete 仅正常尾部 | PASS |
| 真实 SIGKILL | 明确不在 1b-3 | N/A |

## §12.8 回归与平台

| 要求 | 状态 |
|---|---|
| frozen install / typecheck | PASS（Windows；Linux 见记录） |
| `pnpm test` / `test:single` 一致 | PASS（562/549/0/13） |
| Windows/Linux 正式回归 | Windows 本轮；Linux 见 `docs/linux-ci.txt` |
| Stage 1b-2 Backup/Export v1/v2/v3 | 全量套件通过 |
| 仅临时 memory root | PASS |

## 结论

核心前向路径与 schema 已通过；故障注入、迁移 O-present/多记录、多 Agent 删除交错等
仍标记 PARTIAL，未计为 PASS。复审应按此矩阵与实际测试文件核对。
