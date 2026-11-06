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

## 五、测试（新增 16 条，合计 257）

`export_is_scoped_to_one_agent`、`export_includes_archived_and_superseded_cards`、`export_preserves_legacy_metadata_without_legacy_projection`、`export_preserves_v1_metadata_and_body`、`export_does_not_export_policy_index_or_lock`、`export_requires_output_outside_memory_root`、`export_refuses_existing_output`、`export_aborts_when_root_lock_is_held_at_start`、`export_aborts_when_deletion_journal_is_nonempty_or_unreadable`、`export_aborts_when_quarantine_is_nonempty`、`export_aborts_on_any_scan_issue`、`export_rejects_unknown_memory_file`、`export_does_not_mutate_source_or_call_recovery`、`export_manifest_reports_tombstone_coverage_unavailable`、`export_jsonl_has_one_valid_object_per_record`、`export_rechecks_lock_before_publishing`。

关键断言：legacy 行 `record_format=legacy` 且 meta 里没有投影字段；零记忆 Agent 导出后 `memories/`、`quarantine/`、`index.json` 都不存在；生成包通过 `verifyArchive()`。

### 实测（Windows 11 / Node 24.21.0，同一轮）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 257 / pass 253 / fail 0 / skipped 4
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

---

## 八、复审决定与补正（v0.1）

### A. 发布前锁检查测试（已补）

实现新增**内部测试 seam**：`export.ts` 内的 `__setExportLockProbeForTests()`，可从模块直接导入但不从 `src/index.ts` 导出，公开 API 仍是 `CreateExportOptions` 一项。

测试 `export_rechecks_lock_before_publishing`：

- 前两次 `lockStatus` 返回 unlocked（初始检查、第二次扫描后检查）；
- 第三次（发布前）返回 held；
- 断言 `LockError`、输出 ZIP 不存在、`memories/` 与根目录快照完全不变（文件名 + SHA-256）。

### B. 乐观导出的保证边界（明确写入）

Export **不是原子快照**，也不承诺阻止写入。它能保证的只有：

1. 对遵守根级 `AgentLock` 的写者：检查时发现锁存在则中止；
2. 双扫描可观察到的竞争：卡片新增、删除、替换、字节变化、格式变化、`dev+ino` 变化；
3. **不承诺**阻止写入，**不承诺**检测绕过 `AgentLock` 的任意外部写入。

直接调用 `MemoryService` 的调用方仍需遵守已冻结的显式锁生命周期约定。

### C. 两种 SHA-256 的区别

| 字段 | 哈希对象 | 用途 |
| --- | --- | --- |
| `source_record_sha256`（JSONL 行内） | 源 Markdown `.md` 文件的原始字节 | 来源指纹、双扫描一致性比较 |
| `manifest.files[].sha256` | 导出包内 payload（`memories.jsonl` / `tombstones.jsonl`）的原始字节 | 包完整性校验 |

由于 `meta`/`body` 是解析后的值（换行与尾部空白会规范化），`source_record_sha256` **不能**从 JSONL 行字段重新计算；它不承担行级完整性职责——那是 `files[].sha256` 的职责。

### D. 严格枚举的边界

`listMemoryFiles()` 只约束 `memories/`。当前 Export payload 仅包含 `memories.jsonl` 与空 `tombstones.jsonl`，**不等于完整 Agent 工作空间导出**。未来若引入附件或其他权威文件，必须先定义显式 schema、路径 allowlist 与 manifest 项，不得通过放宽未知文件过滤来兼容。

### E. 版本分层（不增加行级版本字段）

- Manifest `format_version: 1` 版本化整个 Export 包与 JSONL envelope；
- 行级 `record_format: legacy | v1` 表示源卡原生存储格式；
- `meta.schemaVersion` 保留源卡 schema。

三者含义不同，当前足够；未来独立演进 JSONL 行结构时，通过新的 Manifest `format_version` 或明确的 envelope 版本升级，并定义兼容读取规则。

### 补正后实测

```
pnpm typecheck   exit=0
pnpm test        tests 257 / pass 253 / fail 0 / skipped 4
```