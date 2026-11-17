# Stage 1b-0 交付：删除事务设计冻结

- **版本**：v1.0（2026-11-16）
- **性质**：设计任务；**本轮没有修改任何 `src/**` 生产代码**
- **基线**：Stage 1a-7 已验收；源码 `ff05821` + 当前工作树（1a-7.6 rev2）
- **交付**：8 份设计文档 + 本报告

## 一、本轮结论

1. 当前删除实现是 `staged/indexed` 两态 journal + 先 journal 后 rename + index 重建 + indexed 后 purge；没有 index 事务 ID、active marker、tombstone。
2. 根锁边界总体成立；CLI `init` / `delete` 因未把外层锁传给 `MemoryService` 而 fail-closed，是可用性缺陷，不是安全绕过（见审计 A1）。
3. 保留 `deletion-journal.json` 单文件 JSON 数组，不改为 JSONL；1b-3 升级为版本化 envelope，单活跃事务，由根锁串行化。
4. 删除事务采用 `prepared → quarantined → index_committed → cleanup_pending → complete`，以“index txid / journal phase / tombstone / 文件身份”四类证据交叉验证。
5. 索引升级为 v2：`last_committed_transaction_id` + `deletion_commit_seq`；旧 v1 索引重建不得伪造提交证据。
6. active marker 只证明“存在活跃事务”，不是 commit 权威；marker 缺失可恢复，marker 矛盾 fail-closed。
7. tombstone 使用根级 `tombstones.jsonl`，按 `(agent_id, memory_id)` 定位，保存 source sha256/bytes/persona 来源，不保存正文；append-only，不自动清理。
8. Backup/Export 采用 v3 承载 tombstone；v1/v2 历史规则完全不变，v2 仍必须 0 字节 tombstone。
9. FsOps 扩展 append/mkdir/readdir/realpath/stat/fsyncDir/durability/checkpoint；生产/测试同路径；目录同步不支持时显式 `file_fsync_only`。
10. 读取保持现有 fail-closed 语义；partial 只通过显式 API；doctor 只读，不修复孤儿 quarantine。

## 二、设计选择与理由

| 选择 | 理由 | 备选（未采用） |
|---|---|---|
| 保留 JSON 数组 journal | 根锁单写者已串行化；避免 JSONL 迁移/截断/追加并发问题 | JSONL append-only（无收益，增加迁移成本） |
| 单活跃事务 | 让 index txid 与 journal 一一对应，避免多事务交叉证据 | 多事务并发（需要更复杂 ledger/seq） |
| index v2 txid + seq | 旧 index 无提交证据；必须显式证明 index_committed | 只靠“卡片不在 memories”推断（禁止） |
| marker 非权威 | 避免两份互相冲突的真相来源 | 把 marker 当 commit 证据（会与 index 矛盾） |
| 根级 tombstone | 跨 Agent 唯一键、Backup 全根快照、Export 过滤简单 | 每 Agent 一份（导出/备份合并复杂） |
| Backup/Export v3 | 不改变 v1/v2 历史验证语义 | 放宽 v2（违反冻结规则） |
| 目录同步能力显式 | 不能把 unsupported 当成功 | 静默忽略（禁止） |
| doctor 只读 | 防止诊断路径修复/写入 | 自动修复（1b 不做） |

## 三、关键决策摘要

### 3.1 状态机

- `prepared`：J 已 durable，O 存在，Q 无，I 无 txid。
- `quarantined`：O 无，Q 存在身份匹配，I 无 txid。
- `index_committed`：I 含 txid，Q 存在，T 未要求。
- `cleanup_pending`：T durable，J 记录 hash，Q 可能待清理。
- `complete`：J/M/Q 均无，T 存在。
- 不可逆点：index 提交后禁止恢复原卡。
- 六窗口恢复决策：W1 abort、W2 restore、W3 continue、W4 advance+purge、W5 finish、W6 fail-closed。

### 3.2 证据权威

- index txid：证明“已提交”；
- journal：证明事务身份/阶段/文件身份；
- tombstone：证明“删除历史 durable”；
- marker：只证明活跃性；
- 任一矛盾停止，不选“看起来更可靠”的一方。

### 3.3 Archive

- Backup/Export v1/v2 不变；
- v3 新增 `deletion_ledger`，Backup 全根、Export 单 Agent；
- v3 先部署 Verifier，再 Creator，最后启用真实 tombstone 写入；
- 1c 消费 `(agent_id,memory_id,txid,source_sha256,source_bytes)`，不实现 Restore/Import。

## 四、尚未解决 / 待决

