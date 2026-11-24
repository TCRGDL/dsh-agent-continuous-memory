# AgentMemory Stage 1b-3 交付说明

- 阶段：Stage 1b-3 — Index v2、Journal v2、Active Marker 与 Tombstone 写入
- 基线：Stage 1b-2 验收提交 `ad416db591eba4e9aac0b9807795dab8651e435c`
- 范围：只实现正常前向删除事务；**不实现 W1–W6 重启恢复**

## 1. 工作包

### A. Journal v2

`src/storage/deletion-journal-v2.ts`

- 严格 envelope：`format`/`format_version`/`agent_id`/`records`；
- 单 Agent 最多 1 条非终态 record；
- 19 个固定字段，未知/缺失/重复 key/类型/txid/nonce/dev/ino/hash/UTC 校验；
- 64 KiB 上限；
- `prepared` / `quarantined` / `index_committed` / `cleanup_pending` 的 nullable 字段约束；
- atomic write + Agent 目录同步 + 读回比对；
- v2 与旧 v1 array 明确分流，未知 object 不是空数组。

### B. Journal v1 迁移

`src/storage/deletion-journal-migrate.ts`

- 空 v1 array → v2 空 envelope；
- 单条 `staged` 按 O/Q 身份证据分类：
  - O 存在、Q 无、dev/ino 匹配 → `prepared`；
  - O 无、Q 存在、dev/ino 匹配 → `quarantined`；
  - 同时存在/都不存在/身份不符 → blocked；
- 旧 `stagedAt` 是旧格式唯一时间；Q 场景同时映射到 `quarantined_at`，
  不作为 rename 已发生的独立证据；
- 单条 `indexed` → `LEGACY_INDEXED_UNPROVABLE`，不写 T、不 purge；
- 多条 records → blocked；
- 先 Journal v2 durable + 读回，再创建 Marker；
- 迁移只转换证据，不恢复/不 purge/不 append Tombstone。

### C. Index v2

`src/indexing/index-v2.ts` + `src/indexing/indexer.ts`

- `MemoryIndexV1 | MemoryIndexV2` discriminated union；
- `version: 2`，`deletion_commit_seq`，`last_committed_transaction_id`；
- 高水位只从完整严格校验的根 Tombstone ledger 计算；
- 空 ledger → seq 0 / last null；
- 普通 `rebuildIndex()` / `ensureIndex()` 持久化 v2，保留高水位；
- 旧 v1/缺失 index 在无 pending 时从真实扫描 + ledger 重建；
- 已有 v2 与 ledger 冲突时 fail-closed；
- v2 pending 时普通重建拒绝。

### D. Active Marker

`src/storage/deletion-marker.ts`

- 7 字段严格对象、16 KiB 上限；
- nonce/txid/agent/phase/UTC 校验；
- atomic write + 读回；
- Journal 先 durable，再 Marker；
- Marker 是 liveness 提示，不是 commit 权威。

### E. Tombstone writer

`src/storage/tombstone-writer.ts`

- 固定 10 字段顺序、`JSON.stringify` compact + 单个 LF；
- 生成行交给唯一 `parseTombstoneLedger()` 在完整 ledger 上下文验证；
- append 前完整根 ledger 预检：全局 txid、`(agent,memory)`、per-Agent seq、16 MiB；
- `openAppend/rootReal` + `writeAll` + fsync + close + 可选 root fsyncDir + 读回；
- 同 txid 完全相同幂等；不同 bytes 拒绝；
- `dirSync=unsupported` 返回 `file_fsync_only`，不伪称 dir sync。

### F. 正常删除前向路径

`src/storage/deletion-v2.ts`

```text
preflight（当前/全局 pending、ledger、卡片）
→ Journal prepared + Marker
→ O→Q rename + dev/ino/bytes 复核
→ Journal quarantined + Marker
→ Index v2 seq=L_max+1 / txid
→ Journal index_committed + Marker
→ 固定 J.tombstone_at
→ Tombstone append + durable
→ Journal cleanup_pending + Marker
→ purge Q
→ 删 Marker → 删 Journal
```

- 正常成功：T 存在，O/Q/J/M 不存在，Index v2 高水位匹配；
- `file_fsync_only`：停在 `index_committed`，保留 Q/J/M，不 purge；
- 任意失败保留现场；不把 pending 报告为成功；
- 新事务前扫描所有 Agent 的 Journal/Marker/quarantine txid。

### G. 接入

- `MemoryService.remove()` 走 `deleteMemoryV2()`；
- `MemoryService.remove()` 在根锁下先执行 v1 迁移；
- `pendingDeletions()` 直接显示 v2 phase，不投影成旧 `indexed`；
- `readDeletionJournal()` 识别 v2 envelope 并抛 `RecoveryIncompleteError`，
  不交给旧 v1 恢复器；
- CLI `delete` 继续走 `MemoryService.remove()`。

## 2. 明确未实现

- W1–W6 自动恢复；
- v2 pending 的 restore/continue/purge 重试；
- doctor / orphan quarantine 诊断；
- stale/recovering 状态与 partial read；
- Restore/Import、compaction、多写者；
- Journal/Index/Tombstone 格式变更。

## 3. 测试

Windows 11 / Node v24.21.0 / pnpm 11.28.5 / TypeScript 5.9.3：

```text
pnpm install --frozen-lockfile  exit=0
pnpm typecheck                  exit=0
pnpm test                       tests 542 / pass 530 / fail 0 / skipped 12
pnpm test:single                tests 542 / pass 530 / fail 0 / skipped 12
```

12 个 skip 为 Windows 符号链接/目录 rename/POSIX 权限差异；不计 PASS。

Linux：见 `docs/linux-ci.txt`。

## 4. 已知限制

- v2 pending 只会 fail-closed；进程中断后的自动恢复留给 Stage 1b-4。
- 旧 `indexed` Journal 无法证明 commit，必须人工审计；本阶段不提供迁移命令。
- `file_fsync_only` 不是完整 durable，Q/J/M 会保留等待后续恢复。
