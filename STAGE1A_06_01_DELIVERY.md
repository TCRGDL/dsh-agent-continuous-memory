# 阶段 1a-6.1 交付：容器格式与严格验证器

- **版本**：2026-11-02
- **依据**：`AgentMemory_STAGE1A_06_DESIGN_v0.1.md` §5、§11（"优先交付 1a-6.1 的格式/验证设计"）
- **本轮范围**：ZIP 严格读取/验证、backup/export manifest schema、路径与限额校验、测试
- **明确未做**：`backup create`、`export create`、CLI、verify CLI（属 1a-6.2–6.4）

---

## 一、为什么本轮只交 6.1

设计文档把 1a-6 拆成四个子交付，并写明：若时间不足，**优先交付 6.1 的格式/验证设计，不要为了赶时间省略路径校验或删除历史覆盖状态**。

备份/导出涉及根级 Agent 遍历、恢复前置检查、双扫描一致性、ZIP 发布与 manifest 绑定——这些必须建立在"验证器已经能拒绝恶意包"之上。先把容器与清单冻结，6.2–6.4 才不会返工。

---

## 二、实现

### 2.1 严格 ZIP 读取器 `src/backup/archive.ts`

只接受本项目 writer 生成的 stored 子集：

- 压缩方法必须为 `0`（stored）；拒绝 deflate 等；
- 拒绝加密标志（bit 0）、数据描述符（bit 3）、ZIP64 locator、多磁盘；
- 拒绝 extra field、entry comment、目录条目（尾 `/`）；
- 路径校验：拒绝绝对路径、盘符、UNC/反斜杠、`..`/`.`、空段、NUL、超长；
- 重复路径拒绝；**Windows 大小写折叠冲突**拒绝；
- 符号链接属性（Unix mode `S_IFLNK`）拒绝；
- 校验 central/local header 一致（名称、方法、标志、CRC、大小）；
- 逐条计算 CRC32；
- 限额：`maxEntries=10_000`、`maxEntryBytes=16 MiB`、`maxTotalBytes=512 MiB`，超限明确失败。

### 2.2 Manifest schema 与验证 `src/backup/verify.ts`

- `BackupManifest`：`format=agentmemory-backup`、`format_version=1`、`snapshot_scope=memory_root`、`snapshot_mode=exclusive_root_lock`、`agents[]`、`files[]`、`indexes=omitted_rebuild_on_restore`、`runtime_lock=omitted`、`policy.restore_requires_explicit_opt_in=true`、`deletion_ledger.status=unavailable_in_1a`、`attachments=not_supported_in_1a`。
- `ExportManifest`：`format=agentmemory-export`、`snapshot_mode=optimistic_double_scan`、`policy=not_exported`、`attachments/relationships=not_supported_in_1a`。
- `verifyArchive(buffer, kind)`：
  - 读取 ZIP → 必须存在唯一 `manifest.json`；
  - 校验 manifest 字段、`files[]` 路径/字节数/`sha256`；
  - **payload 集合与 manifest 必须完全一致**（缺失、多余都报）；
  - 逐文件比对长度与 SHA-256；
  - `deletion_ledger` 若声称 `complete: true` 直接判失败。

### 2.3 说明

`sha256` 只证明包与清单一致，不是签名或加密；验证器不声称能防同权限恶意进程。

---

## 三、测试（新增 33 条，合计 219）

`archive_verify_accepts_our_stored_zip_format`、`archive_verify_accepts_valid_export`、`archive_verify_rejects_missing_manifest`、`archive_verify_rejects_manifest_hash_mismatch`、`archive_verify_reports_missing_or_extra_payload_files`、`archive_verify_rejects_unparsed_central_directory_entry`、`archive_verify_rejects_central_directory_size_mismatch`、`archive_verify_rejects_prepended_data`、`archive_verify_rejects_archive_comments`、`archive_verify_rejects_deflate_entry`、`archive_verify_rejects_encrypted_entry`、`archive_verify_rejects_zip64_archive`、`archive_verify_rejects_local_central_version_mismatch`、`archive_verify_rejects_unsupported_version_needed`、`archive_verify_rejects_non_utf8_or_unsupported_flags`、`archive_verify_rejects_nonzero_disk_start_or_unsupported_attributes`、`archive_verify_rejects_invalid_utf8_names`、`archive_verify_rejects_path_traversal_absolute_path_and_backslash`、`archive_verify_rejects_windows_reserved_and_forbidden_names`、`archive_verify_rejects_duplicate_and_case_collision_paths`、`archive_verify_rejects_entry_count_size_and_archive_limits`、`archive_verify_rejects_corrupt_crc`、`archive_verify_rejects_incomplete_backup_manifests`、`archive_verify_rejects_invalid_export_counts_and_payload`、`manifest_rejects_duplicate_json_keys`。

测试内部的恶意 ZIP 由手写 builder 构造（deflate/加密/ZIP64/版本/开关位/坏路径/重复名/坏 CRC/前置数据/中央目录不一致），不复用生产 writer。

