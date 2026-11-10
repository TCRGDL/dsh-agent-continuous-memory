# Stage 1a-7.2 交付：Workspace 初始化、迁移与 Registry

- **版本**：v1.0（2026-11-11）
- **依据**：`AgentMemory_STAGE1A_07_02_Coding_Taskbook.md`、冻结的 Stage 1a-7 设计 v1.3、ADR-002 v1.3
- **范围**：`agent init` / `agent migrate`、Workspace 最小结构、Registry 创建与一致性、Backup v2 回归
- **未做**：Export v2、Card Schema v2 写入、身份分化、CLI 只读列表、Restore/Import

## 一、实现内容

### 1.1 新增模块

| 文件 | 作用 |
| --- | --- |
| `src/workspace/initialize.ts` | Workspace 初始化、legacy 迁移、Registry 读取/更新/一致性检查 |
| `tests/workspace-init.test.ts` | 23 条初始化、迁移、Registry、CLI、Backup 集成测试 |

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

`tests/workspace-init.test.ts`（23 条）：

初始化：`workspace_init_creates_minimal_workspace_and_registry`、`workspace_init_rejects_invalid_agent_id`、`workspace_init_rejects_existing_agent_directory`、`workspace_init_is_idempotent_for_an_initialized_agent`、`workspace_init_rejects_registry_entry_without_directory`、`workspace_init_rejects_registry_absent_with_other_workspace`、`workspace_init_does_not_write_memory_cards`、`workspace_init_rejects_registry_with_inconsistent_existing_entry`、`workspace_init_requires_held_lock`、`workspace_init_rejects_invalid_registry_without_creating_agent`、`workspace_init_main_persona_cannot_be_disabled`。

迁移：`workspace_migrate_preserves_legacy_data`、`workspace_migrate_adopts_workspace_without_registry`、`workspace_migrate_rejects_hash_mismatch`、`workspace_migrate_rejects_registered_agent_without_workspace`、`workspace_migrate_rejects_unknown_workspace_state`。

CLI：`cli_agent_init_creates_workspace`、`cli_agent_init_requires_explicit_agent`、`cli_agent_init_rejects_unknown_flag`、`cli_agent_init_rejects_existing_agent_directory`、`cli_agent_init_rejects_invalid_agent_id`、`cli_agent_init_rejects_duplicate_flags`。

集成：`workspace_init_backup_v2_integration`（初始化 → Backup v2 Creator → Verifier valid，state=initialized）。

### 实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 318 / pass 313 / fail 0 / skipped 5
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
tests/workspace-init.test.ts  新增 23 条
scripts/run-tests.ts          注册新测试
```
