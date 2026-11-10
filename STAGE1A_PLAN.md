# 阶段 1a 计划（从阶段 0.5 交接）

- **前提**：阶段 0.5 已按 v0.4 报告在限定范围内验收（删除日志 fail-closed、文件身份 BigInt、`markIndexed` 严格化、扫描标签修正）。
- **本轮不做**：不动 1b 的四件事——tombstone、索引事务 ID/活跃事务标记、真实子进程崩溃测试、partial 只读视图。孤儿隔离文件诊断也留给 1b 的 `memory doctor`。

---

## 一、1a 的范围

对应 v0.9 §11「阶段 1a：单 Agent 本地记忆核心」：

1. 数据契约：`schema_version`、`origin`、`content_class`、`classified_by`、`certainty`、`source_refs`、`status`、`supersedes`、`sensitivity`。
2. `kind` 收敛为 `event` / `lesson`，旧卡只读投影。
3. `create / read / list / search / archive / rebuild_index / export / backup` 基础接口。
4. 最小 `FsOps` 接口 + 故障注入点（先定接口，再替换调用）。
5. 单写者实例锁（含空锁重试、`lock status`、`lock break --force`）。
6. backup 写闸门 / export 已提交视图。
7. 审查包正式模式（已有，补齐 commit 绑定）。

---

## 二、任务顺序（每项一轮交付 + 一个审查包）

### 1a-1 数据契约冻结与只读投影

- **做什么**：定义新字段与旧卡映射；读取路径产出投影视图，**不写回磁盘**。
- **不改**：卡片文件格式、写入路径。
- **验收**：旧卡可读、字段投影正确、文件字节不变（用 digest 比对）。
- **测试**：`legacy_card_projection_preserves_bytes`、`kind_maps_to_event_or_lesson`、`certainty_defaults_to_uncertain_when_unknown`、`legacy_kind_kept_as_tag`。

### 1a-2 新卡写入新契约

- **做什么**：`create()` 写 `schema_version` 与全部必需字段；`source_refs` 取代单个 `source_id`（旧卡读取时映射）。
- **验收**：新卡含全部字段；旧卡读取不报错；写入失败仍走现有回滚。
- **测试**：`new_card_writes_schema_version`、`source_refs_round_trip`、`old_card_reads_after_new_write`。

### 1a-3 归档（软删除）

- **做什么**：`archive(id)` 置 `status=archived`；`list/search` 默认排除；可恢复。
- **不做**：物理删除（已有隔离式删除，不动）。
- **验收**：归档卡不出现在活动视图；文件仍在；恢复后回到视图。
- **测试**：`archive_excludes_from_active_recall`、`archived_card_can_be_restored`、`archive_keeps_file_on_disk`。

### 1a-4 最小 FsOps 与故障注入基础设施

- **做什么**：把已有安全读写原语（`lstat/openRead/openExclusive/fstat/write/fsync/close/readAll/rename/unlink`）收进窄接口；生产实现调真实 fs；按 `op + at`（每操作独立 1-based 计数）注入单点故障。仅接入 `fs-safe` 原语、`LocalMemoryStore.write/read`、`indexer` 的 `writeIndex/loadIndex`；目录创建、realpath、scan、删除恢复路径不接入。
- **验收**：既有测试在默认 `nodeFsOps` 下全绿；注入 rename/fsync/openExclusive/openRead 等故障可观察到正确清理或错误传播。
- **测试**：`fault_injection_fires_on_the_nth_call_only`、`write_file_atomic_cleans_temp_when_rename_fails`、`write_exclusive_removes_owned_file_when_fsync_fails`、`create_with_failing_open_leaves_no_card`、`create_with_failing_index_replace_rolls_back_the_card`、`index_read_failure_propagates_from_injected_open_read`。

### 1a-5 单写者实例锁

- **做什么**：`<root>/.lock` 原子创建并写入 PID/nonce/时间；启动检测；`lock status`；`lock break --force` 需确认。
- **验收**：第二写者被拒；空锁限次重试后报明确错误；残留锁不按年龄自动删。
- **测试**：`second_writer_rejected`、`empty_lock_file_is_not_auto_deleted`、`lock_break_requires_confirmation`。

### 1a-6 backup / export 原型

- **做什么**：`export` 输出 JSONL（manifest + memories.jsonl）；`backup` 在写闸门内打包稳定状态。
- **验收**：导出遇活跃事务中止；备份期间拒绝新写；恢复旧备份时明确提示 tombstone 缺口（此时无 tombstone，只提示）。
- **测试**：`export_writes_jsonl_manifest`、`backup_blocks_writes`、`export_aborts_on_active_transaction`。

