# 阶段 1a-6.4 第一项：CLI 命令设计与调用路径盘点

- **版本**：2026-11-06
- **性质**：只读盘点与设计；**本轮不修改业务代码、不新增命令、不改 parser**
- **依据**：`AgentMemory_STAGE1A_06_04_FIRST_TASK_v0.1.md`；已验收的 1a-6.1/6.2/6.3 代码
- **结论先行**：新增 `backup create|verify` 与 `export create|verify`；`backup create` 显式持锁并传句柄，`export`/`verify` **必须**从现有通用加锁包装器中豁免。

---

## 一、当前 CLI 盘点（源码证据）

### 1.1 命令树与分派

`src/cli.ts` 是一个 `switch (command)`（`src/cli.ts:86`），没有子命令层；`lock` 通过特例支持 `status|break`（`src/cli.ts:33-43`，`273-305`）。

| 命令 | 参数（除 `--root` 外） | 加锁 | 源码 |
| --- | --- | --- | --- |
| `init` | `--agent` | 是 | `87-96` |
| `write` | `--agent --kind --title (--source\|--source-refs) --content-class (--body\|--body-file)` | 是 | `98` 起 |
| `read` | `--agent --id [--json]` | 是 | 后续 |
| `list` | `--agent [--json] [--include-archived]` | 是 | 后续 |
| `archive` / `unarchive` | `--agent --id` | 是 | 后续 |
| `delete` | `--agent --id` | 是 | 后续 |
| `reindex` | `--agent` | 是 | 后续 |
| `search` | `--agent --query [--include-archived]` | 是 | `200-211` |
| `policy` | `[--set key=true\|false]` | 是 | `213-226` |
| `pack` | `--project --out --include --review [--test-results] [--allow-flagged --allow-reason]` | **否** | `228-271` |
| `lock` | `status` / `break --force --reason [--expect-nonce]` | **否**（自身管理锁） | `273-305` |
| 未知/空 | — | 是（先取锁，再打印 usage） | `307-327` |

### 1.2 参数解析

- `parseArgs()`（`src/cli.ts:28-59`）：第一个 token 是命令；其余必须 `--flag`；
- 布尔标志集合：`json/help/include-archived/force`（`:23`）；
- 其余标志必须带值，值不能以 `--` 开头；不支持 `--key=value`、`--` 终止符、短选项；
- 位置参数默认报错，唯一例外是 `lock status|break`（`:33-43`）；
- `required()` / `optional()`（`:61-72`）。

### 1.3 根路径与 Agent

- `--root` 可选；`MemoryService` 内 `resolveMemoryRoot()` 解析默认根（`src/cli.ts:74-76`）；
- `--agent` 对多数命令必填（`required(args,'agent')`）；
- `policy`、`pack`、`lock` 不需要 `--agent`。

### 1.4 统一加锁包装

`main()`（`src/cli.ts:78-85`）：

```ts
const lock = LOCK_EXEMPT.has(command) ? null : AgentLock.acquire(optional(args,'root'), { command });
try { switch (command) { ... } } finally { if (lock) { const released = lock.release(); if (!released) console.error('[LOCK] ...'); } }
```

- 豁免集：`'' / help / lock / pack`（`:26`）；
- 每命令**先取锁再分派**，`finally` 释放并检查返回值（`:328-341`）；
- 锁 acquire/release 实现在 `src/core/lock.ts:157`（`acquire`）、`:221`（`release`）、`:235`（`assertHeldFor`）。

### 1.5 退出码与错误输出

- 顶层 `try/catch`（`src/cli.ts:344-359`）：打印 `[CODE] message` 与 `details[]`，`process.exitCode = 1`；
- 未知命令在 `default` 返回 `2`（`:326`），但**取锁发生在分派之前**；
- 已知错误码（`src/core/errors.ts`）：`VALIDATION`、`SECURITY`、`POLICY`、`UNTRUSTED_FILE`、`INTEGRITY`、`PARTIAL_COMMIT`、`JOURNAL_CORRUPT`、`RECOVERY_INCOMPLETE`、`NOT_FOUND`、`LOCKED`；
- 目前**没有** usage 专用退出码；所有参数错误都是 `VALIDATION` → `1`。

