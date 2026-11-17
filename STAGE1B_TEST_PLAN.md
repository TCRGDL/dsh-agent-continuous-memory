# Stage 1b 测试计划

**状态**：1b-0 冻结候选  
**原则**：每项测试对应唯一状态/不变量；崩溃测试必须真实子进程 kill/restart，不能同进程调用恢复函数冒充；跳过项必须写平台原因。

## 一、测试层级

| 层级 | 目的 | 工具 |
|---|---|---|
| 单元 | journal/tombstone/index 解析与拒绝 | node:test |
| 组件 | 删除/恢复状态迁移 | MemoryService + FsOps fault |
| 崩溃 | 六个窗口真实进程终止 + 重启 | 子进程 + checkpoint |
| 归档 | v1/v2/v3 Backup/Export Creator/Verifier | archive fixture |
| 系统 | CLI/doctor/partial/read-only | CLI 子进程 + 文件快照 |

测试根一律为临时目录；不触碰 `H:\workwork\AgentMemory` 或默认根。

## 二、六个核心崩溃窗口

每个窗口用 `spawnSync(process.execPath, [testChild, ...])` 启动子进程；子进程在 checkpoint 被 SIGKILL（或 exit 99）；父进程检查现场，再在持锁的新进程中调用 `recoverDeletions()`，再断言。

| ID | 终止点 | 终止后预期证据 | 恢复动作 | 禁止动作 |
|---|---|---|---|---|
| W1 | `deletion:journal-prepared` 后 | J prepared；O 存在；Q 无；I 无 txid；T 无 | abort：删 J/M，O 原字节保留 | 写 T、移 O |
| W2 | `deletion:quarantine-renamed` 后、J 未推进 | J prepared；O 无；Q 存在身份匹配；I 无 txid | restore Q→O，删 J/M | 写 T、purge Q |
| W3 | `deletion:index-written` 后、J 未推进 | J quarantined；I 含 txid；Q 存在；T 无 | 推进 J，写 T，继续 cleanup | restore O |
| W4 | `deletion:tombstone-durable` 后、J 未推进 | J index_committed；T 存在；Q 存在 | 补 J cleanup_pending，purge Q | 重复 append T、restore O |
| W5 | `deletion:quarantine-purged` 后、J 未删 | J cleanup_pending；Q 无；T 存在 | 删 J/M，报告 completed | 重建 O |
| W6 | 任一损坏/矛盾现场 | 证据冲突 | 不移动/删除；doctor blocked | 猜测恢复 |

每个窗口断言：

- 重启前 J/M/I/T/Q/O 的路径、字节、dev/ino 与预期一致；
- 重启恢复只执行一次幂等操作；
- 第二次恢复不改变任何文件；
- 源卡 `persona_id`/`agent_id`/卡片字节在恢复后不被改写（若恢复原卡）。

## 三、故障注入矩阵

使用 1b-1 扩展的 `FsOps`：

| 故障点 | 错误 | 预期 |
|---|---|---|
| journal temp write | ENOSPC | 无 J 推进，原卡仍在 |
| journal rename | EIO | 旧 J 字节不变；恢复按旧状态 |
| quarantine mkdir | EACCES | 不 rename，J 清回/abort |
| quarantine rename | EIO | prepared 现场，恢复可 abort |
| index temp write | ENOSPC | 卡片在 Q，index 不变；恢复 restore |
| index rename | EIO | 旧 index 不变；恢复 restore |
| tombstone openAppend | EACCES | J 不推进 cleanup；Q/T 现场保留 |
| tombstone write | ENOSPC | 不得产生完整 T 行；J 不推进 |
| tombstone fsync | EIO | 行可能不完整；fail-closed，不标 durable |
| tombstone fsyncDir unsupported | ENOTSUP | 记录 file_fsync_only，显式报告 |
| purge unlink | EBUSY | J cleanup_pending 保留；重试恢复 |
| journal remove | EIO | Q/T 已完成，J 残留；恢复可完成 |

每个故障后检查：无 `.tmp` 残留、无重复 journal 记录、无半写 tombstone 行被当作有效、index 没有“已提交”假证据。

## 四、状态/损坏交叉测试

| 场景 | 预期 |
|---|---|
| journal 非 JSON / 重复 txid / 未知字段 | JournalCorrupt；不移动任何文件 |
| marker 缺失但 J 存在 | 可恢复，报告 marker_missing |
| marker 指向其他 txid/agent | blocked |
| marker 无 J | orphan_active_marker，blocked |
| index txid 与 J 不一致 | blocked，不能恢复/推进 |
| index 删除后 J index_committed | index_commit_evidence_lost，blocked |
| T 截断/重复 key/未知字段/重复 (agent,memory) | tombstone_corrupt，blocked |
| T 存在但 J 无对应 txid | tombstone_without_journal，blocked |
| Q 身份不匹配 J | identity_mismatch，保留 |
| O 与 Q 同时存在 | conflict，保留 |
| 孤儿 Q 无 J | orphan_quarantine，只报告不删除 |
| 多活跃 J | blocked，单事务约束 |

