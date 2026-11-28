# AgentMemory Stage 1b-4 交付说明

## 范围

实现 W1–W6 删除事务崩溃恢复：只读 Classifier、确定性 Executor、服务/CLI 恢复入口、
真实 child-process SIGKILL/restart，以及恢复再次中断的幂等处理。

不包含 1b-5 doctor、1b-6 partial read、1b-7/1c。

## 工作包

### T1：Preflight

`STAGE1B_04_PREFLIGHT.md` 已核对冻结契约与当前代码。没有修改 Journal/Index/Tombstone Schema。
W4 的 T durable 证据按冻结契约用 T 行与 J 时间/字段匹配判定；J 时间缺失或 T 不一致一律 blocked。

### T2：Classifier / Executor

`src/storage/deletion-recovery-v2.ts`

Classifier：

- 只读读取 J/M/I/T/O/Q 与完整根 ledger；
- 校验 marker txid/agent/nonce/phase；
- 校验 O/Q dev/ino/sha256/size；
- 输出 `W1/W2/W2bis/W3/W3b/W4/W5/cleanup/W6` 与 `abort/restore/continue/cleanup/blocked`；
- 不写入、不创建、不删除任何文件。

Executor：

| 分类 | 动作 |
|---|---|
| W1 | 保留 O，先删 M 再删 J |
| W2 | Q→O 复核 bytes，checkpoint `deletion:original-restored`，再删 M/J |
| W2bis | blocked，保留 Q/J/M |
| W3 | 从 Index 补 J seq/phase，固定时间，append T，推进 cleanup，purge，删 M/J |
| W3b | 复用 J.tombstone_at，append T，推进 cleanup |
| W4 | T 与 J 校验通过，补 hash/cleanup，purge，删 M/J |
| W5 | 保留 T，删 M/J，complete |
| cleanup | cleanup_pending 且 Q 仍存在，继续 purge |
| W6 | blocked，不移动/删除/覆盖 |

`file_fsync_only` 时 W3/W4 更新 J 但抛 `DURABILITY_LIMITED`，不 purge/J-M 清理。

### T3：服务/CLI

- `MemoryService.ensureRecovered()` 识别 v2 并调用新恢复器；
- `MemoryService.recoverDeletions()` 对 v2 使用新恢复器，v1 继续旧路径；
- CLI 新增 `recover --root <dir> --agent <id> [--json]`；
- 普通读写仍先恢复，v2 pending 不会被旧 v1 恢复器处理。


### T4：真实崩溃

`support/crash-delete.ts` 在指定 checkpoint 自我 SIGKILL；
`support/crash-recover.ts` 在恢复的 `deletion:original-restored` checkpoint 自我 SIGKILL。

`tests/recovery-crash.test.ts` 覆盖：

- W2 child crash → 父进程重启恢复原卡；
- W4 child crash（T 已 durable）→ 父进程重启完成删除；
- W2 restore 后 recovery-again-crash → 重新启动按 R2 清理，幂等。

测试 harness 在确认 child 已终止后清理测试 root 的 stale `.lock`；这不是生产恢复逻辑。

## 未实现

W1–W6 之外的 1b-5/1b-6/1b-7/1c、doctor、partial read、Restore/Import、Heartbeat。

## rev2 修复

### F-01：file_fsync_only 不得被恢复器升级

- W4 若 J.durability=file_fsync_only：
  - 平台无目录同步能力：直接 `DURABILITY_LIMITED`，不改 J/M/Q/T；
  - 平台具备能力：实际 `syncDirectory(root)` 并确认 `dir_sync`，重读并逐字节比较 T 行，之后才写 cleanup_pending。
- 不再把“T 存在 + 当前平台支持”当作已 durable。

### F-02：Tombstone 原始行 Hash 绑定

- `tombstoneMatches()` 校验 `J.tombstone_sha256`（非空时）与 `sha256(T.raw)`；
- cleanup/W5 要求 hash 非空且严格匹配；
- W4 允许 hash=null（合法崩溃窗口），从已验证 T 原始行计算后写入；
- hash 不匹配 → W6，Classifier/Executor 均不改动 J/M/I/T/O/Q。

