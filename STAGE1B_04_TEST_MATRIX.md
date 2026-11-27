# Stage 1b-4 测试矩阵

Windows 11 / Node v24.21.0 / pnpm 11.28.5 / TypeScript 5.9.3  
`pnpm test` 与 `pnpm test:single`：**581 tests / 568 pass / 0 fail / 13 skipped**。  
Linux：581 / 580 / 0 / 1，见 `docs/linux-ci.txt`。skip 不计 PASS。

## W1–W6

| 分类 | 证据 | 状态 |
|---|---|---|
| W1 abort | 组件级 + 真实 child SIGKILL `deletion:journal-prepared`；proof + J prepared + M 不存在 + O 保留 + T 无 | PASS |
| W2 restore | 组件级 + 真实 child SIGKILL `deletion:quarantine-renamed`；proof + J prepared/M prepared/O 无/Q 有/T 无 | PASS |
| W2bis blocked | W2 场景删除 Index；J bytes 不变，Q/J/M 保留 | PASS（组件级注入） |
| W3 continue | 组件级 + 真实 child SIGKILL `deletion:index-written`；append T，complete | PASS |
| W3b fixed time | checkpoint `tombstone-time-fixed`；T.deleted_at === J.tombstone_at | PASS（组件级注入） |
| W4 finish | 组件级 + 真实 child SIGKILL `deletion:tombstone-durable`；cleanup + purge | PASS |
| W5 complete | 组件级 + 真实 child SIGKILL `deletion:quarantine-purged`；M/J 清理 | PASS |
| cleanup_pending + Q | checkpoint `deletion:journal-cleanup-pending`；只 purge 匹配 Q | PASS（组件级注入） |
| R1 marker-removed | 真实 child SIGKILL `deletion:marker-removed`；J 收尾，第二次恢复零变化 | PASS |
| R2 original-restored | 真实 child SIGKILL `deletion:original-restored`；恢复后幂等清理 | PASS |
| W6 blocked | 组件级事务内注入：marker txid 篡改；J/M/T/I/Q 字节不变 | PASS（非 SIGKILL） |
| W5 tampered hash | 组件级事务内注入：J hash 全 0；W6，J/M/T/I/Q 字节不变 | PASS（非 SIGKILL） |
| Marker ahead/nonce mismatch | W6 分支，独立用例未穷举 | PARTIAL |
| O/Q 同时/都无/身份不符 | W6 分支，独立用例未穷举 | PARTIAL |

## Classifier 只读

- `classifyDeletionV2()` 只调用读取 helper；
- W2bis/W6/W5-hash 用例在 classify 后比较 J/M/T bytes；
- 不创建/删除/升级 Index、Tombstone、Marker。

## Executor

- 仅按 plan action 执行；
- W2bis/W6 不写；
- W2 restore 后 checkpoint `deletion:original-restored`；
- W3/W3b append 一次 T；已存在时 helper 幂等；
- W4 不重写 T；
- `file_fsync_only` 不 purge/complete；支持平台必须先实际 root sync + 读回；unsupported 场景比较 J/M/I/T/Q 快照；
- 所有失败保留 J/M/Q/T。

## 真实 child-process SIGKILL

`tests/recovery-crash.test.ts`，child 写入 `crash-proof.json` 并输出 `checkpoint:<name>` 后 SIGKILL，父进程断言 proof、非零退出状态、现场，再独立重启恢复：

- W1 deletion:journal-prepared：PASS；
- W2 deletion:quarantine-renamed：PASS；
- W3 `deletion:index-written`：PASS；
- W4 `deletion:tombstone-durable`：PASS；
- W5 `deletion:quarantine-purged`：PASS；
- R1 `deletion:marker-removed`：PASS + 第二次恢复零变化；
- R2 `deletion:original-restored`：PASS。

## 服务/CLI

| 项目 | 证据 | 状态 |
|---|---|---|
| ensureRecovered v2 | `tests/deletion-v2.test.ts` 自动恢复后继续删除 | PASS |
| recoverDeletions v2 | 同上 / crash 测试 | PASS |
| CLI recover | `tests/cli-lock-fixes.test.ts` | PASS |
| v1 不误走新恢复 | 旧 `recoverDeletions` 路径保留；v1 测试套件继续通过 | PASS |

## 平台

| 项目 | 状态 |
|---|---|
| Windows `test` / `test:single` | PASS（581/568/0/13） |
| Linux | PASS（581/580/0/1，见 docs/linux-ci.txt） |
| Typecheck / frozen install | PASS |
| 越界实现 1b-5/1b-6/1b-7/1c | 未实现 |

## 剩余 PARTIAL

- W6 marker ahead/nonce、O/Q 冲突只有源码分支，未独立构造测试；
- 未做 phase × errno × platform × Agent 数量笛卡尔积。