## 五、索引/防复活

- 删除后 `reindex()` 不把该卡放回 entries；`last_committed_transaction_id` 保留。
- 删除、备份、导出后重建 index，源卡不复活。
- Backup v2/v3 恢复判定原语：
  - tombstone `(agent,memory)` 命中且备份含同卡：1c 防复活原语返回 `blocked`（1b 只测原语，不做 Restore）。
  - 同 memory_id 不同 Agent：不命中、不屏蔽。
- Export v3 JSONL 与 Backup v3 tombstone 计数/来源一致。
- v1/v2 历史归档仍 valid；v3 严格验证；v3 空/非空/全删除/零记忆/多 Agent 同 ID。

## 六、只读/CLI/doctor

- `agent list/status`、`persona list`、`memory doctor` 在正常、空、pending、corrupt、orphan Q 场景零写入快照。
- 只读命令不取锁、不要求 TTY。
- `doctor` 输出分类稳定，JSON 可解析；不输出正文。
- 普通 read/list/search 遇 pending 无锁仍 `RecoveryIncompleteError`；有锁恢复；partial API 仅显式调用且 `partial:true`。
- 无锁 search 不写 index；有锁 reindex 写。
- CLI delete 修复后成功路径（1b-1 最小修复）与锁冲突测试。

## 七、平台与跳过

- Windows：symbolic link/hardlink 受限项跳过，必须记录；junction 可执行项实际执行。
- Linux：完整运行，包括 Windows 无法执行的文件链接/权限位测试。
- 不得把未执行的 crash test 标 PASS；不支持目录同步时记录 `file_fsync_only`，不记为 dir_sync 成功。
- Node 版本必须满足 `package.json` 的 `>=22.18.0`；低于版本的运行标为额外验证，不作为正式验收。

## 八、测试入口

- `pnpm test`（node --test）与 `pnpm test:single` 必须同集合、同统计。
- 辅助 fixture 放 `support/`，不得命名为 `*.test.ts` 或 `test-*`。
- 新增测试必须注册到 `scripts/run-tests.ts`；标准入口自动发现同名测试。
- 报告记录：OS、Node、pnpm、TS、tests/pass/fail/skip、跳过原因、typecheck、frozen install。
- 1a-7.6 的 432 项是历史基线，不写成 1b 成绩。

## 九、阶段验收最小集

1. W1–W6 全部真实子进程通过；
2. 故障矩阵关键项（journal/index/tombstone/purge）至少各一条；
3. v1/v2 历史包 valid，v3 空/非空/异常包按规则；
4. `(agent,memory)` 跨 Agent 不冲突；
5. persona 来源不被删除/恢复改写；
6. 无锁只读零写入；
7. Windows/Linux 记录完整、跳过原因明确。

## 十、rev2 新增/修订测试（B1–B7）

| 项 | 测试 |
|---|---|
| B1/B7 | 连续删除两张卡：T1 seq1/T2 seq2；历史 T1 不匹配当前 index last txid 仍合法；index 丢失后由 ledger max seq 重建高水位；ledger 空洞/损坏 blocked |
| B2 | J 已推进、M 落后任意合法阶段（prepared→quarantined→index_committed→cleanup_pending）分别 crash/restart；恢复以 J 为准并推进 M；M 领先 J / nonce 不符 blocked |
| B3 | 旧 `indexed` + index v1 无 txid → `legacy_indexed_unprovable` blocked；不写 T、不 purge、不 restore |
| B4 | W1/W2 终态为 aborted（无 T、O 保留）；W4/W5 终态为 complete（T 存在）；两种终态分别断言 |
| B5 | `tombstone_sha256` 对完整 JSON 行 + LF 求 hash；少/多 LF 的变体必须失败 |
| B6 | 同一 txid 不同 Agent/不同内容 → invalid；完全相同的全局重放 → 幂等不追加；`(agent,memory)` 冲突拒绝 |
| IV.1 | 每 Agent 一个 pending；Agent A/B 各有 pending 时分别恢复；root Backup 中止，Export 源 Agent 中止/其他 Agent ledger 变化中止 |
| IV.2 | 注入固定 clock/random，验证 canonical UTC、txid 格式/唯一性；不依赖真实时间 |
| IV.3 | `fsyncDir` 探测 unsupported 才允许 file_fsync_only；探测 supported 时 EPERM/EIO 必须中止 |
| IV.4 | `openAppend` 拒绝 symlink/hardlink/路径替换；前后 dev/ino 不一致 fail-closed |
| IV.5 | 账本 >16 MiB 时 Creator/Verifier/doctor 一致 fail-closed |
| A1 | CLI `init`/`delete` 修复后成功路径 + 缺锁/锁冲突/释放失败；`reindex` 改走 `service.reindex()`，pending 时先恢复/拒绝 |

