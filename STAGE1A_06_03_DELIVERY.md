# 阶段 1a-6.3 交付：单 Agent 可移植 Export

- **版本**：2026-11-06
- **依据**：1a-6 设计 §3.3、§4.2、§5.3；复审 v0.3 的"复用已冻结验证器"要求
- **范围**：`createAgentExport()` + JSONL 格式 + 测试；不含 CLI（6.4）、restore/import、tombstone

---

## 一、API

```ts
createAgentExport({ root?, agentId, outputPath }): ExportManifest
```

- **不获取独占锁**：这是 1a-5 锁规则的显式例外；
- 不调用 `MemoryService.init()` / `ensureRecovered()` / `list()` / 搜索路径，不写源目录；
- 输出必须在记忆根之外。

## 二、乐观一致性协议（按设计 §4.2）

1. `lockStatus(root)` 初检：锁存在、内容不可解析或状态不确定 → `LockError`（可重试）；
2. 只读检查目标 Agent 的 `deletion-journal.json`（必须不存在或为空）与 `quarantine/`（必须为空）；
3. 第一次完整扫描：严格枚举 `memories/`（只允许 `{memory_id}.md` 普通文件），任何 `data`/`integrity` issue 中止；
4. 在内存中构建 JSONL 与 manifest；
5. 第二次完整扫描，逐条比较 **id / digest / record_format / dev+ino**；任何差异中止且不写文件；
6. `lockStatus` 终检；
7. 生成 ZIP → **必须通过已冻结的 `verifyArchive()`**；
8. 发布前再查一次锁；输出路径必须在源根之外；`publishArchive()` 临时文件 + rename + 回读比对。

## 三、JSONL 格式

每行一个对象：

```json
{"record_format":"v1","id":"mem-...","agent_id":"agent_a","meta":{...},"body":"...","source_record_sha256":"..."}
```

- `meta` 是该卡**实际存储**的完整字段对象：legacy 卡保留 `kind/sourceId/containsRawConversation`，**不**使用投影（没有 `legacy_kind`、没有 `classified_by`）；
- `source_record_sha256` 是原始 `.md` 文件字节的 SHA-256；
- `body` 经 JSON 转义，单行输出，保留换行与 Unicode；
- 包含 active / superseded / archived 全部状态。

## 四、Manifest

- `format: agentmemory-export`、`format_version: 1`、严格 UTC `created_at`；
- `source_agent_id` 通过 `assertAgentId()`；
- `memory_count = legacy_count + v1_count`；`status_counts` 三项齐全、合计等于 `memory_count`；
- `files`：`memories.jsonl` 与 `tombstones.jsonl` 的 bytes + sha256；
- `deletion_ledger`：`unavailable_in_1a` / `complete:false` / `tombstone_count:0`；
- `attachments`、`relationships`：`not_supported_in_1a`；`policy: not_exported`。

## 五、测试（新增 15 条，合计 256）

`export_is_scoped_to_one_agent`、`export_includes_archived_and_superseded_cards`、`export_preserves_legacy_metadata_without_legacy_projection`、`export_preserves_v1_metadata_and_body`、`export_does_not_export_policy_index_or_lock`、`export_requires_output_outside_memory_root`、`export_refuses_existing_output`、`export_aborts_when_root_lock_is_held_at_start`、`export_aborts_when_deletion_journal_is_nonempty_or_unreadable`、`export_aborts_when_quarantine_is_nonempty`、`export_aborts_on_any_scan_issue`、`export_rejects_unknown_memory_file`、`export_does_not_mutate_source_or_call_recovery`、`export_manifest_reports_tombstone_coverage_unavailable`、`export_jsonl_has_one_valid_object_per_record`。

关键断言：legacy 行 `record_format=legacy` 且 meta 里没有投影字段；零记忆 Agent 导出后 `memories/`、`quarantine/`、`index.json` 都不存在；生成包通过 `verifyArchive()`。

### 实测（Windows 11 / Node 24.21.0，同一轮）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 256 / pass 252 / fail 0 / skipped 4
```

## 六、已知限制

1. **最终锁检查没有独立测试**：实现里在第二次扫描后与发布前各查一次 `lockStatus`，但没有可在两次扫描之间注入写者的测试钩子；`export_aborts_when_root_lock_is_held_at_start` 覆盖了初检。
2. 导出不阻止写入，只发现可观测的竞争（设计 §4.2 明确如此表述）。
3. 1a-6.1 的 verifier 只核对容器/manifest/字节数/SHA-256，不解析 JSONL 行级语义；行级 schema 与计数交叉核对由本创建器保证，`verifyArchive()` 不重复验证。
4. 不含 policy、index、lock；tombstone 为空占位，不提供删除历史或防复活保证。
5. 无加密、无签名、无增量。

## 七、请重点检查

1. `source_record_sha256` 定义为"原始 Markdown 文件字节的 SHA-256"是否符合预期（我按文件字节而非 body 字节计算）。
2. 严格枚举未知文件（与 Backup 一致）是否适合 Export 的迁移场景——未知附件目前会阻止导出，这是刻意的 fail-closed。
3. JSONL 的 `meta` 直接序列化存储字段（含 `schemaVersion`），是否需要额外的格式版本字段。