---

## 三、需要拍板的四项

| # | 决策 | 推荐 |
| --- | --- | --- |
| 1 | 旧 `kind` 是否迁移 | **不迁移**，只做读时投影，`legacy_kind` 以 tag 带出（详见 STAGE0_BASELINE_AUDIT §9 的映射表） |
| 2 | `content_class` 是否改名 `raw_conversation` | 新卡写新值，读取接受 `raw` 作为别名；不批量改写旧文件 |
| 3 | `sensitivity` 默认值 | 默认 `normal`，但旧卡视为 `normal` 且**不得因此放宽**任何外发闸门 |
| 4 | 锁的作用域 | 按记忆根（`<root>/.lock`）而非按 Agent，避免同一库多 Agent 并发写 |

---

## 四、记录习惯（本轮已改）

从 1a 起，每轮 Windows 验证记录包含：

```
commit:        <git HEAD>
source_sha256: <对所有 tracked 文件按 "sha256  path" 排序后的整体哈希>
```

已写入 `docs/pnpm-verify.txt` 的 CURRENT 区块。这样测试日志、交付说明与打包 manifest 可以指向同一个代码快照，回应 v0.4 §2.3 的可追溯性问题。

---

## 五、交付节奏

- 每个 1a 子任务：独立提交 → 完整测试 + typecheck → 一个审查包（REVIEW.md = 该轮交付说明）。
- 不把多个子任务塞进一个包，除非它们共享同一组测试。
- 每轮结束记录历史批次，不覆盖旧日志。

---

## 六、1a-6 子阶段与文档归档（2026-11-04）

1a-6 按复审建议拆分为四段，按顺序交付：

1. **1a-6.1**：容器格式、ZIP 严格验证器、Backup/Export manifest schema（当前进行中，契约见 `docs/ARCHIVE_FORMAT_v1.md`）
2. **1a-6.2**：根级一致性 Backup 创建器（持有 `AgentLock`、每 Agent 恢复前置检查、policy 快照）
3. **1a-6.3**：单 Agent 乐观 Export（不写盘、双扫描、JSONL）
4. **1a-6.4**：CLI、verify 接入与文档收尾

已归档的架构与计划文档：

- `docs/adr/ADR-AGENT-IDENTITY-001.md`：Agent 身份连续性 ADR（v0.4；身份与模型/终端/会话分离、主人格/子人格、零记忆 Agent、空根合法、分叉新 ID、身份不等于权限）
- `docs/STAGE1A_06_PLAN_ADDENDUM.md`：1a-6 计划补充（零记忆 Agent、空根 Backup、tombstone 0 字节）
- `docs/ARCHIVE_FORMAT_v1.md`：备份/导出 v1 格式契约
---

## 七、下一阶段：1a-7 Identity & Workspace（已采纳，设计待复审）

依据 2026-11-07 复审决议，阶段顺序正式调整为 **1a-7 → 1b → 1c**；v0.9 计划书保留为历史基线，变更记录见 `docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md`。

1a-7 范围：**一个 Agent、一个主人格、多个子人格**；`workspace.json`（身份 + 人格注册表）、根级 `workspace-registry.json`、legacy 六态判定、显式初始化/迁移、卡片 schema v2（`persona_id`）、Backup v2 / Export v2；身份分化整体延期。

**实施顺序（第三轮复审后统一）**：Backup v2 Creator/Verifier → Workspace/Registry → **Export v2 Creator/Verifier** → 完整 schema v2 读写并启用 v2 卡片写入 → CLI 与回归测试。v2 parser/serializer 可提前写，但在 Backup 与 Export 都支持前禁止生产写入 v2 卡；Export v2 不得与卡片 v2 合并成一步。

设计文档：

- `STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md`：Workspace、人格注册表、Session 绑定、并发、legacy、边界；
- `STAGE1A_07_BACKUP_V2_COMPAT.md`：Backup v2 兼容设计；
- `STAGE1A_07_TEST_PLAN.md`：测试矩阵；
- `docs/adr/ADR-AGENT-IDENTITY-002.md`：Agent Persona Model（v1.2，取代旧分支/分化设计）；
- `docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md`：阶段顺序与迁移说明。

**设计复审通过前不修改业务代码、不启用 Backup v2。**
