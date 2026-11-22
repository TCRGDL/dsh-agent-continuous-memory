# Stage 1b-2 测试覆盖矩阵

依据：`AgentMemory_STAGE1B_02_TASKBOOK_v1.0.md` §9.1–§9.6。  
状态：PASS = 有执行通过的测试；REF = 既有测试已覆盖；PARTIAL = 主路径覆盖但子项不全；MISSING = 未覆盖。  
平台：Windows 11 / Node 24.21.0；13 项平台 skip 不计 PASS。

## 9.1 Tombstone parser / schema

| 要求 | 测试证据 | 状态 |
|---|---|---|
| canonical fixture bytes/SHA/时间映射 | `canonical_fixture_has_fixed_bytes_and_hash` | PASS |
| 0 byte ledger | `read_source_absent_does_not_create_the_file`（空 Buffer 解析） | PASS |
| 单行/多行合法 | `canonical_fixture...`、`two_agents_may_interleave...` | PASS |
| 两 Agent 交错、各 Agent seq 连续 | `two_agents_may_interleave...` | PASS |
| invalid UTF-8/BOM/CR/CRLF/空行/无 LF/截断 | `parser_rejects_strict_negative_inputs`、`rejects_truncated_crlf_and_duplicate_txid` | PASS |
| duplicate JSON key、unknown/missing、wrong format/version、字段类型/regex/UTC/hash/range | `parser_rejects_strict_negative_inputs` | PASS |
| 重复 txid（含跨 Agent）、重复 `(agent,memory)`、完全相同行 | `rejects...duplicate_txid`、`parser_rejects...` | PASS |
| seq 从 0/2 开始、跳号、倒退、重复 | `parser_rejects_seq_zero_jump_and_true_backwards`、`parser_seq_and_cross_agent_uniqueness_boundaries` | PASS |
| 精确 16 MiB 边界与超限 | `parser_accepts_exact_16_mib_valid_line`、`parser_rejects_strict_negative_inputs` | PASS |

## 9.2 Backup v3 Verifier

| 要求 | 测试证据 | 状态 |
|---|---|---|
| 空 root/agents=[]/空 ledger | `backup_v3_absent_ledger_synthesizes_zero_bytes` | PASS |
| 零记忆 Agent、混合 Legacy/v1/v2、registry present/absent | `backup_*`、`backup_v2_*`（v2 显式） | REF |
| 非空全根 ledger、多 Agent 交错 | `backup_v3_multi_agent_interleaved_positive` | PASS |
| dir_sync 与 file_fsync_only | `backup_v3_dir_sync_manifest_and_zero_byte_existing_ledger`；Windows file_fsync_only | PASS |
| ledger metadata/path/bytes/hash/count 错误 | `backup_v3_tampered_ledger_count_is_rejected`、`backup_v3_verifier_rejects_each_ledger_metadata_field` | PASS |
| 未声明 Agent | `backup_v3_verifier_rejects_undeclared_agent_unknown_field_and_missing_payload` | PASS |
| 非法/损坏 JSONL、唯一性/seq | `backup_v3_verifier_rejects_bad_jsonl_integration`、parser 测试 | PASS |
| 缺失/多余/错误路径 payload | `backup_v3_verifier_rejects_undeclared_agent_unknown_field_and_missing_payload` | PASS |
| v3 manifest unknown field | v2 unknown field 测试 | REF（v3 未独立） |
| v1/v2 非空 Tombstone、v3 ledger 字段 | `v2_verifier_rejects_v3_ledger_fields`；v1/v2 非空约束原有测试 | PASS |

## 9.3 Export v3 Verifier

| 要求 | 测试证据 | 状态 |
|---|---|---|
| 空 ledger/source 无历史/source 非空 | `export_v3_absent_ledger_...`、`export_v3_filters...` | PASS |
| 零记忆但全删除 Agent | `export_v3_zero_memory_agent_can_carry_full_history` | PASS |
| 历史 `source_persona_id` | `export_v3_accepts_historical_persona_without_workspace` | PASS |
| 其他 Agent 行拒绝 | `export_v3_verifier_rejects_other_agent_tombstone` | PASS |
| count/bytes/hash/path/durability 错误 | `export_v3_verifier_rejects_each_ledger_field_and_payload_shape` | PASS |
| payload 多/少文件 | `export_v3_verifier_rejects_each_ledger_field_and_payload_shape`（v3 专属：缺 `tombstones.jsonl`、多 `extra.json` 均判 invalid） | PASS |
| 根账本全局唯一性/seq/UTF-8 | parser 测试 | REF |
| memories.jsonl v2 行格式/计数 | `export_v2_*`、`export_v3_filters...` | REF |
| v1/v2 0-byte 规则不放宽 | `v2_verifier...`、原有 v1/v2 测试 | PASS |

## 9.4 Backup v3 Creator

| 要求 | 测试证据 | 状态 |
|---|---|---|
| 根 ledger 不存在 → 空 payload 不建源文件 | `backup_v3_absent_ledger_synthesizes_zero_bytes` | PASS |
| 0 字节 ledger → included/complete/count0/hash-empty | `backup_v3_dir_sync_manifest_and_zero_byte_existing_ledger` | PASS |
| 非空逐字节复制 | `backup_v3_default_copies...` | PASS |
| files[] 与 ledger 一致 | `backup_v3_default_copies...`、`backup_manifest_matches...` | PASS |
| journal/marker/quarantine pending 中止 | `backup_v3_creator_rejects_active_marker_and_oversized_ledger`、既有 v2 pending 测试 | PASS |
| ledger 超限/损坏/symlink/hardlink/路径替换/读错 | `backup_v3_creator_rejects_active_marker_and_oversized_ledger`、`source_reader_rejects_hardlink...`、`backup_final_ledger_recheck_uses_injected_fsops` | PASS |
| 锁/输出越界/发布前变化 | `backup_v3_absent_to_present_and_nonplain_ledger_fail_closed`、`backup_requires_matching_active_root_lock`、`backup_refuses_output_inside_agents` | PASS |
| dir_sync/file_fsync_only 都生成 v3 | `backup_v3_dir_sync_manifest_and_zero_byte_existing_ledger`（dir_sync）；Windows 默认 file_fsync_only | PASS |
| 自验证失败不发布 | `creator_self_verification_failure_does_not_publish` | PASS |