### 1.6 输出路径与覆盖

- 仅 `pack` 处理输出目录（`review/review-pack.ts`），与备份/导出无关；
- Backup/Export 的 API 自己处理输出（见 §二），CLI 目前完全没有这些路径。

### 1.7 命令名冲突检查

- `backup`、`export`：当前无同名命令，可用；
- `verify`：只作为子命令 `backup verify` / `export verify`，不占用顶层命令名；
- `pack` 是审查包生成，语义不同于 `backup`；`lock` 是锁管理。均不冲突。

---

## 二、三个 API 的实际契约（源码确认）

### 2.1 `createRootBackup`

`src/backup/create.ts:45`（`CreateBackupOptions`）/ `:239`（函数）

```ts
createRootBackup({ root?, outputPath, lock }): BackupManifest
```

- **必须**传入同一 root 的有效 `AgentLock`；`options.lock.assertHeldFor(root)` 在入口与发布前各一次（`:241`、`:327`）；
- 只读源目录：严格 allowlist、journal/quarantine 只读检查、`memories/` 严格枚举、原始字节拷贝；
- 写输出：目标已存在拒绝；允许写在 root 内但拒绝 `agents/`、`policy/`；自动 `mkdir` 父目录；`publishArchive()` 临时文件 + rename + 回读；
- 错误：`ValidationError`、`SecurityError`、`IntegrityError`、`JournalCorruptError`、`LockError`；发布后回读不一致抛 `IntegrityError`。
- 当前 Backup 路径**不产生** `PARTIAL_COMMIT`；CLI 仍保留该错误码的全局映射，供其他写入路径使用。

### 2.2 `createAgentExport`

`src/backup/export.ts:44` / `:193`

```ts
createAgentExport({ root?, agentId, outputPath }): ExportManifest
```

- **不获取独占锁**；内部三次 `lockStatus` 检查（初始、二次扫描后、发布前）；
- 双重扫描比较 id / digest / `record_format` / `dev+ino`；
- 源目录只读（不创建缺失的 `memories/`、`quarantine/`、index）；
- 输出**必须在 memory root 之外**；父目录必须已存在（不自动创建）；已有文件拒绝；
- 错误：`ValidationError`、`IntegrityError`、`JournalCorruptError`、`LockError`（持锁时，可重试）。

### 2.3 `verifyArchive`

`src/backup/verify.ts:447`

```ts
verifyArchive(buffer: Buffer, kind: 'agentmemory-backup'|'agentmemory-export', limits?): VerifyReport
```

- 纯内存函数，不访问文件系统、不读 memory root、不加锁；
- 返回 `{ valid, kind, errors: string[], entries: string[], manifest? }`；
- 不抛异常表示"结构无效"（读 ZIP 失败也进 `errors` 并 `valid:false`）；
- 1a 语义：tombstone 必须 0 字节；`deletion_ledger` 必须 `unavailable_in_1a`；不允许 restore 相关声明。

### 2.4 `publishArchive`

`src/backup/publish.ts:25`：

- 拒绝已存在目标；
- 父目录必须存在；
- 临时文件 + rename + 回读 SHA-256；
- rename 失败删除自己的临时文件（按身份）。

### 2.5 `AgentLock`

`src/core/lock.ts`：`acquire(root?, {command?, fsOps?})`、`release(): boolean`、`assertHeldFor(root): void`；`LOCKED` 错误含持有者信息与破锁提示。

---

## 三、命令设计

### 3.1 语法

沿用"命令 + `--flags`"风格，`backup`/`export` 使用位置子命令（与 `lock status` 同构）：

```text
backup create --root <dir> --out <file.zip>
backup verify --file <file.zip>
export create --root <dir> --agent <id> --out <file.zip>
export verify --file <file.zip>
```

- 子命令 `create|verify` 可位于 flags 之前或之后（parser 扩展方式同 `lock`）；
- `verify` 只需要 `--file`；不需要 `--root`、不需要 `--agent`；
- 不提供 `--overwrite`；不提供默认输出路径（必须显式 `--out`）；
- 可选用 `--json` 输出机器可读摘要（沿用现有布尔标志），本轮可选实现；
- **不**新增 `--force` 语义：`--force` 目前只属于 `lock break`，不得用于绕过覆盖或锁检查。

