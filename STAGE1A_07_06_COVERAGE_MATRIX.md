# Stage 1a-7.6 覆盖矩阵

**状态说明**：`PASS_EXISTING` = 已有测试覆盖；`PASS_E2E` = 1a-7.6 新增系统级测试覆盖；`DEFERRED_BY_SCOPE` = 当前阶段明确不实现/无历史可执行件；`NEEDS_DECISION` = 待用户决定。

| ID | 对应断言 | 测试文件 / 名称 | 证据 | 状态 | 备注 |
|---|---|---|---|---|---|
| I1 | 初始化结构 / agent_id / main | `workspace-init.test.ts` `workspace_init_creates_minimal_workspace_and_registry` | workspace.json + registry + main | PASS_EXISTING | |
| I2 | 子 Persona 不产生新 Agent | `e2e-system.test.ts` `e2e3_persona_sessions_keep_sources_separate`（fixture） | fixture 在同一 agent_a 下注册 research/writer，未创建新 Agent 目录 | DEFERRED_BY_SCOPE | 生产 Persona 创建未实现；fixture 仅验证结构性不变量 |
| I3 | 非法/重复 Persona 拒绝 | `workspace-init.test.ts` `workspace_init_main_persona_cannot_be_disabled`；`cli-readonly.test.ts` `persona_list_rejects_duplicate_or_invalid_persona` | parser + CLI 拒绝 | PASS_EXISTING | |
| I4 | 两 Agent 同模型仍独立 | `backup-create.test.ts` `backup_includes_all_agents_in_root` | 两个 agent 目录与独立计数 | PASS_EXISTING | |
| I5 | 普通写入不改 Workspace | `schema-v2.test.ts` `v2_create_writes_schema_v2_and_persona` | 创建只写卡；Workspace 仍为原字节 | PASS_EXISTING | |
| I6 | 缺 main / main 非 active 非法 | `workspace-init.test.ts` `workspace_init_main_persona_cannot_be_disabled` | parser 拒绝 | PASS_EXISTING | |
| S1 | fake host binding 不可被普通参数覆盖 | `e2e-system.test.ts` `e2e3_persona_sessions_keep_sources_separate`；`write-authorization.test.ts` `legacy_maintenance_cannot_bypass_tty_and_root_lock` | 显式 binding map；`CreateMemoryInput` 不接受 persona | PASS_E2E | 不代表生产 Adapter / Session Binding 已实现 |
| S2 | 两 Session 绑定 main/research | `e2e-system.test.ts` `e2e3_persona_sessions_keep_sources_separate` | 两张卡 personaId 分别为 main/research | PASS_E2E | |
| S3 | 同一 Persona 多 Session | `e2e-system.test.ts` `e2e3_persona_sessions_keep_sources_separate` | session_main / session_main_2 均写 main | PASS_E2E | |
| S4 | 未绑定 Session 拒绝写卡 | `schema-v2.test.ts` `v2_create_requires_trusted_session` | `SecurityError`，无文件 | PASS_EXISTING | |
| S5 | Session 不写入卡片 | `e2e-system.test.ts` `e2e1_init_v2_read_search_backup_export`、`e2e3...` | 卡片/JSONL 不含 session_id | PASS_E2E | |
| S6 | fake 上下文切换不改旧卡 | `e2e-system.test.ts` `e2e4_persona_source_is_immutable_across_status_and_export` | main/research 卡来源不变 | PASS_E2E | |
| M1 | v2 写入记录 personaId | `schema-v2.test.ts` `v2_create_writes_schema_v2_and_persona` | meta/personaId | PASS_EXISTING | |
| M2 | Legacy/v1 无 personaId | `e2e-system.test.ts` `e2e2_legacy_v1_v2_mixed_backup_export_and_updates` | view.personaId undefined | PASS_E2E | |
| M3 | 更新不得改 personaId | `schema-v2.test.ts` `v2_archive_preserves_persona_and_schema` | status 更新保留 | PASS_EXISTING | 无通用 persona 更新接口 |
| M4 | 无显式写入不生成长期记忆 | 无 session-end 写入路径 | 源码无会话结束自动写卡路径，未构造运行时测试 | DEFERRED_BY_SCOPE | 结构性约束；缺少 session-end 运行时测试 |
| M5 | Export meta.personaId 与源卡一致 | `e2e-system.test.ts` `e2e1...`、`e2e2...` | JSONL personaId | PASS_E2E | |
| M6 | View/list/search 保留来源 | `e2e-system.test.ts` `e2e1...` | view/search personaId | PASS_E2E | |
| M7 | Persona 配置变化不改历史来源 | `schema-v2.test.ts` `v2_archive_preserves_persona_and_schema` | 仅验证 archive/unarchive 不改 persona；无配置修改接口 | DEFERRED_BY_SCOPE | 生产 Persona 配置修改功能未实现 |
| C1 | 根锁串行 | `write-authorization.test.ts` `memory_service_create_requires_root_lock`；`lock.test.ts` `second_writer_rejected` | 第二写者 `LockError` | PASS_EXISTING | |
| C2 | 同卡并发冲突 | `archive.test.ts` `archive_rejects_replaced_target_without_overwriting_it` | 替换目标被拒绝 | PASS_EXISTING | |
| C3 | 读并发/不隐式改写 | `recovery-lock.test.ts` `read_does_not_mutate_pending_deletion_journal_without_lock` | pending 读取拒绝且文件不变 | PASS_EXISTING | |
| C4 | 锁释放失败不报成功 | `lock.test.ts` `release_does_not_remove_a_replaced_lock`；CLI 锁警告测试 | release false + `[LOCK]` | PASS_EXISTING | |
| B1 | 历史 Backup v1 valid | `backup-archive.test.ts` `archive_verify_accepts_our_stored_zip_format` | format_version 1 manifest | PASS_EXISTING | |
| B2 | Backup v2 Workspace/Registry valid | `backup-v2.test.ts` `backup_v2_initialized_workspace_roundtrip` | valid + registry | PASS_EXISTING | |
| B3 | Legacy/零记忆合法 | `backup-v2.test.ts` `backup_v2_uninitialized_agent_with_registry`；`backup-create.test.ts` `backup_supports_zero_memory_agent_and_empty_root` | present:false / 0 记忆 | PASS_EXISTING | |
| B4 | 缺失/hash 不符 invalid | `backup-v2.test.ts` `backup_rejects_workspace_hash_mismatch`、`backup_v2_verifier_rejects_registry_hash_mismatch` | invalid | PASS_EXISTING | |
| B5 | agent_id 不一致 invalid | `backup-v2.test.ts` `backup_v2_verifier_rejects_workspace_payload_for_undeclared_agent`；`export-v2.test.ts` `export_v2_verifier_rejects_meta_agent_id_mismatch` | undeclared/mismatch | PASS_EXISTING | |
| B6 | main 缺失/未注册 invalid | `workspace-init.test.ts` `workspace_init_main_persona_cannot_be_disabled`；`backup-v2.test.ts` `backup_invalid_workspace_is_integrity_error` | parser/creator 拒绝 | PASS_EXISTING | |
| B7 | Persona 重复/非法/status invalid | `cli-readonly.test.ts` `persona_list_rejects_duplicate_or_invalid_persona`；workspace parser | 拒绝 | PASS_EXISTING | |
| B8 | 未知键/字段拒绝 | `backup-v2.test.ts` `backup_v2_verifier_rejects_unknown_manifest_field`；`export-v2.test.ts` `export_v2_verifier_rejects_unknown_manifest_field` | invalid | PASS_EXISTING | |
| B9 | 未知目录/条目中止 | `backup-create.test.ts` `backup_rejects_unknown_authoritative_root_entry`、`backup_rejects_unknown_memory_file` | 指名中止 | PASS_EXISTING | |
| B10 | Creator 自检失败不发布 | `backup-create.test.ts` `backup_manifest_matches_all_payload_bytes_and_sha256`；`export-create.test.ts` 自检相关 | 先 verify 后 publish | PASS_EXISTING | |
| B11 | 空 root/全 Legacy/零记忆 | `backup-archive.test.ts` `backup_allows_zero_memory_agent_and_empty_root`；`backup-create.test.ts` 组合 | valid | PASS_EXISTING | |
| B12 | 迁移后 Backup valid 字节不变 | `workspace-init.test.ts` `workspace_init_backup_v2_integration`、`workspace_migrate_preserves_legacy_data` | valid + bytes | PASS_EXISTING | |
| L1 | 无 Workspace 仅为候选 | `cli-readonly.test.ts` `agent_list_reports_initialized_and_uninitialized` | uninitialized | PASS_EXISTING | |
| L2 | 显式迁移不覆盖旧数据 | `workspace-init.test.ts` `workspace_migrate_preserves_legacy_data` | identity/current/memories 保留 | PASS_EXISTING | |
| L3 | 迁移幂等/不一致报错 | `workspace-init.test.ts` `workspace_init_is_idempotent...`、`workspace_migrate_rejects_hash_mismatch` | idempotent / error | PASS_EXISTING | |
| L4 | Registry 前中断为 unregistered | `workspace-init.test.ts` `migrate_registry_write_failure_leaves_unregistered_workspace` | workspace 保留未登记 | PASS_EXISTING | |
| L5 | 旧卡 Persona 为 null / 不改写 | `e2e-system.test.ts` `e2e2...` | legacy/v1 personaId undefined；字节不变 | PASS_E2E | |
| A1 | agent list 只读/不创建 root | `cli-readonly.test.ts` `agent_list_root_absent_does_not_create_root`、`read_only_commands_are_zero_write...` | 零写入快照 | PASS_EXISTING | |
| A2 | agent status 异常/不写 | `cli-readonly.test.ts` `agent_status_reports_all_exceptional_states`、`agent_status_root_state_fix_is_zero_write` | 状态 + 快照 | PASS_EXISTING | |
| A3 | persona list 真实注册表/非法拒绝 | `cli-readonly.test.ts` `persona_list_lists_main_active_and_disabled`、`persona_list_rejects_missing...` | 列表/拒绝 | PASS_EXISTING | |
| A4 | 未实现命令明确提示 | `cli-readonly.test.ts` `persona_reserved_commands_are_explicitly_unimplemented` | not implemented + 快照 | PASS_EXISTING | |
| R1 | v2 创建 schema/persona | `schema-v2.test.ts` `v2_create_writes_schema_v2_and_persona` | disk/meta | PASS_EXISTING | |
| R2 | v2 读取不降级 | `e2e-system.test.ts` `e2e1...`；`schema-v2.test.ts` `v2_create...` | meta 2/persona | PASS_EXISTING | |
| R3 | 状态更新保留字段 | `schema-v2.test.ts` `v2_archive_preserves_persona_and_schema` | 重解析 | PASS_EXISTING | |
| R4 | v1 更新仍 v1 | `schema-v2.test.ts` `v1_update_with_trusted_session_stays_v1` | schema 1，无 persona | PASS_EXISTING | |
| R5 | 修改 v2 persona 被拒 | 无通用 persona 更新接口；`v2_archive...` 保留 | 输入不接受 persona | PASS_EXISTING | 无 API 可修改 |
| R6 | 缺 persona 拒绝 | `schema-v2.test.ts` `v2_parser_rejects_unknown_field_and_missing_persona` | ValidationError | PASS_EXISTING | |
| R7 | 未知 front matter 拒绝 | 同上 | ValidationError | PASS_EXISTING | |
| R8 | 未知 schema_version 拒绝 | `export-v2.test.ts` `export_v2_creator_rejects_unknown_schema_version` | 拒绝，不计 legacy | PASS_EXISTING | |
| R9 | Export record_format/v2_count | `e2e-system.test.ts` `e2e2...`；`export-v2.test.ts` | JSONL/count | PASS_E2E | |
| R10 | Backup 三计数和 | `e2e-system.test.ts` `e2e2...` | 1+1+1=3 | PASS_E2E | |
| W1 | 无条目无 Workspace 候选 | `cli-readonly.test.ts` `agent_list_reports_initialized_and_uninitialized`；`backup_v2_uninitialized...` | uninitialized + backup | PASS_EXISTING | |
| W2 | 有 Workspace 无条目 | `backup-v2.test.ts` `backup_rejects_unregistered_workspace`；CLI list | 中止/异常 | PASS_EXISTING | |
| W3 | 有条目 Workspace 缺失 | `backup-v2.test.ts` `backup_rejects_registered_agent_missing_workspace`；CLI status | 中止/missing | PASS_EXISTING | |
| W4 | hash 不符 | `backup-v2.test.ts` `backup_rejects_workspace_hash_mismatch`；CLI corrupt | invalid | PASS_EXISTING | |
| W5 | Registry 缺失全无 Workspace | `backup-v2.test.ts` `backup_v2_pre_workspace_root_is_valid`；CLI list | pre root valid | PASS_EXISTING | |
| W6 | Registry 缺失有 Workspace | `backup-v2.test.ts` `backup_rejects_workspace_without_registry`；CLI list | 中止/异常 | PASS_EXISTING | |
| W7 | Workspace 删除后 CLI 异常不重建 | `cli-readonly.test.ts` `agent_status_reports_all_exceptional_states`、零写入快照 | missing + 不变 | PASS_EXISTING | |
| W8 | Registry 多余条目 Verifier invalid | `backup-v2.test.ts` `backup_rejects_registry_entry_for_missing_agent` | invalid | PASS_EXISTING | |
| W9 | initialized 缺 Workspace/Registry invalid | `backup-v2.test.ts` `backup_v2_verifier_rejects_initialized_agent_without_registry` | invalid | PASS_EXISTING | |
| W10 | present:false + v2_count>0 invalid | `backup-v2.test.ts` `backup_v2_verifier_rejects_v2_count_on_non_initialized_agent` | invalid | PASS_EXISTING | |
| T1 | 迁移后 Workspace+Registry hash | `workspace-init.test.ts` `workspace_init_creates...`、`workspace_migrate_preserves_legacy_data` | hash 一致 | PASS_EXISTING | |
| T2 | 重复迁移幂等 | `workspace-init.test.ts` `workspace_init_is_idempotent_for_an_initialized_agent` | 幂等 | PASS_EXISTING | |
| T3 | Workspace 写后 Registry 失败 | `workspace-init.test.ts` `migrate_registry_write_failure_leaves_unregistered_workspace` | unregistered | PASS_EXISTING | FsOps 注入 |
| T4 | 只能显式 adopt | 同上 + `migrate_adopts_only_the_explicit_unregistered_agent` | adopt 后一致 | PASS_EXISTING | |
| T5 | 目标已存在拒绝 | `workspace-init.test.ts` `workspace_init_rejects_existing_agent_directory` | 不覆盖 | PASS_EXISTING | |
| T6 | 初始化/迁移与 Backup 锁串行 | `workspace-init.test.ts` `workspace_init_requires_held_lock`；`backup-create.test.ts` lock | 根锁 | PASS_EXISTING | |
| V1 | Backup v2 先于 Workspace | `backup-v2.test.ts` `backup_v2_pre_workspace_root_is_valid` | pre root valid | PASS_EXISTING | |
| V2 | 旧 v1 Creator 遇 Workspace fail-closed | 生产 v1 Creator 已移除 | 该历史入口不存在 | DEFERRED_BY_SCOPE | 不重新引入 v1 Creator |
| V3 | v2 卡前 v2_count=0 / v1 valid | `backup-v2.test.ts` 零/未初始化；`backup-archive.test.ts` v1 | count 0 + v1 valid | PASS_EXISTING | |
| V4 | 错误部署顺序旧 Creator fail-closed | 生产 v1 Creator 已移除 | 无历史可执行件 | DEFERRED_BY_SCOPE | 同上 |
| V5 | Export v1/v2 互不误判 | `export-v2.test.ts` `export_v1_archive_remains_valid`；当前 v2 verifier | 各自 valid | PASS_EXISTING | |
| V6 | v2 归档被旧 Verifier 拒绝 | 旧 Verifier 未保留 | 无历史可执行件 | DEFERRED_BY_SCOPE | 当前 v2 verifier 按版本分支 |
| V7 | v2 写入前 Export v2 可用 | `export-v2.test.ts` `export_v2_zero_records_has_empty_jsonl_and_zero_counts` | v2_count=0 valid | PASS_EXISTING | |
| V8 | 旧导出路径遇 v2 卡拒绝 | 旧导出路径未保留 | 无历史可执行件 | DEFERRED_BY_SCOPE | 当前 Creator 直接输出 v2 |
| P1 | 模型 persona/agent 输入无效 | `schema-v2.test.ts` `v2_create_rejects_disabled_persona`（输入 persona 被忽略）；`write-authorization.test.ts` | trusted session 决定来源 | PASS_EXISTING | |
| P2 | 无 TrustedSession 拒绝 | `schema-v2.test.ts` `v2_create_requires_trusted_session` | SecurityError | PASS_EXISTING | |
| P3 | 本地 Persona 创建命令 | `cli-readonly.test.ts` `persona_reserved_commands...` | 7.5 明确未实现 | DEFERRED_BY_SCOPE | 待用户决定独立子任务 |
| P4 | fake 上下文切换旧卡不变 | `e2e-system.test.ts` `e2e4...` | main/research 不变 | PASS_E2E | |
| P5 | 无绑定写 v1 拒绝 | `write-authorization.test.ts` `v1_maintenance_write_also_requires_root_lock`；CLI flag | 拒绝 | PASS_EXISTING | |
| P6 | main 停用拒绝 | `workspace-init.test.ts` `workspace_init_main_persona_cannot_be_disabled` | 拒绝 | PASS_EXISTING | |
| P7 | persona 不存在拒绝 | `schema-v2.test.ts` `v2_create_rejects_disabled_persona`；`export-v2.test.ts` unknown persona | 拒绝 | PASS_EXISTING | |
| P8 | disabled 新写拒绝/历史允许 | `schema-v2.test.ts` `v2_create_rejects_disabled_persona`；`export-v2.test.ts` `export_v2_allows_disabled_persona_on_historical_card` | 两向 | PASS_EXISTING | |
| P9 | config_ref 非法拒绝 | `cli-readonly.test.ts` `persona_list_rejects_invalid_config_ref`；workspace parser | ValidationError | PASS_EXISTING | |

