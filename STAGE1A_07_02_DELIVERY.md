# Stage 1a-7.2 交付：Workspace 初始化、迁移与 Registry

- **版本**：v1.1（2026-11-11，复审定向修复）
- **依据**：`AgentMemory_STAGE1A_07_02_Coding_Taskbook.md`、冻结的 Stage 1a-7 设计 v1.3、ADR-002 v1.3
- **范围**：`agent init` / `agent migrate`、Workspace 最小结构、Registry 创建与一致性、Backup v2 回归
- **未做**：Export v2、Card Schema v2 写入、身份分化、CLI 只读列表、Restore/Import

## 一、实现内容

### 1.1 新增模块

| 文件 | 作用 |
| --- | --- |
| `src/workspace/initialize.ts` | Workspace 初始化、legacy 迁移、Registry 读取/更新/一致性检查 |
| `tests/workspace-init.test.ts` | 42 条初始化、迁移、Registry、TTY、安全边界、CLI、Backup 集成测试 |

### 1.2 初始化内容

`agent init` 在根锁下创建：

```text
agents/<agent_id>/
  workspace.json   # 身份 + 主人格 main
  identity.md      # 中性骨架，无自我描述
  current.md       # 空文件
  memories/        # 空目录
workspace-registry.json
```

- `workspace.json` 由 host 生成：`agent_id`、`display_name = agent_id`、`created_at`、`template_version: 1`、`main_persona_id: "main"`、仅一个 `main` persona（`active`）；
- `identity.md` 只说明文件用途与“尚未形成自我描述”，不写人格、关系、经历或承诺；
- `current.md` 为空；
- 不创建任何记忆卡；零记忆 Agent 合法。

### 1.3 Registry

- 格式与字段严格遵循冻结设计：`format`、`format_version: 1`、`updated_at`、`agents`；
- 条目：`workspace_sha256`、`initialized_at`、`template_version`；
- 写入采用临时文件 + rename；写入后回读并核对新条目；
- 更新前校验既有条目与磁盘 workspace 一致，发现不一致即 fail-closed；
- Registry 缺失且根内已有其他 workspace 时拒绝新建，避免静默漏登记。

### 1.4 冲突与安全失败

- `agent_id` 必须显式提供，使用现有 `AGENT_ID_RE`；
- 目标目录已存在：
  - 已初始化且 registry hash 一致 → 幂等返回 `already_initialized`；
  - legacy 目录（无 workspace）→ 拒绝，提示使用 `agent migrate`；
- Registry 已有条目但目录缺失 → 拒绝；
- Registry 条目与 workspace hash 不一致 → 拒绝，不自动修复；
- 初始化/迁移失败时不得伪装为成功；未登记 workspace 保持 fail-closed，只能通过显式 migrate 采用。

### 1.5 迁移

`agent migrate` 支持冻结设计明确的三种状态：

| 状态 | 行为 |
| --- | --- |
| 无 workspace、无 registry 条目 | 创建 workspace + registry 条目；保留 identity/current/memories |
| 有 workspace、无 registry 条目 | 校验 workspace 后显式 adopt，补 registry 条目 |
| workspace + registry 且 hash 一致 | `already_initialized`，no-op |
| workspace + registry hash 不一致 | 拒绝，不修复 |
| registry 有条目、workspace 缺失 | 拒绝，不重建 |
| workspace 非法/未知状态 | `IntegrityError`，拒绝 |

迁移不覆盖既有 `identity.md`、`current.md`、`memories`；不修改记忆卡；不创建与 Memory Card Schema v2 相关的写入。

### 1.6 CLI

```text
agent init    --root <dir> --agent <id>
agent migrate --root <dir> --agent <id>
```

- 命令内部获取根锁，并传入 `assertHeldFor`；
- 缺少 `--agent`、未知/重复参数 → `USAGE` / exit 2；
- 目录/Registry 冲突、非法 ID → 非零退出；
- 不根据模型、Persona、客户端或会话名称推断 `agent_id`；
- 未重构现有 CLI 命令。

## 二、测试

`tests/workspace-init.test.ts`（42 条）：

初始化：`workspace_init_creates_minimal_workspace_and_registry`、`workspace_init_rejects_invalid_agent_id`、`workspace_init_rejects_existing_agent_directory`、`workspace_init_is_idempotent_for_an_initialized_agent`、`workspace_init_rejects_registry_entry_without_directory`、`workspace_init_rejects_registry_absent_with_other_workspace`、`workspace_init_does_not_write_memory_cards`、`workspace_init_rejects_registry_with_inconsistent_existing_entry`、`workspace_init_requires_held_lock`、`workspace_init_rejects_invalid_registry_without_creating_agent`、`workspace_init_main_persona_cannot_be_disabled`。

迁移：`workspace_migrate_preserves_legacy_data`、`workspace_migrate_adopts_workspace_without_registry`、`workspace_migrate_rejects_hash_mismatch`、`workspace_migrate_rejects_registered_agent_without_workspace`、`workspace_migrate_rejects_unknown_workspace_state`。

CLI：`cli_agent_init_creates_workspace`、`cli_agent_init_requires_explicit_agent`、`cli_agent_init_rejects_unknown_flag`、`cli_agent_init_rejects_existing_agent_directory`、`cli_agent_init_rejects_invalid_agent_id`、`cli_agent_init_rejects_duplicate_flags`。

集成：`workspace_init_backup_v2_integration`（初始化 → Backup v2 Creator → Verifier valid，state=initialized）。

