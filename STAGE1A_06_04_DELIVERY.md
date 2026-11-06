# 阶段 1a-6.4 交付：CLI Backup / Export / Verify

- **版本**：2026-11-06
- **依据**：`STAGE1A_06_04_CLI_DESIGN.md` 与设计复审 v0.1 的四项补充约束
- **范围**：parser 的 USAGE 退出码、`backup create|verify`、`export create|verify`、帮助与文档
- **未做**：restore/import、tombstone、加密、增量、完整工作空间导出、修改核心 Backup/Export/Verify 语义

---

## 一、实现内容

### 1.1 退出码与参数

- 新增 `UsageError`（`src/core/errors.ts`，code `USAGE`），顶层 catch 映射为 **exit 2**；
- 现有 `ValidationError` 仍为 exit 1，已有命令行为不变；
- 新命令（`backup` / `export`）使用**命令级参数 allowlist**：

| 子命令 | 允许参数 |
| --- | --- |
| `backup create` | `--root`、`--out` |
| `backup verify` | `--file` |
| `export create` | `--root`、`--agent`、`--out` |
| `export verify` | `--file` |

- 拒绝未知 flag、重复 flag、重复/未知子命令、额外位置参数 → `USAGE` / exit 2，且**不创建锁文件、不产出归档**；
- `lock status|break` 与既有命令保持原行为。

### 1.2 锁矩阵（已实现）

| 命令 | CLI 独占锁 | 实现 |
| --- | --- | --- |
| `backup create` | **是** | case 内 `AgentLock.acquire` → 传句柄给 `createRootBackup` → `finally` 释放并检查返回值 |
| `backup verify` | 否 | 只读 `--file` |
| `export create` | **否** | 直接 `createAgentExport`，由 API 做乐观锁检查 |
| `export verify` | 否 | 只读 `--file` |

- `LOCK_EXEMPT` 增加 `backup`、`export`；**绝不**让通用包装器替这两个命令取锁；
- Backup 释放失败时输出 `[LOCK]` 警告并返回 1（成功命令不伪装成 0）。

### 1.3 Verify 的有界读取

新增 `src/backup/read-archive.ts`：

- 用 `openSync` + `fstatSync` 检查：普通文件、非符号链接、`nlink === 1`；
- 读取前按 `ARCHIVE_LIMITS.maxArchiveBytes`（600 MiB，默认参数）拒绝超限文件，**不会先分配大 Buffer**；
- 按 fstat 大小精确分配并循环读满；读完后多读 1 字节检测"读取期间变大"；
- 失败路径统一关闭 fd。

### 1.4 成功摘要

- `backup create`：输出 `backup written`、agents/memories（legacy、v1 合计）、**动态 policy 状态**（`included (restore requires explicit opt-in)` / `not included`）、删除账本缺口、明文提示；
- `export create`：输出 `export written`、agent、memory 数（legacy/v1、active/superseded/archived）、**非原子快照**提示、删除账本缺口；
- `verify`：区分 `archive entries`（ZIP 条目总数）、`payload files`（manifest.files 数）、`payload bytes`（payload 合计）；`tombstone payload` 与 `deletion history: unavailable_in_1a` 明确并列；`valid: true` 后附"结构/哈希通过不代表可安全恢复"。

---

## 二、测试（新增 13 条，合计 270）

`cli_backup_create_writes_archive`、`cli_backup_create_rejects_existing_output`、`cli_backup_create_lock_conflict`、`cli_backup_policy_summary_is_dynamic`、`cli_backup_verify_accepts_valid_archive`、`cli_verify_rejects_corrupted_archive`、`cli_verify_does_not_require_root_or_agent`、`cli_verify_rejects_oversized_archive_before_reading`、`cli_export_create_writes_outside_root`、`cli_export_create_aborts_when_locked`、`cli_export_create_rejects_output_inside_root`、`cli_usage_errors_exit_two_without_side_effects`、`cli_help_lists_backup_and_export`。

关键断言：

- backup 成功后 root 无 `.lock`（已释放），归档通过 `verifyArchive`；
- export 成功后 root **无** `.lock`（证明未被 CLI 加锁）；
- verify 在空 cwd 运行不创建任何文件；损坏归档 exit 3；
- 未知/重复参数、未知/重复子命令、缺 `--out` 均 exit 2 且无副作用；
- 有界读取在 16 字节上限下拒绝 64 字节文件。

### 实测（Windows 11 / Node 24.21.0，同一轮）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 270 / pass 266 / fail 0 / skipped 4
```

---

## 三、已知限制

1. **`--json` 未实现**：复审建议先不定义半稳定的 JSON schema，本轮四命令均为人类可读输出。
2. **Verify 退出码 3 只表示归档结构/哈希失败**：读取失败（文件不存在、超限、非普通文件）仍是 exit 1。
3. **Export 仍是乐观双扫描**：不阻止写入，不检测绕过 `AgentLock` 的外部写入；帮助已明确。
4. **tombstone 为空占位**：不提供删除历史、防复活或 restore/import。
5. `backup create` 的锁释放失败警告会同时出现在成功与失败路径；失败路径保留原退出码。

## 四、改动文件

| 文件 | 改动 |
| --- | --- |
| `src/core/errors.ts` | 新增 `UsageError`（`USAGE`） |
| `src/cli.ts` | 新命令分派、严格参数校验、USAGE 退出码、help |
| `src/backup/read-archive.ts` | 有界、防链接的归档读取 |
| `tests/cli-backup-export.test.ts` | 13 条 CLI 回归 |
| `scripts/run-tests.ts` | 注册新测试 |
| `STAGE1A_06_04_CLI_DESIGN.md` | 并入复审四项约束 |
| `STAGE1A_06_03_DELIVERY.md` | 删除过期的"最终锁检查无测试"条目 |

## 五、请重点检查

1. `LOCK_EXEMPT` 同时豁免 `backup`/`export` 是否足够清晰，还是应改为显式白名单字段。
2. Verify 的 `archive entries` 是否应排除目录条目（当前 writer 不生成目录条目，因此等于文件数）。
3. Backup 释放失败返回 1 的策略是否合适（成功但锁状态不确定）。