### 3.2 参数表

| 命令 | 必需 | 可选 | 说明 |
| --- | --- | --- | --- |
| `backup create` | `--out` | `--root`、`--json` | root 默认同现有规则；输出必须是文件路径 |
| `backup verify` | `--file` | `--json` | 不读 root |
| `export create` | `--agent`、`--out` | `--root`、`--json` | 输出必须在 root 之外 |
| `export verify` | `--file` | `--json` | 不读 root |

### 3.3 成功输出（最小摘要，不输出正文/策略内容）

```text
# backup create
backup written: <path>
agents: 2  memories: 5 (legacy 1, v1 4)
policy: included (restore requires explicit opt-in)
deletion ledger: unavailable_in_1a (no deletion history)
plaintext archive: contains memory text; store it safely

# export create
export written: <path>
agent: agent_a  memories: 5 (legacy 1, v1 4; active 3, superseded 1, archived 1)
note: optimistic double-scan, NOT an atomic snapshot; external writers bypassing AgentLock are not covered
deletion ledger: unavailable_in_1a (no deletion history)

# verify
archive: <path>
format: agentmemory-backup / agentmemory-export  version: 1
files: 12  payload bytes: 34567  tombstones: 0 (unavailable_in_1a)
valid: true
note: structure/hash verification only; restore/import is not implemented and this does not imply a safe restore
```

失败输出（stderr）：

```text
[LOCKED] memory root is locked (...); retry after the writer exits
  - lock file: ...
[INTEGRITY] ...
  - card.md: ...
[USAGE] missing required flag --out
```

### 3.4 Verify 失败

`verifyArchive()` 返回 `valid:false` 时逐条打印 `errors`，不输出正文；退出码见 §四。

---

## 四、退出码映射（提议）

| 退出码 | 含义 | 触发 |
| ---: | --- | --- |
| 0 | 成功 | 命令完成；verify 且 `valid:true` |
| 1 | 运行期失败 | `LOCKED`、`INTEGRITY`、`JOURNAL_CORRUPT`、`VALIDATION`、`SECURITY`、`UNTRUSTED_FILE`、`PARTIAL_COMMIT`、I/O |
| 2 | 用法错误 | 未知命令/子命令、缺少必需标志、未知标志（新命令使用 `USAGE` 错误码；现有命令保持现状） |
| 3 | 归档验证失败 | `verify` 读取成功但 `valid:false` |

实现建议：新增 `UsageError extends ValidationError`（code `USAGE`），顶层 catch 将 `USAGE` 映射为 2；其余保持 1。这样不改变现有命令的既有行为。

锁释放失败：命令本身成功但 `release()` 返回 false 时，**额外打印 `[LOCK]` 警告并返回 1**（锁状态不确定，不能宣称干净成功）；命令已失败时保留原退出码并附警告。

---

## 五、加锁矩阵与包装器交互

| 命令 | 谁加锁 | 传递锁句柄 | 访问 memory root | 修改源目录 |
| --- | --- | --- | --- | --- |
| `backup create` | **CLI 显式获取** | 是，传给 `createRootBackup` | 读 | 否（只写输出） |
| `backup verify` | 无 | 否 | 否 | 否 |
| `export create` | **无（API 内部只检查不持有）** | 否 | 读 | 否 |
| `export verify` | 无 | 否 | 否 | 否 |

### 5.1 包装器必须改动的两个点

1. `LOCK_EXEMPT` 增加 `backup`、`export`（`src/cli.ts:26`）；
2. `backup create` 在 case 内显式 `AgentLock.acquire(root, { command: 'backup create' })`，`try/finally` 释放并把句柄传给 API。

**为什么不能让通用包装器代取锁**：

- `backup create`：包装器取的锁句柄无法传给 API（`createRootBackup` 要求真实 `AgentLock`，且会 `assertHeldFor`）；
- `export create`：包装器先取锁后，API 的 `lockStatus` 会看到自己持有的锁并**中止**（自我死锁）；
- `verify`：包装器会按 `--root` 取锁（默认根！），而 verify 只有 `--file`，会在无关目录创建锁文件。