## 十一、v0.2 复审新增测试（R1–R5 / C1–C3）

| 项 | 测试 |
|---|---|
| R1 | purge Q 后先删 M：在 `deletion:marker-removed` 后崩溃，重启时 M 不存在、J 仍存在；按 J/O/Q/I/T 证据完成；不得 orphan marker；再执行一次零变化 |
| R2 | Q→O restore 后在 `deletion:original-restored` 崩溃；重启看到 O 匹配、Q 无、T 无、I 无 txid、J 仍存在；只做 abort 清理，不再次 rename/删 O/写 T |
| R3 | Export 两次扫描完整根 ledger 的 bytes+sha256；仅其他 Agent append 一条 tombstone、source Agent 行不变时，Export 必须中止 |
| R4 | 固定 canonical fixture：字段顺序、UTF-8 bytes、末尾 LF、SHA-256 逐字节断言；缺 seq/多字段/字段乱序/无 LF 全部拒绝 |
| R5 | txid 跨 Agent 冲突、`(agent,memory)` 冲突在创建 journal / quarantine / index commit 前失败；断言 O、index seq、ledger 完全未变 |
| C1 | 同 Agent 行 seq 必须物理递增且 1..N 连续；跨 Agent 交错允许；集合正确但同一 Agent 乱序必须拒绝 |
| C2 | doctor 只报告 `recovery_needed`，不使用 `recovering`；不取锁、不证明恢复完成；不写任何文件 |
| C3 | `openAppend` 分别拒绝 symlink、hardlink（nlink>1）、路径替换（前后 dev/ino 不符）；三者独立测试 |

## 十二、v0.3 复审新增测试（B1–B4 / C4–C6）

| 项 | 测试 |
|---|---|
| B1 | 按 Index 证据矩阵逐格测试：W1 有/无 index 的 abort；W2 有有效旧 index（L_max/L_last）restore；W2 index 缺失/损坏 blocked；W3 有 txid 继续；W4/W5 T seq 匹配完成；在 `deletion:index-written` 后 kill、删除/损坏 index，J/Q 保留，不恢复/不写 T/不 purge |
| B2 | Agent A pending（journal/marker，ledger 无 txid），Agent B 注入相同 txid 创建删除：B 在 journal/rename/index 前失败；A 现场字节不变；同时验证 `T.deleted_at === J.tombstone_at` 的 canonical fixture |
| B3 | journal 含 `source_persona_id`；v2 卡删除后 T/J 一致，Legacy/v1 为 null；W4/W5 用 J 校验 T，Q 已 purge 仍成立 |
| B4 | Export v3 非空 ledger Creator/Verifier 正例；空 ledger 0 字节正例；v1/v2 非空仍 invalid |
| C4 | dirSync=unsupported 时只到 index_committed + Q；不得 cleanup_pending/purge/complete；doctor 报 DURABILITY_LIMITED；不得声称 durable |
| C5 | rename O→Q 同步 memories+quarantine 两个父目录；恢复同步两个；purge 只同步 quarantine；journal/marker/index 同步 agentDir；tombstone 创建/append 同步 root |
| C6 | W1/W2 无当前 T 时 I.seq=L_max、last=L_last；W3 无 T 且 I 含 txid 时 I.seq=L_max+1；W4/W5 T 存在时 I.seq=T.seq；任何不符 blocked |

## 十三、v0.5 复审新增测试（方案 A 时间时序）

| 项 | 测试 |
|---|---|
| W3b | J=index_committed、tombstone_at 已固定、T 未 append；在 `deletion:tombstone-time-fixed` 后 kill；重启必须复用 J 的时间值构造 T，不得重新生成 |
| W4 | 在 `deletion:tombstone-durable` 后 kill；J 仍 index_committed 且 tombstone_at 非空；重启验证 `T.deleted_at === J.tombstone_at`，补 hash 后 cleanup |
| W5 | Q 已 purge、J/M 未清理；验证时间映射，J/T 一致才完成 |
| 时间不一致 | J.tombstone_at 非空但与 T.deleted_at 不同 → blocked，不覆盖任一方 |
| 时间缺失 | T 存在但 J.tombstone_at 为空 → blocked（方案 A 不从 T 补齐） |
| canonical | 固定 fixture 逐字节验证 T 行 + LF hash，同时断言 `T.deleted_at === J.tombstone_at` 且 T 无 `tombstone_at` |
