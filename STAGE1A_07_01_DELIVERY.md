# Stage 1a-7.1 交付：Backup v2 Creator / Verifier

- **版本**：v1.1（2026-11-11，复审定向修复）
- **依据**：`AgentMemory_STAGE1A_07_01_Coding_Taskbook.docx`、冻结的 1a-7 设计 v1.3、ADR-002 v1.3
- **范围**：Backup v2 创建器与验证器、v2 workspace/registry 只读校验、v1 兼容、测试
- **未做**：Workspace 初始化/迁移/Registry 写入、Export v2、Memory Card Schema v2、CLI 变更、Restore/Import、分化

## 一、实现内容

### 1.1 新增模块

| 文件 | 作用 |
| --- | --- |
| `src/backup/json.ts` | 严格 JSON 助手：重复 key 检测、canonical UTC、记录判定 |
| `src/backup/workspace.ts` | `workspace.json` / `workspace-registry.json` schema 解析；大小、UTF-8、未知字段、字段类型、persona 规则、`config_ref` 约束 |

### 1.2 Creator（`src/backup/create.ts`）

- 新备份统一写 `format_version: 2`；
- 根 allowlist 增加 `workspace-registry.json`；Agent allowlist 增加 `workspace.json`；
- 读取 registry 并严格校验；按冻结设计六态判定：
  - `pre_workspace_root`（无 registry、全根无 workspace）
  - `uninitialized`（registry 存在、无条目、无 workspace）
  - `initialized`（registry 条目 + workspace 哈希一致）
  - `unregistered_workspace` / `missing_workspace` / `corrupt_workspace` / `registry_absent_with_workspace` → 中止
- 复制 workspace/registry 原始字节；发布前源文件 SHA-256 复核；
- manifest v2：
  - `workspace_registry: present | absent`
  - `agents[].v2_count`（本阶段恒为 0）
  - `agents[].status_counts`
  - `agents[].workspace.state / present / format_version / template_version / main_persona_id / persona_count`
- 自验证失败不发布；输出路径不得写入 `agents/`、`policy/` 或 registry 文件。

### 1.3 Verifier（`src/backup/verify.ts`）

- `format_version` 分支：1 走原有严格规则；2 走 v2；其他拒绝；
- v2 顶层 manifest 使用显式允许键集合；未知字段 invalid；
- v2 Agent/workspace 摘要字段逐项校验；
- v2 payload allowlist 增加 `snapshot/workspace-registry.json` 与 `snapshot/agents/<id>/workspace.json`；
- 解析并校验 registry/workspace 内容；registry hash 必须与 workspace 字节一致；manifest 摘要必须与文件内容一致；
- 状态与 registry 存在性交叉校验（pre/uninitialized/initialized）；
- 计数：`memory_count = legacy + v1 + v2`；`status_counts` 合计等于 `memory_count`；
- v1 归档继续按原规则验证，不升级、不改写。

## 二、测试

新增 `tests/backup-v2.test.ts`（22 条）：

`backup_v2_initialized_workspace_roundtrip`、`backup_v2_pre_workspace_root_is_valid`、`backup_v2_uninitialized_agent_with_registry`、`backup_rejects_workspace_without_registry`、`backup_rejects_registered_agent_missing_workspace`、`backup_rejects_workspace_hash_mismatch`、`backup_rejects_unregistered_workspace`、`backup_v2_verifier_rejects_tampered_workspace_bytes`、`backup_v2_verifier_rejects_missing_registry_payload`、`backup_v2_verifier_rejects_unlisted_workspace_payload`、`backup_v2_verifier_accepts_valid_archive_with_workspace`、`backup_v2_verifier_rejects_unknown_manifest_field`、`backup_v2_verifier_rejects_count_mismatch`、`backup_v2_verifier_rejects_v1_manifest_with_workspace_payload`、`backup_v2_verifier_rejects_registry_hash_mismatch`、`backup_rejects_registry_entry_for_missing_agent`、`backup_v2_verifier_rejects_v2_count_on_non_initialized_agent`、`backup_v2_verifier_rejects_initialized_agent_without_registry`、`backup_v2_verifier_rejects_workspace_payload_for_undeclared_agent`、`backup_invalid_workspace_is_integrity_error`、`backup_invalid_registry_is_integrity_error`、`backup_unknown_agent_entry_stays_validation_error`。

