# 阶段 1a-3 交付：归档生命周期与默认召回过滤

- **版本**：2026-10-31
- **依据**：`AgentMemory_STAGE1A_03_DESIGN_v0.1.md`（已冻结的任务设计）
- **前置**：1a-2 已按复审 v0.2 验收
- **范围**：archived 状态的生命周期、默认 list/search/模型上下文过滤、窄安全替换原语；不做单写者锁、FsOps、backup/export、tombstone

---

## 一、状态语义（与设计一致）

| status | 默认 list | 默认 search | 按 ID read | 模型上下文 |
| --- | ---: | ---: | ---: | ---: |
| `active` | 显示 | 显示，排最前 | 允许 | 允许（仍受外发策略） |
| `superseded` | 显示并标状态 | 显示，排在 active 之后 | 允许 | 允许 |
| `archived` | 隐藏 | 隐藏 | 允许 | **拒绝**（即使按 ID 指定） |

- 索引仍是全量目录：archived 卡保留在 `index.json` 里，`status` 为真实值。
- `includeArchived: true` 才把 archived 加回 list/search，且排在最后。
- `contextForModel(ids)` 收到 archived ID 时**整次拒绝**，不静默跳过。

## 二、API 与 CLI

```ts
service.archive(id): MemoryRecord
service.unarchive(id): MemoryRecord
service.list({ includeArchived?: boolean })
service.listViews({ includeArchived?: boolean })
service.search(query, { includeArchived?: boolean })
```

`searchIndex()` / `searchStore()` 同样接受 `{ includeArchived }`，默认隐藏 archived。

CLI 新增 `archive` / `unarchive`；`list`、`search` 支持 `--include-archived`；`list` 输出改为 `id kind status title`，`search` 输出为 `id kind status title`。

## 三、转换规则

| 操作 | 原状态 | 结果 |
| --- | --- | --- |
| `archive` | active | 写为 archived |
| `archive` | archived | 幂等，**不重写文件** |
| `archive` | superseded / legacy | `ValidationError`，文件不变 |
| `unarchive` | archived | 写为 active |
| `unarchive` | active | 幂等，**不重写文件** |
| `unarchive` | superseded / legacy | `ValidationError`，文件不变 |

`create({ status: 'archived' })` 仍被接受，但新卡立刻受同样的默认过滤与上下文拒绝约束（有测试）。

## 四、写入安全

新增 `src/storage/card-update.ts`（**窄原语，不是 FsOps**）：

1. 用 v1 serializer 生成新文本，写到**同目录**唯一临时名（`O_EXCL`，0600）。
2. 读回临时文件，逐字节比对预期内容。
3. 复核目标卡的 BigInt `dev+ino` 是否仍是读取时捕获的身份。
4. `renameWithRetry` 原子替换（Windows 上对 EPERM/EBUSY 做短重试）。
5. 任一步失败：删除临时文件（按身份确认是自己的），原卡保持不动。

**不直接 `writeFileSync` 覆盖原文件；legacy 文件永不重写。**

状态更新后重新读取卡，再 `rebuildIndex()`。若索引刷新失败：**不回滚卡状态**，抛 `PartialCommitError`（`PARTIAL_COMMIT`），说明"卡已更新、索引待重建"，`ensureIndex()` / `search` 会从正文重建。

## 五、测试（新增 26 条，合计 161）

生命周期：`archive_active_v1_sets_archived_status`、`archive_preserves_body_and_all_non_status_metadata`、`archive_keeps_original_card_on_disk`、`archive_legacy_card_is_rejected_without_rewrite`、`legacy_card_bytes_remain_unchanged_after_archive_attempt`、`archive_superseded_card_is_rejected`、`archive_is_idempotent_without_rewriting_file`、`unarchive_archived_card_returns_to_active`、`unarchive_is_idempotent_without_rewriting_file`、`unarchive_superseded_card_is_rejected`。

召回：`list_excludes_archived_by_default`、`list_include_archived_returns_archived_cards`、`list_views_excludes_archived_by_default`、`list_views_include_archived_returns_projected_archived_cards`、`search_excludes_archived_metadata_matches_by_default`、`search_excludes_archived_body_matches_by_default`、`search_include_archived_returns_archived_hits`、`active_search_results_precede_superseded_results`、`read_by_id_can_read_archived_card`、`archived_card_cannot_enter_model_context_by_explicit_id`、`card_created_as_archived_is_hidden_from_default_recall`。