### 实测（Windows 11 / Node 24.21.0，同一轮）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 219 / pass 216 / fail 0 / skipped 3
```

---

## 六、复审 v0.1 修正（已落实）

### P1-1 中央目录严格消费

- 循环结束后要求 `cursor === centralOffset + centralSize`，拒绝未解析记录；
- 要求 `centralOffset + centralSize === eocd`（中央目录恰好在 EOCD 前结束）；
- 拒绝 archive comment；
- 拒绝前置数据：首个 local entry 必须从 offset 0 开始；
- local entry 范围必须连续（排序后逐段首尾相接），拒绝间隙、重叠与乱序。

### P1-2 Manifest 完整校验

- Backup `agents`：逐项对象、`agent_id` 使用 `assertAgentId`、不重复、三个计数为非负安全整数且 `memory_count === legacy_count + v1_count`；
- `policy.included` 必须 boolean、`restore_requires_explicit_opt_in` 严格 true、`attachments` 严格匹配；
- Export：三项计数校验、`status_counts` 仅允许 `active/superseded/archived`、非负、三项齐全且总数等于 `memory_count`；`source_agent_id` 用同一 Agent ID 规则；
- 必需 payload：Backup 必须有 `snapshot/tombstones.jsonl` 与至少一个 `snapshot/agents/**` 卡片，`policy.included` 与 `snapshot/policy/policy.json` 存在性一致；Export 必须恰好有 `memories.jsonl` 与 `tombstones.jsonl`；
- 空 payload / 只有 manifest 的包不再被接受。

### 同轮完成的严格化

- local/central `version-needed`、`version-made-by` 必须为 writer 当前值 20；flags 必须精确 `0x0800`；disk start、内部/外部属性必须为 0；
- 文件名使用 fatal UTF-8 解码，并要求 local name 字节与 central name 完全一致；
- Windows portable path：拒绝冒号（ADS）、保留设备名、段尾空格/点、`< > : " | ? *` 与控制字符、非 ASCII；长度按 UTF-8 字节计算；
- 新增 `maxArchiveBytes`（600 MiB）与限额参数合法性检查；`maxTotalBytes` 单独测试；
- manifest 重复 JSON key 拒绝（含顶层与嵌套对象）。

### 修正后实测

```
pnpm typecheck   exit=0
pnpm test        tests 211 / pass 208 / fail 0 / skipped 3
```

---

## 四、剩余工作（1a-6.2–6.4，未实现）

1. **6.2 根级 Backup**：Agent 遍历与 allowlist、每 Agent 恢复前置检查、持有 `AgentLock` 全程序列化、原始卡字节与 policy 快照、ZIP 发布与 manifest 绑定、未知权威目录 fail-closed。
2. **6.3 单 Agent Export**：不写盘快照、journal/quarantine 只读检查、双扫描 + 锁前后检查、JSONL（legacy/v1 真实 meta，不投影）。
3. **6.4 CLI 与收尾**：`backup create/verify`、`export create/verify`、子命令解析与帮助一致、明文与删除历史缺口提示、`STAGE1A_PLAN.md` 更新。

本轮不涉及 restore/import、tombstone、附件、加密、增量备份。

## 五、请重点检查

1. ZIP 子集限制是否足够严（是否还应拒绝 local header 与 central 的版本字段不一致）。
2. `verifyArchive` 对 manifest 的必填字段是否遗漏（尤其 `agents[]` 的逐项校验目前只要求数组）。
3. 限额常量是否需要按真实记忆库规模调整。

---

## 七、复审 v0.2 修正（1a-6.1 最后一轮）

### P1-1 尾部未解析数据

local entry 排序并检查相邻连续后，新增最后一段 `end === centralOffset` 的检查：
最后一个 local entry 与中央目录之间不允许 padding、隐藏字节或间隙。
测试：`archive_verify_rejects_gap_before_central_directory`。

### P1-2 Backup payload 精确 allowlist

Backup 只接受五类路径：

- `snapshot/tombstones.jsonl`
- `snapshot/policy/policy.json`（仅当 `policy.included=true`，且必须通过 `parsePolicyText()`）
- `snapshot/agents/<agent_id>/identity.md`
- `snapshot/agents/<agent_id>/current.md`
- `snapshot/agents/<agent_id>/memories/<memory_id>.md`

`agent_id` 走 `assertAgentId()`、`memory_id` 走 `assertMemoryId()`；payload 中每个 Agent 必须在 `manifest.agents` 中声明；
每个 Agent 的实际卡片数必须等于 `memory_count`；未知文件名/目录一律拒绝。
测试：`backup_payload_allowlist_and_agent_correspondence`、`backup_count_must_match_payload_cards`、`backup_rejects_policy_included_mismatch`。

### P1-3 1a tombstones 必须为空

Backup 与 Export 的 tombstone 占位文件必须存在且为 0 字节；非空即拒绝。
测试：`backup_verify_rejects_nonempty_tombstones`、`export_verify_rejects_nonempty_tombstones`。

### 冻结契约（P2）

- 允许零记忆 Agent（可只含 identity/current，不需要伪造卡片）；
- 允许空根 Backup（`agents: []` + 空 tombstone）；
- Backup `memory_count` 与 payload 卡片数一致（legacy/v1 分项与文件内容的交叉核对留给 6.2 创建器）；
- `created_at` 必须是规范 UTC `YYYY-MM-DDTHH:mm:ss.sssZ`（正则 + 严格解析 + `toISOString()` 回等）；
  测试：`manifest_created_at_requires_canonical_utc`（日期-only、缺时区、非 UTC offset、缺毫秒、非法日历日期全部拒绝）。

### 文档归档

- `docs/ARCHIVE_FORMAT_v1.md`：备份/导出格式契约（含零记忆 Agent、空根、空 tombstone 语义）；
- `docs/adr/ADR-AGENT-IDENTITY-001.md`：Agent 身份连续性 ADR；
- `docs/STAGE1A_06_PLAN_ADDENDUM.md`：1a-6 计划补充。

### 修正后实测

```
pnpm typecheck   exit=0
pnpm test        tests 219 / pass 216 / fail 0 / skipped 3
```