## 9.5 Export v3 Creator

| 要求 | 测试证据 | 状态 |
|---|---|---|
| 根 ledger 缺失/空 → 空 payload | `export_v3_absent_ledger_...` | PASS |
| A/B 交错只留 A 原始行 | `export_v3_interleaved_ledger_keeps_only_a_raw_lines` | PASS |
| 完整根账本先验证 | `export_v3_filters...`、parser | PASS |
| 两次扫描间其他 Agent append 中止 | `export_aborts_when_other_agent_appends_between_scans` | PASS |
| source journal/marker/quarantine pending | `export_v3_source_active_marker_blocks`、既有 journal/quarantine 测试 | PASS |
| 其他 Agent pending 不阻断 | `export_v3_other_agent_pending_does_not_block_source_export` | PASS |
| 根账本两次扫描间替换/截断/损坏/超限 | `export_aborts_on_replace_truncate_corrupt_oversize_between_scans`、`export_detects_true_inode_replacement_between_scans` | PASS |
| lock 初始/发布前检查、不修改 root | `export_aborts_when_root_lock...`、`export_rechecks_lock...`、`export_does_not_mutate_source...` | REF |
| memories.jsonl v2 格式/统计 | `export_v2_*`、`export_v3_filters...` | REF |

## 9.6 v1/v2 兼容与 CLI

| 要求 | 测试证据 | 状态 |
|---|---|---|
| 既有 v1/v2 正反 fixture | `backup-v2.test.ts`、`export-v2.test.ts`、`export_v1_archive_remains_valid` | PASS |
| CLI 默认 3 | `cli_backup_verify_accepts_valid_archive`（v3 输出）；create 默认 v3 | PASS |
| CLI 显式 `--format-version 2` | `cli_backup_create_explicit_v2_and_verify`、`cli_export_create_explicit_v2_and_invalid_version` | PASS |
| 非法/重复版本参数 | `cli_export_create_explicit_v2_and_invalid_version` | PASS |
| v2 创建遇非空历史拒绝 | `v2_creators_refuse_nonempty_history` | PASS |
| CLI verify v1/v2/v3 版本/ledger 摘要 | `tests/cli-verify-matrix.test.ts`：Backup 与 Export 各三条参数化用例，逐版本断言 `format: … version: N` 与 ledger 摘要（v1/v2 `unavailable_in_1a`，v3 `included; count 0; 0 bytes; durability …`）；v1 由 fixture 构造，v2/v3 走真实创建 | PASS |
| 不改写历史 fixture | 源码未改 fixture；测试回归通过 | PASS |

## 结论（唯一权威结论）

- §9.1–§9.6 全部要求均已达到 PASS 或 REF（逐条证据见上表）。
- §9.7 Linux 正式记录见 `docs/linux-ci.txt`：Ubuntu 24.04.5 / Node 24.21.0 / pnpm 11.28.5，
  `pnpm test` 与 `pnpm test:single` 均为 501 项 / 500 通过 / 0 失败 / 1 跳过（Windows 专属路径语义）。
- 仅存的 REF：CLI verify 的 v1 归档必须由 fixture 构造（生产 CLI 明确拒绝创建 v1），
  因此该路径覆盖的是「验证」而非「创建」；版本与 ledger 摘要断言已在
  `tests/cli-verify-matrix.test.ts` 中补齐。
- 本矩阵只有这一份结论；旧版的 PARTIAL/MISSING 清单已移入附录 A，**不得再作为当前状态引用**。

---

## 附录 A：历史覆盖状态（已被上方最终矩阵取代，仅存档）

以下内容是矩阵早期版本的记录，保留原因仅是审计可追溯；其中的 PARTIAL/MISSING 判定
**不代表当前状态**，当前状态一律以上方 §9.1–§9.6 与结论为准。

- 5.1 列出的新增测试曾使以下项升级：多 Agent Backup v3 正例、`dir_sync`、v3 unknown top-level、active marker、Creator 自验证失败、Export A/B 交错、其他 Agent pending、CLI 显式 v2/非法/重复参数、精确 16 MiB 合法边界。
- 5.2 当时剩余项：parser seq=0/跳号/真正倒退、Export v3 专属 ledger 元数据与 payload 多/少文件、历史 Persona 缺失、Backup absent→present 竞争与 symlink/nonplain Creator、Export 真正 inode replacement、CLI Export v1/v2/v3 完整摘要、Linux Node >=22.18 正式记录。
  → 其中 Export v3 payload 多/少文件、CLI 三版本摘要、Linux 正式记录在本轮已关闭。
- 旧版结论曾写「不得以 496 项全量测试通过推导 §9 全覆盖」——该提醒在当时成立，现以 §9.1–§9.6 的逐条证据替代。
- 旧版曾列出「明确未覆盖或仅部分覆盖」：多 Agent v3 Backup fixture、Export 其他 Agent 行拒绝、`dir_sync` 正例、active marker pending、精确 16 MiB 合法边界、CLI 显式 v2/版本参数、Export 其他 Agent pending 不阻断——上述各项现已全部转为 PASS/REF。