索引与失败：`rebuild_index_keeps_archived_entry_with_archived_status`、`archive_and_unarchive_invalidate_then_refresh_index`、`index_rebuild_failure_after_archive_reports_partial_commit`（解除故障后仅调用 `service.search()` 即自动修复索引；archived 默认隐藏、`includeArchived` 可见、条目 `status=archived`、`indexIsFresh` 为真）、`archive_rejects_replaced_target_without_overwriting_it`。

CLI：`cli_archive_unarchive_and_filtering`（真实子进程：archive → list 隐藏 → `--include-archived` 可见 → unarchive → 恢复）、`cli_write_does_not_expose_status`（`--status` 被明确拒绝，避免静默忽略）。

### 实测（当前批次，Windows 11 / Node 24.21.0）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 161 / pass 158 / fail 0 / skipped 3
```

> **早期历史批次**：本文件 §五 最初记录的是 158 tests / 155 pass（以及后来一次 159 / 156 的追加）。它们都是 `listViews()` 修复前的旧结果，仅作历史保留；当前有效结果是 **161 / 158 / 3**，对应 `docs/pnpm-verify.txt` 中标为 `CURRENT — stage 1a-3 rev 3` 的批次。

## 六、已知限制（本轮不做）

1. **legacy 卡不能归档**：旧卡只读、字节不变；它们在默认 list/search 中始终显示为 active。这是"不迁移"的已知代价，本轮不引入 sidecar 状态。
2. **superseded 卡不能归档/取消归档**：避免丢失历史替代关系；未来若需要，必须先设计 `archived_from` 才能恢复原状态。
3. 无 `archived_at` / 归档审计 / 批量归档。
4. 无单写者锁；并发进程同时归档同一张卡仍是未支持场景（身份复核只能缩小窗口，不能消除）。
5. 无 FsOps 故障注入层；`card-update.ts` 是这一条窄路径的临时原语，1b 接入 FsOps 时应替换其内部实现。
6. 索引重建失败后不自动重试，只报告 `PartialCommitError`。

## 七、请重点检查

1. `archive` 在 archived 状态下返回原记录、**零写入**（字节比对测试）是否符合预期幂等语义。
2. 索引刷新失败选择"保留新状态 + PartialCommitError"而不是回滚，是否符合失败优先级的取舍。
3. `create({status:'archived'})` 未被禁止，只受召回过滤约束——是否需要改为创建时拒绝。

---

## 八、复审决定（已冻结）

三项取舍按复审意见定稿，本轮不改归档实现，只补一处测试：

1. **幂等语义：批准。** `archived -> archived` 与 `active -> active` 直接返回现有记录，零写入、文件字节不变。
2. **索引刷新失败：批准保留新状态 + `PartialCommitError`。** 卡片文件是事实来源，索引是派生数据；已经写入成功的归档不做第二次反向写入。错误信息必须写明"卡片已提交、索引待重建"。
   测试 `index_rebuild_failure_after_archive_reports_partial_commit` 已加强：解除模拟故障后**不手动重建**，直接调用 `service.search()`，验证 `ensureIndex()` 自动修复索引、archived 卡仍被默认过滤、`includeArchived` 仍能查到、修复后的索引条目 `status=archived` 且 `indexIsFresh` 为真。
3. **`create({ status: "archived" })`：批准允许。** 约束如下并已落实：
   - 默认 `status` 仍是 `active`；
   - 只有可信调用方可显式设置 `archived`（服务 API）；
   - Adapter 的模型工具 schema 不得暴露 `status`（Adapter 尚未实现，此项记入 1b 前置约束）；
   - 创建即 archived 的卡：默认 list/search 隐藏，`contextForModel` 按 ID 传入也必须拒绝（有测试 `card_created_as_archived_is_hidden_from_default_recall`）；
   - CLI 不开放 `--status`：传入会被明确拒绝（`ValidationError`），测试 `cli_write_does_not_expose_status`。

### 本轮实测（历史追加，已被 §五 当前批次取代）

```
pnpm typecheck   exit=0
pnpm test        tests 159 / pass 156 / fail 0 / skipped 3   # 早期历史批次
```