| 项 | 状态 | 建议 |
|---|---|---|
| CLI `init` / `delete` 未传锁 | NEEDS_FIX（fail-closed） | 1b-1 前最小修复 `serviceFrom(args, false, lock)` + CLI 回归 |
| CLI `reindex` 直接 `rebuildIndex` | 入口一致性问题 | 1b-1 改为 `service.reindex()` 并传锁，pending 时先恢复/拒绝 |
| 目录同步在 Windows 的能力 | 待 1b-1 实测 | 不支持则 `file_fsync_only` + doctor/manifest 显式报告；不得假成功 |
| 旧 `indexed` journal 无 source hash | 待 1b-3 迁移规则 | 身份匹配时从 Q 计算；否则 blocked |
| tombstone 文件大小上限 | 待 1b-2 定稿 | 建议 16 MiB，Backup 读取器同样有界 |
| `memory doctor` 退出码 | 待 1b-5 | 建议 0=诊断成功/1=blocked；不影响写路径 |
| partial API 命名 | 待 1b-6 | 语义已冻结，命名可调 |

## 五、与 Stage 1a-7 冻结文档的交叉引用

- `STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md` §8 并发写入、§9 旧数据/备份兼容；
- `ADR-AGENT-IDENTITY-002.md` v1.3：身份/Persona 来源不可改写；
- `STAGE1A_07_BACKUP_V2_COMPAT.md`：v2 tombstone 0 字节、ledger unavailable；
- `STAGE1A_07_04_DELIVERY.md`：根锁、Store capability、恢复/索引边界；
- `STAGE1A_07_06_COVERAGE_MATRIX.md`：1a-7 已验证范围与本阶段不重复扩张。

## 六、建议实现顺序

1. **1b-1**：FsOps 完整能力 + 目录同步探测 + crash checkpoint；修复 CLI init/delete 锁传递，reindex 改走受锁服务入口。
2. **1b-2**：Backup v3 / Export v3 Verifier 与 Creator（先 0-byte ledger，支持非空只读验证）。
3. **1b-3**：index v2 txid/seq、active marker、journal v2 状态机、tombstone 根账本写入。
4. **1b-4**：启动恢复 + 六窗口真实子进程 + 故障矩阵。
5. **1b-5**：orphan quarantine 诊断 + `memory doctor`。
6. **1b-6**：stale/recovering 状态 + 显式 partial read API（不改变普通 API）。
7. **1b-7**：删除/tombstone/Backup/Export 端到端防复活与文档收尾。

每个子阶段独立提交、测试、审查包；复审通过前不进入下一包。

## 七、没有实现 / 没有测试的能力

- 没有实现任何 1b 状态机、journal 迁移、tombstone、marker、index v2、doctor、partial view；
- 没有实现 Restore/Import、Persona create/disable、Adapter、Session Binding、身份分化；
- 没有真实子进程崩溃测试（1b-0 只有设计；计划在 1b-4）；
- 没有修改 v1/v2 Backup/Export 语义；
- 没有清理/迁移任何用户数据。

## 八、交付清单

```text
STAGE1B_00_CURRENT_STATE_AUDIT.md
DELETE_TRANSACTION_CONTRACT_v1.md
STAGE1B_INDEX_TRANSACTION_METADATA.md
TOMBSTONE_FORMAT_v1.md
FSOPS_FAULT_INJECTION_v1.md
STAGE1B_READ_DIAGNOSTICS.md
STAGE1B_ARCHIVE_COMPAT_DESIGN.md
STAGE1B_TEST_PLAN.md
STAGE1B_00_DELIVERY.md
```

## 九、rev2 定向修订（B1–B7 / IV）

1. **B1/B7**：tombstone 增加每 Agent `deletion_commit_seq`；历史 tombstone 按自身 seq 链验证，不要求匹配当前 index last txid。index 丢失时用合法 ledger 的 max seq 重建高水位；ledger 空洞/损坏 blocked，不重置 seq=0。
2. **B2**：journal 增加 `marker_nonce`；marker 只允许“落后于 journal”的合法前驱状态，恢复以 J 为准并推进 M；marker 领先/nonce 不符/txid 不符 blocked。新增 J/M 边界 checkpoint。
3. **B3**：旧 `indexed` 不再映射为 `index_committed`；独立分类 `legacy_indexed_unprovable`，默认 blocked，不自动写 T/purge/restore。
4. **B4**：区分 `aborted`（无 T、O 保留、J/M 清理）与 `complete`（T durable、O/Q/J/M 清理）；W1/W2 为 aborted，W4/W5 为 complete。
5. **B5**：`tombstone_sha256` 唯一口径为完整 JSON 行 + 末尾 LF；契约与 tombstone 文档一致。
6. **B6**：`txid` 根账本全局唯一；幂等查重按全局 txid；不同 Agent/不同内容 fail-closed。
7. **A1**：审计增加 CLI `init` 与 `delete` 相同的锁传递缺陷；**A2** 登记 `reindex` 绕过 `MemoryService.reindex()` 的入口一致性问题。
8. **IV**：单活跃事务定为每 Agent 最多一个；clock/random 作为 FsOps/事务依赖注入；`fsyncDir` EPERM 仅在启动探测 unsupported 时降级；`openAppend` 增加 O_APPEND/链接/身份复核；账本固定 16 MiB；manifest 字段改 `ledger_durability` 并明确描述源账本等级；Backup 全根 pending 中止、Export 源 Agent pending 中止且全局 ledger 变化中止。