## rev2 新增证据

- F-01 unsupported/supported 两段现场测试；
- F-02 tampered hash blocked/no-mutation；
- T-01 W1/W3/W5 真实 child SIGKILL + restart；
- T-02 R1 `deletion:marker-removed` 真实崩溃、重启、第二次恢复零变化；
- T-03 cleanup_pending + Q 仍存在的恢复分支；
- W6 矩阵按实际证据收紧，不把未测分支标 PASS。

## rev2.2 / 交接书修正

### W1 / W2 精确终止点

- W1 停在 `deletion:journal-prepared`：J prepared、M 尚不存在、O 存在、T 无；
- W2 停在 `deletion:quarantine-renamed`：J 仍 prepared、M prepared、O 无、Q 在、Index 无当前 txid；
- 此前在 `marker-prepared` / `journal-quarantined` 的测试时点已废弃。

### SIGKILL 断言

- child 在命中 checkpoint 时写 `crash-proof.json` 并输出 `checkpoint:<name>`，然后 SIGKILL；
- POSIX 断言 `signal === 'SIGKILL'`；
- Windows Node 对自终止 SIGKILL 返回 `status !== 0, signal === null`，因此按平台分别断言；
- 两端都断言 `error === undefined`、proof 命中、恢复前磁盘现场。

### W6 证据等级

- W6 是静态证据冲突分类，采用组件级事务内注入，不伪装成 child-process SIGKILL；
- 矩阵已逐项标为 `PASS（非 SIGKILL）`。

### identity 文档修订

- 新增 `docs/adr/ADR-AGENT-IDENTITY-003.md`，按 v1.0 §3.3 明确 AI 个体身份边界；
- ADR-002、Stage 1a-7 身份/备份/测试文档加 superseding 指针；
- 未修改 agent_id Schema、Workspace、Backup/Export 合同；
- 未实现 Session Binding、Adapter、跨终端同步。

### 项目共享上下文

- 新增 `PROJECT_SHARED_CONTEXT_DESIGN_v0.1.md`，仅设计建议，不进入本阶段实现。

## rev2.3 / 交接书最终补强

- W1 精确停在 `deletion:journal-prepared`（J prepared、M 无、O 在、Q 空、T 无、I 未提交）；
- W2 精确停在 `deletion:quarantine-renamed`（J/M prepared、O 无、Q 1、T 无、I 未提交）；
- W3/W4/W5 恢复前现场逐项验证 J/M/I/T/O/Q 与 Q 目录空/1 文件状态；
- W2/W4/R2 全部调用统一 `assertCrash()`；R2 的第二个 child crash 也验证；
- POSIX `signal === 'SIGKILL'`；Windows `status !== 0 && signal === null`；共同要求 `error === undefined`、proof、stdout、现场；
- W6 标记 `COMPONENT-INJECTION / NOT SIGKILL`，不进入真实崩溃窗口；
- `snapshot()` 覆盖 J/M/I/T/O/Q 的存在状态与 bytes、Q 文件名集合；实际接入 W2bis/W6/hash/F-01；
- ADR-001/003/README 身份解释关系补齐；
- 未改恢复引擎、Journal/Index/Tombstone Schema、Backup/Export。

`PROJECT_SHARED_CONTEXT_DESIGN_v0.1.md` 仍仅是未来设计提案，不参与本轮验收。

## rev2.3a 最小证据补齐

- R-01：`scene()` 保存原卡 `dev/ino`；W2 验证 Q 文件名 = `quarantine_name`、Q dev/ino 与原卡一致；R2 restore 后 O dev/ino 与原卡一致。
- R-02：`assertScene()` 统一验证 Marker `agent_id/txid/nonce` 与 Journal 对应字段。
- R-03：`assertScene()` 对 T 验证 `J.tombstone_sha256` 与 `sha256(T.raw)`；W4 允许 null，W5/R1 要求非空严格匹配。
- D-01：ADR-003 增加 v1.1 当前架构基准引用。
- 生产恢复引擎、Journal/Index/Tombstone Schema 未修改。
