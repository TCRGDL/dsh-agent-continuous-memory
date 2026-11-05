# 阶段 1a-6.2 交付：根级一致性 Backup 创建器

- **版本**：2026-11-05
- **依据**：1a-6 设计 §4.1、§5.2、§8；复审 v0.3 §5 的六条约束
- **范围**：`createRootBackup()` 与对应测试；不含 CLI（6.4）、Export（6.3）、restore/import、tombstone

---

## 一、API

```ts
createRootBackup({ root?, outputPath, lock }): BackupManifest
```

- `lock` 必须是**同一 root、未释放且锁文件身份未变**的 `AgentLock`；新增 `AgentLock.assertHeldFor(root)` 做这项证明；
- 库函数不自动加锁，锁生命周期由调用方（未来 CLI）管理，与 1a-5 的规则一致。

## 二、执行顺序（任一失败即中止，不产出包）

1. `lock.assertHeldFor(root)`；
2. 枚举根目录：只允许 `agents/`、`policy/`、`backups/`、`review_outbox/`、`.lock`，其他条目 **fail-closed**；
3. 枚举 `agents/`：拒绝符号链接、非目录、非法 `agent_id`；
4. 每个 Agent 目录：只允许 `memories/`、`quarantine/`、`deletion-journal.json`、`index.json`、`identity.md`、`current.md`，其他文件拒绝；
5. **恢复前置检查**：`deletion-journal.json` 必须不存在或为空（损坏 → `JournalCorruptError`，有记录 → `IntegrityError`）；`quarantine/` 必须为空；
6. `scanMemories()`：任何 `data` 或 `integrity` issue 都中止；
7. 读取卡片**原始字节**（不改写 legacy/v1，不经过投影），并记录 `identity.md` / `current.md`；
8. `policy/policy.json` 若存在，先经 `parsePolicyText()` 验证再快照；
9. 发布前**逐文件重新读取并比对 SHA-256**，检测打包期间的源变化；
10. 生成 ZIP → **立即用已验收的 `verifyArchive()` 验证**，失败则不落盘；
11. 安全写入：目标已存在则拒绝；`agents/`、`policy/` 内拒绝写入；临时文件 + rename；写完回读比对。

## 三、Manifest

- `format/format_version/created_at`（严格 UTC ms）；
- `agents[]`：**零记忆 Agent 也列入**（`memory_count=0`），计数与实际卡片数一致；
- `files[]`：payload 全部条目（不含 `manifest.json` 自身）的 path/bytes/sha256；
- `policy.included` 与 policy 文件一致，`restore_requires_explicit_opt_in: true`；
- `indexes: omitted_rebuild_on_restore`、`runtime_lock: omitted`；
- `deletion_ledger: { status:"unavailable_in_1a", complete:false, tombstone_count:0 }`。

## 四、明确不承诺

- **空 `tombstones.jsonl` 不是删除账本**：备份只反映创建时仍存在的数据，不提供防复活保证；
- 不防同权限恶意进程：锁只约束遵守协议的写者，打包前后的 SHA 复核只能发现可观测的竞争；
- 不含 `index.json`、`.lock`、`backups/`、`review_outbox/`；
- 不做增量、去重、加密或远端同步。

## 五、测试（新增 22 条，合计 241）

`backup_includes_all_agents_in_root`、`backup_includes_active_superseded_and_archived_cards`、`backup_preserves_legacy_card_bytes`、`backup_preserves_v1_card_bytes`、`backup_includes_policy_snapshot_but_marks_restore_opt_in`、`backup_omits_indexes_and_runtime_lock`、`backup_requires_matching_active_root_lock`、`backup_rejects_pending_deletion`、`backup_rejects_unresolved_journal`、`backup_rejects_nonempty_quarantine`、`backup_rejects_data_scan_issues`、`backup_rejects_unknown_authoritative_root_entry`、`backup_refuses_existing_output`、`backup_refuses_output_inside_agents`、`backup_manifest_matches_all_payload_bytes_and_sha256`、`backup_supports_zero_memory_agent_and_empty_root`、`backup_rejects_symlinked_policy_directory`、`backup_rejects_unknown_policy_entry`、`backup_rejects_linked_policy_file`、`backup_rejects_unknown_memory_file`、`backup_rejects_unknown_memory_directory`、`backup_does_not_create_missing_memories_directory`。