## E2E 主线

| 场景 | 测试 | 结果 |
|---|---|---|
| E2E-1 新 Agent → v2 → read/search → Backup/Export | `e2e-system.test.ts` `e2e1_init_v2_read_search_backup_export` | PASS |
| E2E-2 Legacy/v1/v2 混合 | `e2e-system.test.ts` `e2e2_legacy_v1_v2_mixed_backup_export_and_updates` | PASS |
| E2E-3 多 Persona/Session 来源隔离 | `e2e-system.test.ts` `e2e3_persona_sessions_keep_sources_separate` | PASS |
| E2E-4 Persona 来源不变 | `e2e-system.test.ts` `e2e4_persona_source_is_immutable_across_status_and_export` | PASS |
| E2E-5 锁/并发/恢复 | `write-authorization.test.ts`、`recovery-lock.test.ts`、`lock.test.ts`、`archive.test.ts` | PASS_EXISTING |
| E2E-6 CLI 零写入 | `cli-readonly.test.ts` 26 条（含零写入快照） | PASS_EXISTING |

## 明确未覆盖 / 待决

- `P3`：7.5 已明确 `persona create/disable` 未实现，本阶段不得新增；待用户决定是否另立子任务。
- `V2/V4/V6/V8`：历史 v1 Creator / 旧 Verifier 未保留在生产代码，无历史可执行件；不以当前代码伪造旧版本通过。
- `M4`：无 session-end 自动写入路径，属于结构性约束；未构造运行时测试，状态为 DEFERRED_BY_SCOPE。
- I2：Persona 仅通过测试 fixture 注册，不代表生产 Persona 管理命令已实现；状态标为 DEFERRED_BY_SCOPE。
- M7：只有 archive/unarchive 保留 persona 的测试；没有生产 Persona 配置修改接口，配置变化场景延期。