原有 `backup-create` 22 条、`backup-archive` 33 条继续通过；CLI verify 断言更新为 v2 版本。

### 实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 295 / pass 290 / fail 0 / skipped 5
```

5 个跳过均为平台能力（POSIX 权限 ×2、文件/目录链接创建受限 ×2、Windows 路径语义 ×1）。

## 三、已知限制

1. `v2_count` 本阶段恒为 0；Verifier 强制“非 initialized Agent 的 v2_count 必须为 0”；Memory Card Schema v2 的读写与生产写入不属于 1a-7.1，未知 `schema_version` 仍 fail-closed。
2. Workspace/Registry 只读支持：本阶段不创建、不迁移、不写入这两个文件；测试用手工 fixture。
3. Verifier 不解析卡片内部 `persona_id`，沿用冻结设计的文件级计数边界。
4. Registry 是本地一致性检测，不是防篡改身份历史证明；registry 与所有 workspace 同时丢失时无法证明历史。
5. Export 仍为 v1；Export v2 属于后续阶段。
6. 无 CLI 新命令；现有 `backup create` 产出的归档自动变为 v2。

## 四、变更文件

```text
src/backup/create.ts        Creator v2
src/backup/verify.ts        Verifier v2 分支
src/backup/json.ts          新增严格 JSON 助手
src/backup/workspace.ts     新增 workspace/registry schema
tests/backup-v2.test.ts     新增 22 条
tests/cli-backup-export.test.ts  版本断言 1 → 2
scripts/run-tests.ts        注册新测试
```

## 五、范围声明

- 未修改 `src/core`、存储/记忆卡/删除事务/Export/CLI 语义；
- 未实现 Workspace 初始化、迁移、Registry 写入、Export v2、Card v2、Restore/Import、身份分化；
- 所有新增行为均由 Backup v2 设计文档与 ADR-002 v1.3 推导，未新增未冻结规则。

## 六、复审定向修复（v1.1）

### 6.1 initialized Agent 缺 Registry

`checkBackupPayloadV2()` 原先只在 `registry !== null` 时检查条目；当 manifest 声明 `workspace_registry: "absent"` 时，initialized Agent 会跳过校验。现改为：initialized Agent 必须同时具备 workspace 文件、Registry 文件及对应条目；Registry 缺失时一律 invalid。

反向测试：`backup_v2_verifier_rejects_initialized_agent_without_registry`（删除 Registry payload、改 `workspace_registry: absent`、删除 manifest.files 记录，仍必须拒绝）。

### 6.2 未声明 Agent 的 workspace payload

workspace payload 分支原先只校验 Agent ID 格式与重复。现增加：Agent 必须存在于 `manifest.agents`，且该 Agent 的 `workspace.present === true`；随后继续执行 Registry 条目与 SHA-256 校验。

反向测试：`backup_v2_verifier_rejects_workspace_payload_for_undeclared_agent`（从 pre_workspace_root 包添加 `agent_b/workspace.json`，并在 manifest.files 中正确登记 path/bytes/sha256，但不声明 agent_b；断言拒绝原因不是“文件未列入 manifest.files”）。

### 6.3 Creator 错误分类

`parseWorkspace()` / `parseWorkspaceRegistry()` 的 JSON/schema 失败在 Creator 中统一包装为 `IntegrityError`；未知目录/文件条目仍为 `ValidationError`。

测试：`backup_invalid_workspace_is_integrity_error`、`backup_invalid_registry_is_integrity_error`、`backup_unknown_agent_entry_stays_validation_error`。