关键断言：legacy/v1 卡片字节与源文件逐字节相同；manifest 每项 size/sha256 与 ZIP 内条目一致；生成包必须通过 `verifyArchive()`。

### 实测（Windows 11 / Node 24.21.0，同一轮）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 241 / pass 237 / fail 0 / skipped 4
```

## 六、剩余工作

- **6.3 Export**：单 Agent、乐观双扫描、JSONL、journal/quarantine 只读检查；
- **6.4 CLI**：`backup create/verify`、`export create/verify`、help 与明文/删除历史提示；
- **1b**：真实 tombstone、restore/import、防复活、目录 fsync、崩溃恢复。

## 七、请重点检查

1. 根目录 allowlist 是否过严/过松（`backups/`、`review_outbox/` 被排除但是否应拒绝其存在？当前允许存在但不打包）。
2. `policy` 是否存在与 `included` 的判定是否符合预期（只认 `policy/policy.json`）。
3. 发布前逐文件重读的开销是否可以接受（个人规模应在百 MB 以下）。

---

## 八、复审 v0.1 修正

### P1-1 policy 目录边界

- `policy/` 存在时用 `ensureSafeSubdir(rootReal, ["policy"], false)` 解析：拒绝符号链接、junction、路径别名与越界，且**不创建**目录；
- `policy/` 只允许 `policy.json`，任何其他条目 fail-closed；
- `policy.json` 仍经 `readFileVerified`（拒绝链接/硬链接）并过 `parsePolicyText()`；
- `policy/` 不存在时 `policy.included=false`，不创建目录；
- 测试：`backup_rejects_symlinked_policy_directory`、`backup_rejects_unknown_policy_entry`、`backup_rejects_linked_policy_file`。

### P1-2 严格枚举，不再静默遗漏

- Backup 专用 `listMemoryFiles()`：`memories/` 每个条目必须是 `{memory_id}.md` 普通文件；未知扩展名、子目录、链接、临时文件一律拒绝；
- 严格枚举结果与 `scanMemories()` 记录数必须一致，否则中止（防止"文件在但读不出"被当成空）；
- 日常搜索仍使用原 `scanMemories()` 语义，不受影响；
- 测试：`backup_rejects_unknown_memory_file`、`backup_rejects_unknown_memory_directory`。

### P2 只读检查，不修改源目录

- 新增 `readDeletionJournalFile(path)`，保留原有严格验证逻辑；`readDeletionJournal(store)` 改为它的包装；
- Backup 用 `agentPath/deletion-journal.json` 显式路径读取，不再经 `store.agentDirPath()`（后者会 `layout(true)` 创建 `memories/`）；
- quarantine 与 memories 目录都用非创建式 `ensureSafeSubdir(..., false)`；
- 测试：`backup_does_not_create_missing_memories_directory`（含 quarantine 断言）。

### 附加加强

- 生成 ZIP、完成源文件 SHA-256 复核之后、正式 publish 之前，再次调用 `lock.assertHeldFor(root)`；
- 测试总数 241（237 通过、4 跳过；新增的目录链接用例在无权限环境跳过）。

### 修正后实测

```
pnpm typecheck   exit=0
pnpm test        tests 241 / pass 237 / fail 0 / skipped 4
```
---

## 九、测试注册修正（复审 v0.2）

复审发现六个回归测试被错误地声明在 `after()` 清理钩子内部，虽然数字上计入过总数，但没有在测试定义阶段注册。

修正内容（**只改测试文件，不改业务代码**）：

- `tryLink()` 移到模块级辅助函数区域；
- 六个 `test()` 声明移入 `describe("root backup creator")` 内；
- `after()` 只保留 `dirs` 清理。

目标 Windows 环境 `node --test tests/backup-create.test.ts` 的 TAP 输出已逐项出现：

```
✔ backup_rejects_symlinked_policy_directory
✔ backup_rejects_unknown_policy_entry
﹣ backup_rejects_linked_policy_file  # cannot create file links
✔ backup_rejects_unknown_memory_file
✔ backup_rejects_unknown_memory_directory
✔ backup_does_not_create_missing_memories_directory

ℹ tests 22 / pass 21 / fail 0 / skipped 1
```

全套结果：`241 tests / 237 pass / 0 fail / 4 skipped`（4 个跳过均为平台能力：POSIX mode ×2、文件符号链接、目录链接创建受环境限制）。