# Stage 1a-7.6 交付：完整回归与过渡测试

- **版本**：v1.0（2026-11-15）
- **依据**：`AgentMemory_STAGE1A_07_06_Coding_Taskbook.md`、冻结测试计划 v1.3
- **范围**：系统级 E2E、混合版本、Persona/Session 来源、锁/恢复、CLI 零写入、覆盖矩阵
- **未做**：Persona create/disable、Adapter、持久化 Session Binding、Restore/Import、1b/1c 功能

## 一、本阶段变更

1. 新增 `tests/e2e-system.test.ts`（4 条）：
   - `e2e1_init_v2_read_search_backup_export`
   - `e2e2_legacy_v1_v2_mixed_backup_export_and_updates`
   - `e2e3_persona_sessions_keep_sources_separate`
   - `e2e4_persona_source_is_immutable_across_status_and_export`
2. 增加 `persona_list_rejects_invalid_config_ref`（P9）。
3. 新增 `STAGE1A_07_06_COVERAGE_MATRIX.md`，逐项映射 I/S/M/C/B/L/A/R/W/T/V/P。
4. 未修改 v2 Parser/Serializer、Workspace/Registry、Backup/Export、锁与恢复主体实现；本阶段未发现需要修复的产品缺陷。

## 二、E2E 覆盖

### E2E-1 新 Agent → v2 → Backup / Export

临时 root 中通过真实 `initAgentWorkspace` 初始化 `agent_a`，使用 fake TrustedSession + 真实根锁写 v2 卡；随后 MemoryService read/list/search、MemoryView、Backup v2、Export v2、两个 Verifier。断言：

- v2 meta 保留 `personaId: main`；
- Backup/Export 的 `v2_count` / 三计数正确；
- Export JSONL `record_format: "v2"` 且 `meta.personaId` 一致；
- `session_id` 不出现在卡片或 JSONL；
- 源卡字节在备份/导出后完全不变。

### E2E-2 Legacy / v1 / v2 混合

同一 initialized Agent 中放置 Legacy、v1、v2 各一张；scan/list/read/search/view、Backup、Export、v1/v2 归档。断言：

- 三类记录分别为 0/1/2，`memory_count = 1+1+1`；
- Legacy/v1 `personaId` 为 undefined；v2 保留 `main`；
- v1 归档后仍为 v1 且无 `persona_id`；v2 归档后仍为 v2 且 persona 不变；
- Legacy 字节不变，不发生批量迁移；
- Backup/Export 三计数一致。

### E2E-3 多 Persona / 多 Session 来源隔离

Fake binding map：

```text
session_main     -> { agent_a, main }
session_research -> { agent_a, research }
session_writer   -> { agent_a, writer }
session_main_2   -> { agent_a, main }
```

断言：四个 Session 仍属于同一 `agent_a`；卡片 personaId 分别为 main/research/writer/main；无绑定写入拒绝；disabled Persona 新写拒绝；JSONL 不含任何 `session_id`。

### E2E-4 Persona 来源不可变

main 卡 A、research 卡 B；归档/取消归档 B 后仍为 v2 + research；A/B 磁盘重解析来源不变；Export personaId 与源卡一致。

### E2E-5 / E2E-6

复用已有 `write-authorization.test.ts`、`recovery-lock.test.ts`、`lock.test.ts`、`archive.test.ts` 与 `cli-readonly.test.ts` 的锁、恢复、零写入快照测试；覆盖矩阵见对应行。

## 三、测试结果

### 肥鱼本机实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5 / TS 5.9.3）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 432 / pass 423 / fail 0 / skipped 9
pnpm test:single                 tests 432 / pass 423 / fail 0 / skipped 9
```

`pnpm test` 与 `pnpm test:single` 使用同一测试集合；辅助文件 `support/service-fixture.ts` 不被发现为测试。

9 个跳过项（Windows 平台能力）：

- 2 个 POSIX 权限位测试：`memory directories and files are owner-only on POSIX`、`the policy file is owner-only on POSIX`；
- 7 个无法创建所需文件符号链接/硬链接的测试：`refuses a file link to a memory file`、`migrate_rejects_symlinked_identity`、`adopt_rejects_symlinked_identity`、`adopt_rejects_symlinked_current`、`migrate_noop_rejects_unsafe_initialized_workspace`、`backup_rejects_linked_policy_file`、`cli_verify_rejects_symlinked_archive`。

原因均为 Windows 当前环境无法创建所需链接或 POSIX 权限位无意义；符号链接 Agent 目录、junction 和硬链接可执行项均已实际运行。

### Linux

本机没有 WSL 或可用 Linux 运行环境，**本轮未自行执行 Linux 完整回归**；Linux 结果由 ChatGPT 独立复审环境提供。不会把 Windows 数字冒充 Linux 结果。

## 四、覆盖矩阵结论

- `PASS_EXISTING` / `PASS_E2E`：I1、I3–I6、S1–S6、M1–M3、M5–M6、C1–C4、B1–B12、L1–L5、A1–A4、R1–R10、W1–W10、T1–T6、V1/V3/V5/V7、P1/P2/P4–P9。
- `DEFERRED_BY_SCOPE`：
  - `P3`：persona create/disable 在 7.5 已明确未实现，本阶段不扩范围；
  - `V2/V4/V6/V8`：生产 v1 Creator / 旧 Verifier 未保留，无历史可执行件，不伪造旧版本通过；
  - `I2`：生产 Persona 创建未实现，fixture 仅验证同一 Agent 注册项的结构性不变量；
  - `M4`：无 session-end 自动写卡路径，属于结构性约束，未构造运行时“会话结束”测试；
  - `M7`：只有 archive/unarchive 保留 persona 的测试，没有生产 Persona 配置修改接口。
- 没有把 `DEFERRED_BY_SCOPE` 项标成 PASS。

## 五、范围与后续

- 不实现 Persona create/disable、Adapter、持久化 Session Binding、人格切换；
- 不实现 Restore/Import、1b tombstone/删除账本/事务 ID、1c 恢复；
- fake host 测试不代表生产 Adapter 已完成；
- Backup/Export 可验证不代表 Restore/Import 已实现。

交付文件：

```text
tests/e2e-system.test.ts                 新增 4 条系统级 E2E
tests/cli-readonly.test.ts               增加 P9 config_ref 用例（26 条）
STAGE1A_07_06_COVERAGE_MATRIX.md         冻结测试计划逐项矩阵
STAGE1A_07_06_DELIVERY.md                本报告
scripts/run-tests.ts                     注册 e2e 测试
```