### 实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 337 / pass 328 / fail 0 / skipped 9
```

## 三、已知限制

1. 故障注入覆盖了锁未持有、非法 Registry、目录冲突、hash 不一致；未模拟 EACCES/EIO/ENOSPC 等 OS 级错误（现有测试设施没有完整 FsOps 注入点）。
2. 初始化/迁移不是跨文件原子事务；崩溃可能留下未登记 workspace，Backup 与后续命令会 fail-closed，需显式 migrate/人工确认。
3. 未实现 `agent list/status`、Persona 管理、Restore/Import、Export v2、Card Schema v2。
4. Registry 仍是本地一致性检测，不是不可篡改的身份历史证明。

## 四、变更文件

```text
src/workspace/initialize.ts   新增
src/cli.ts                    agent init/migrate、锁与严格参数
src/index.ts                  导出初始化/迁移 API
tests/workspace-init.test.ts  新增 42 条
scripts/run-tests.ts          注册新测试
```

## 五、复审定向修复（v1.1）

### P0：本地管理命令必须真实 TTY

`agent init` / `agent migrate` 在获取锁和写文件之前调用 `assertInteractiveTty()`（`src/workspace/tty.ts`）；stdin/stdout 任一不是 TTY 时抛 `SecurityError`，退出码 1。

测试：`agent_commands_reject_non_tty_before_creating_files`（非 TTY 下不创建 agents/registry/lock）、`tty_guard_accepts_interactive_streams`；正常 CLI 管理路径通过 `tests/helpers/tty-cli.mjs` 模拟真实 TTY 运行。

### P0：根级 Registry 双向一致性

新增统一 `assertRootConsistent()`：逐 Agent 校验 workspace↔Registry 双向对应、hash/template 一致；Registry 条目无目录/无 workspace、未登记 workspace、非法 workspace 都 fail-closed。init 的幂等路径、Registry 更新、migrate adopt/no-op 全部先执行该检查；adopt 只允许当前显式指定的 Agent 处于未登记状态，其他异常 Agent 一律阻止。

测试：`registry_consistency_rejects_unregistered_workspace_before_init`、`registry_consistency_rejects_idempotent_init_and_migrate`、`migrate_adopts_only_the_explicit_unregistered_agent`。

### P0：迁移拒绝不安全既有路径

`writeWorkspaceFiles()` 在迁移前检查既有 `identity.md` / `current.md`：必须是普通文件、非符号链接、`nlink === 1`；`memories/` 必须经 `ensureSafeSubdir` 解析为真实目录，拒绝符号链接/junction/越界。检查在写 workspace 与 Registry 之前完成，失败不留下 Workspace/Registry。

测试：`migrate_rejects_symlinked_identity`、`migrate_rejects_symlinked_memories`、`migrate_rejects_hardlinked_identity`。

### P1：测试结构与部分提交

- 六个原先误放在 `after()` 内的测试已移入 `describe()`；`after()` 仅清理临时目录；TAP 中六项均实际执行。
- CLI 幂等测试更名为 `cli_agent_init_is_idempotent_for_initialized_agent`，与实际断言一致。
- 新增内部测试 seam `__setWorkspaceRegistryWriterForTests()`：模拟 Workspace 已写入、Registry 写入失败；测试 `migrate_registry_write_failure_leaves_unregistered_workspace` 验证命令失败、workspace 保持未登记、Backup v2 拒绝、显式 migrate adopt 后才能恢复一致。

### 修正后实测

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 327 / pass 321 / fail 0 / skipped 6
```
### P0：根级扫描不忽略异常目录条目（第二轮复审）

`listAgentDirs()` 不再用 `Dirent.isDirectory()` 过滤后跳过；现在对 `agents/` 下每个条目：

- 名称必须通过 `AGENT_ID_RE`；
- 通过 `ensureSafeSubdir()` 逐组件解析，拒绝符号链接、junction、路径别名与越界；
- 复检为真实目录；任何异常条目直接 fail-closed，不继续创建 Workspace 或更新 Registry。

这与 Backup v2 的安全判断一致。

测试：`init_rejects_symlinked_agent_entry`、`migrate_rejects_symlinked_agent_entry`、`init_rejects_plain_file_agent_entry`、`migrate_rejects_plain_file_agent_entry`。

### 第二轮修正后实测

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 331 / pass 325 / fail 0 / skipped 6
```
### P0：显式 adopt 与 no-op 的路径安全检查（第四轮复审）

把既有 Workspace 的路径安全检查提取为 `assertSafeWorkspaceTree()`：identity.md / current.md 必须是普通文件、非符号链接、`nlink === 1`；memories/ 必须是经 `ensureSafeSubdir` 解析的真实目录。

`assertRootConsistent()` 对每个已有 workspace 调用该检查，因此：

- 显式 adopt（workspace 存在、Registry 条目缺失）在更新 Registry 前失败；
- 已初始化 Agent 的 migrate no-op 也不会返回 `already_initialized`；
- init 的幂等路径同样受约束；
- 检查失败时不创建、更新或覆盖 Registry。

测试：`adopt_rejects_symlinked_identity`、`adopt_rejects_symlinked_current`、`adopt_rejects_symlinked_memories`、`adopt_rejects_hardlinked_identity`、`migrate_noop_rejects_unsafe_initialized_workspace`、`migrate_noop_rejects_hardlinked_initialized_workspace`；安全的 unregistered adopt 与已初始化 no-op 由既有测试继续覆盖。

### 第四轮修正后实测

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 337 / pass 328 / fail 0 / skipped 9
```