### 5.2 建议的释放写法

```ts
case 'backup': {
  // action === 'create'
  const lock = AgentLock.acquire(optional(args,'root'), { command: 'backup create' });
  let code = 0;
  try {
    const manifest = createRootBackup({ root: optional(args,'root'), outputPath: required(args,'out'), lock });
    printBackupSummary(manifest);
  } finally {
    if (!lock.release()) {
      console.error('[LOCK] warning: ... ownership was not confirmed');
      code = 1;
    }
  }
  return code;
}
```

异常路径：`finally` 仍执行释放；异常继续上抛，顶层打印 `[CODE]` 并 exit 1。

---

## 六、输出路径、覆盖与失败发布

| 关注点 | Backup | Export |
| --- | --- | --- |
| 目标已存在 | API 拒绝（`VALIDATION`） | API 拒绝 |
| 父目录不存在 | API 自动创建（`mkdir recursive`） | API 拒绝（父目录必须存在） |
| 允许在 root 内 | 是，但禁止 `agents/`、`policy/`；`<root>/backups/` 合法 | **否**，必须在 root 外 |
| 临时文件 | `publishArchive` 临时文件 + rename + 回读；失败按身份清理 | 同左 |
| 失败后残留 | 未发布则无最终文件；临时文件已清理 | 同左 |
| 覆盖已有有效备份 | 不覆盖、不删除 | 同左 |

CLI 必须原样传递这些语义，不额外"帮忙"移动/覆盖/删除文件。

---

## 七、与既有阶段的衔接

| 阶段 | 契约 | CLI 责任 |
| --- | --- | --- |
| 1a-5 单写者锁 | 根级 `AgentLock`；普通命令统一加锁 | Backup 显式持锁；Export 豁免；Verify 不取锁 |
| 1a-6.1 验证器 | `verifyArchive(buffer, kind)` 纯内存 | Verify 只读文件字节并调用它；输出错误列表 |
| 1a-6.2 Backup | 需要有效锁句柄 | CLI 提供句柄；保留 `PARTIAL_COMMIT`/`INTEGRITY` 语义 |
| 1a-6.3 Export | 乐观、不持锁、双扫描 | CLI 不加锁；帮助必须写明非原子 |
| 1a-4 FsOps | 部分注入，非完整 FsOps | 不改接口 |

---

## 八、必须写进帮助与文档的边界

1. **Export 不是原子快照**：不阻止写入，只检测遵守 `AgentLock` 的写者与双扫描可观察到的竞争；绕过锁的外部写入不在保证范围。
2. **Verify 通过 ≠ 可安全恢复**：没有 restore/import，没有 tombstone，空 tombstone 不代表"历史上没删过"。
3. **tombstone 为空占位**：`deletion_ledger` 永远是 `unavailable_in_1a`，不提供删除历史或防复活。
4. **Backup 是 root-wide，Export 是单 Agent 记忆卡**：Export 不含 identity/current/policy/attachments，不是完整工作空间迁移。
5. **明文归档**：包含真实记忆正文；不是加密、不是签名；SHA-256 只证明包与清单一致。
6. **不含 restore/import、tombstone、加密、增量、跨设备同步**。

---

## 九、建议实现顺序与测试清单

### 步骤 1：退出码与 parser 基础
- 新增 `UsageError`（`USAGE`）与顶层映射（2）；
- 扩展位置子命令：`backup|export` 接受 `create|verify`（不改变现有 `lock`）。
- 测试：未知子命令 → 2；缺 `--out` → 2；现有命令行为不变。

### 步骤 2：`backup create`
- 显式取锁 → `createRootBackup` → 摘要 → finally 释放；
- 测试：
  - `cli_backup_create_writes_archive`（输出存在、`verifyArchive` 通过）；
  - `cli_backup_create_requires_lock_and_releases`（成功后可再次取锁）；
  - `cli_backup_create_rejects_existing_output`；
  - `cli_backup_create_allows_root_backups_dir`；
  - `cli_backup_create_lock_conflict_exits_nonzero`（外部持锁 → `LOCKED`，不产出文件）；
  - `cli_backup_create_failure_leaves_no_archive`。