## 十、v0.2 复审定向修订（R1–R5 / C1–C3）

| 项 | 修订 |
|---|---|
| R1 | 终态清理改为 purge Q → 删除 M → 删除 J；新增 `deletion:marker-removed`；M 缺失/J 存在时按 J 继续；不再产生 orphan marker |
| R2 | W2 增加“O 已恢复、J/M 未清理”证据与决策；新增 `deletion:original-restored`；只做 abort 清理，不再次 rename/删 O/写 T |
| R3 | Export v3 两次扫描均读取完整根 ledger 并比较 `bytes+sha256`；其他 Agent append 也中止，即使 source 过滤结果不变 |
| R4 | tombstone 示例补齐 `deletion_commit_seq`；manifest 字段统一 `ledger_durability`；durability 只记录 journal/manifest/doctor，不进入 marker；新增 canonical fixture 要求 |
| R5 | 在创建 journal/quarantine/index commit 前预检全局 txid、`(agent,memory)`、单活跃事务和高水位；append 前重复校验作为最后防线 |
| C1 | 同一 Agent 行按物理顺序 seq 严格递增且连续；跨 Agent 可交错；验证器检查物理顺序 |
| C2 | doctor 状态改用 `recovery_needed`；doctor 不取锁，不声称 recovering/恢复完成 |
| C3 | `openAppend` 明确 `nlink === 1` 拒绝 hardlink；symlink/hardlink/path replacement 三类测试独立 |

## 十一、v0.3 复审定向修订（B1–B4 / C4–C6）

| 项 | 修订 |
|---|---|
| B1 | `quarantined` 且 index 缺失/损坏/不含 txid 时直接 `blocked/index_commit_evidence_lost`；存在 pending J 且 Q 已出现时不得重建 index；W2 只在有效 index v2 明确证明未提交时 restore |
| B2 | 新事务预检扫描 root 下所有 Agent 的 pending journal/marker/quarantine txid；任一不可读/损坏即 fail-closed，不只看 ledger |
| B3 | journal v2 增加 `source_persona_id`；v2 卡保存原 persona，Legacy/v1 为 null；T/J 逐字段对照，W4/W5 不依赖原卡 |
| B4 | Export v3 `tombstones.jsonl` 始终必填，空 Agent 为 0 字节、非空时携带过滤行；v1/v2 仍 0 字节；补 Creator/Verifier 正反例 |
| C4 | `file_fsync_only` 不允许进入 cleanup_pending/purge/complete；保留 index_committed+Q，doctor 报 DURABILITY_LIMITED；不得称 durable |
| C5 | 明确每个 create/rename/unlink/atomic-replace 的父目录同步集合；rename 源/目标目录都要同步 |
| C6 | pending 时只允许 `I.seq = ledger_max + 1` 且 `I.last_txid = 唯一 pending J.txid`；其他差值 blocked |

## 十二、v0.4 复审定向修订（B1/B2）

### B1：按阶段重写 index 高水位矩阵

- 新增 `STAGE1B_INDEX_TRANSACTION_METADATA.md` §一bis：W1–W5 逐行列出 Tombstone、Index seq/last、决策。
- W1：O 存在/Q 无/T 无；index 若存在须为 `L_max/L_last` 且不含当前 txid；index 缺失可由 O/Q 证据 abort。
- W2：有效 v2 index 不含当前 txid，且 `I.seq=L_max`、`I.last=L_last` → restore；缺失/损坏/不一致 → W2bis blocked。
- W3：有效 index 含 txid，`I.seq=L_max+1`、`I.last=txid` → 继续。
- W4/W5：T 存在，`I.seq=T.deletion_commit_seq`、`I.last=txid`；T/J time 映射一致。
- 移除“任何 pending 都 +1”的笼统规则；无 pending 时 `I.seq=L_max`，否则 blocked。

### B2：Tombstone/Journal 时间字段映射

- 明确 `T.deleted_at === J.tombstone_at`；T 字段名保持 `deleted_at`，不改成 `tombstone_at`。
- canonical fixture 与 W4/W5 测试同时断言该时间值相等、各自字段名符合 schema。

修订只涉及设计文档；1a-7 的 432 项基线仍是历史回归，不是 1b 设计验证成绩。

## 十三、v0.5 复审定向修订（方案 A）

- 选择**方案 A**：进入 index_committed 后，先固定 `J.tombstone_at` 并持久化，再写 Tombstone。
- 固定后 `tombstone_at` 不可变；新增 `deletion:tombstone-time-fixed` checkpoint。
- W3b（T 未 append）复用 J 的时间值，不得重新生成。
- W4（T durable、J 仍 index_committed）要求 J.tombstone_at 非空且与 T.deleted_at 相等；为空或不一致 → blocked，不从 T 静默补齐。
- W5 同样校验时间映射；只有 J/T 一致才完成。
- Index 文档增加规范缩写映射：`I.seq := deletion_commit_seq`，`I.last_txid := last_committed_transaction_id`。
- 测试计划新增 W3b/W4/W5、时间不一致、时间缺失和 canonical fixture 用例。
