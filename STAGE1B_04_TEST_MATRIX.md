# Stage 1b-4 测试矩阵

Windows 11 / Node v24.21.0 / pnpm 11.28.5 / TypeScript 5.9.3  
`pnpm test` 与 `pnpm test:single`：**581 tests / 568 pass / 0 fail / 13 skipped**。  
Linux 见 `docs/linux-ci.txt`。skip 不计 PASS。

## W1–W6

| 分类 | 证据 | 状态 |
|---|---|---|
| W1 abort | component + real child SIGKILL `deletion:marker-prepared`；O bytes 不变，M/J 清理 | PASS |
| W2 restore | checkpoint journal-quarantined；Q→O，M/J 清理 | PASS |
| W2bis blocked | W2 场景删除 Index；J bytes 不变，Q/J/M 保留 | PASS |
| W3 continue | component + real child SIGKILL `deletion:index-written`；append T，complete | PASS |
| W3b fixed time | checkpoint tombstone-time-fixed；T.deleted_at === J.tombstone_at | PASS |
| W4 finish | checkpoint tombstone-durable；T 已存在，cleanup + purge | PASS |
| W5 complete | component + real child SIGKILL `deletion:quarantine-purged`；M/J 清理 | PASS |
| W6 blocked | marker txid 篡改；J/M bytes 不变 | PASS |\n| W5 tampered hash | J hash 改为全 0；W6，J/T bytes 不变 | PASS |
| cleanup_pending + Q | `tests/recovery-v2.test.ts` checkpoint journal-cleanup-pending；恢复只 purge 匹配 Q | PASS |
| Marker 合法落后 | Classifier 允许 marker phase < J phase | PASS |
| Marker ahead/nonce mismatch | W6 分支，单独用例未穷举 | PARTIAL |
| O/Q 同时/都无/身份不符 | W6 分支，单独用例未穷举 | PARTIAL |

## Classifier 只读

- `classifyDeletionV2()` 只调用读取 helper；
- W2bis/W6 用例在 classify 后比较 J/M bytes；
- 不创建/删除/升级 Index、Tombstone、Marker。

## Executor

- 仅按 plan action 执行；
- W2bis/W6 不写；
- W2 restore 后 checkpoint `deletion:original-restored`；
- W3/W3b 只 append 一次 T；已存在时 append helper 幂等；
- W4 不重写 T；
- `file_fsync_only` 不 purge/complete，抛 `DURABILITY_LIMITED`；
- 所有失败保留 J/M/Q/T。

## 真实 child-process

`tests/recovery-crash.test.ts`：

- W2 SIGKILL + restart：PASS；
- W4 SIGKILL + restart：PASS；
- recovery-again SIGKILL at original-restored：PASS。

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
| Linux | 见 `docs/linux-ci.txt` |
| Typecheck | PASS |
| 越界实现 1b-5/1b-6/1b-7/1c | 未实现 |

## 剩余 PARTIAL

- 未对每个 W 分支做 phase × errno × platform 笛卡尔积；
- 未做 W1/W3/W5 的真实 SIGKILL（只做 W2/W4 与 recovery-again 代表性边界）。