### 步骤 3：`backup verify` / `export verify`
- 读文件 → `verifyArchive` → 摘要/错误；
- 测试：
  - `cli_backup_verify_accepts_valid_archive`；
  - `cli_export_verify_accepts_valid_archive`；
  - `cli_verify_rejects_corrupted_archive`（exit 3，打印具体错误）；
  - `cli_verify_does_not_require_root_or_agent`；
  - `cli_verify_does_not_create_lock`（在无 root 的临时 cwd 运行，断言无 `.lock`）。

### 步骤 4：`export create`
- 不加锁 → `createAgentExport` → 摘要（含非原子提示）；
- 测试：
  - `cli_export_create_writes_outside_root`；
  - `cli_export_create_does_not_acquire_lock`（成功后 root 无 `.lock`）；
  - `cli_export_create_aborts_when_locked`（外部持锁 → `LOCKED`，无输出）；
  - `cli_export_create_rejects_output_inside_root`；
  - `cli_export_create_help_mentions_optimistic_scan`。

### 步骤 5：帮助与文档收尾
- 更新 usage 文本与 README/交付文档；
- 删除 `STAGE1A_06_03_DELIVERY.md` 中"最终锁检查没有独立测试"的过期条目（v0.2 复审已要求）；
- 测试：`cli_help_lists_backup_and_export`、`cli_help_export_mentions_non_atomic`。

---

## 十、命令 / 函数差异矩阵

| CLI 命令 | 调用函数 | 锁 | 读 root | 写 root | 输出 |
| --- | --- | --- | --- | --- | --- |
| `backup create` | `AgentLock.acquire` + `createRootBackup` + `release` | CLI 持有并传入 | 是 | 否 | ZIP + manifest |
| `backup verify` | `readFileSync` + `verifyArchive(...,'agentmemory-backup')` | 无 | 否 | 否 | 摘要/错误 |
| `export create` | `createAgentExport` | 无（API 只读检查） | 是 | 否 | ZIP + JSONL |
| `export verify` | `readFileSync` + `verifyArchive(...,'agentmemory-export')` | 无 | 否 | 否 | 摘要/错误 |

## 十一、不在 6.4 范围

- Restore / Import、合并、跨 Agent 重映射；
- 真实 tombstone、删除账本、防复活；
- 加密、签名、增量备份、跨设备同步；
- 完整 Agent 工作空间导出（identity/current/policy/attachments）；
- 共享读锁或读写锁优化；
- 改动 Backup/Export/Verify 的业务逻辑。

---

## 十二、复审 v0.1 补充约束（实现前并入）

1. **Verify 有界读取**：不得 `readFileSync(--file)` 后再检查 Buffer。使用 `ARCHIVE_LIMITS.maxArchiveBytes`（不要复制常量），在同一打开句柄上 `fstat` 检查普通文件/非链接/大小后，按大小精确分配读取；读完多读 1 字节检测增长。超限直接报错、不调用 `verifyArchive()`。
2. **命令级参数 allowlist 与重复检查**：

   | 命令 | 允许参数 |
   | --- | --- |
   | `backup create` | `--root`、`--out` |
   | `backup verify` | `--file` |
   | `export create` | `--root`、`--agent`、`--out` |
   | `export verify` | `--file` |

   拒绝未知参数、重复参数、重复或未知子命令、额外位置参数 → `USAGE` / exit 2，且不创建锁、不产出归档。`--json` 本轮不实现（避免半稳定 schema）。
3. **摘要动态化**：Backup 的 policy 状态必须依据 `manifest.policy.included` 输出 included/not included；Verify 必须分别输出 `archive entries`（ZIP 条目数）、`payload files`（manifest.files 数量）、`payload bytes`（payload 字节合计），并保留 `tombstone payload: 0 bytes; deletion history: unavailable_in_1a`。

退出码（已确认）：0 成功；2 参数/子命令错误；3 归档验证失败；1 锁冲突、I/O、完整性、发布失败。锁释放失败：成功命令不得返回 0；已失败命令保留原退出码并附加 `[LOCK]` 警告。

锁矩阵（已确认）：`backup create` CLI 显式持锁并传句柄；`export create` 不持锁；两个 `verify` 不访问记忆根、不取锁。