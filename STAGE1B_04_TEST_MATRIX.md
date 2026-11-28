# Stage 1b-4 rev2.3 测试矩阵

Windows 11 / Node v24.21.0 / pnpm 11.28.5 / TypeScript 5.9.3  
`pnpm test` 与 `pnpm test:single`：**581 tests / 568 pass / 0 fail / 13 skipped**。  
Linux：581 / 580 / 0 / 1，见 `docs/linux-ci.txt`。skip 不计 PASS。

## W1–W5：真实 child-process crash windows

所有窗口均使用 `assertCrash()`：平台相关 SIGKILL 断言 + `error === undefined` + `crash-proof.json` checkpoint + stdout + 恢复前 J/M/I/T/O/Q 现场。`assertScene()` 统一校验 Marker 的 `agent_id/txid/nonce` 与 Journal 一致。

| 窗口 | checkpoint | 恢复前现场断言 | 恢复结果 | 状态 |
|---|---|---|---|---|
| W1 | `deletion:journal-prepared` | J prepared、M 不存在、O 原字节存在、Q 目录存在且空、T 无、I 未提交 | abort；O 不变、M/J 清理、T 无 | PASS |
| W2 | `deletion:quarantine-renamed` | J prepared、M prepared、O 无、Q 1 个原卡（字节 + dev/ino + quarantine_name）、T 无、I 未提交 | Q→O；M/J 清理、Q 空 | PASS |
| W3 | `deletion:index-written` | J/M quarantined、O 无、Q 1 个原卡、T 无、I 已提交 txid/seq | 继续 append T，complete | PASS |
| W4 | `deletion:tombstone-durable` | J/M index_committed、O 无、Q 1 个原卡、T 存在且字段匹配、J hash 允许 null、I 已提交 | cleanup + purge + complete | PASS |
| W5 | `deletion:quarantine-purged` | J/M cleanup_pending、O 无、Q 空、T 存在且 J hash 非空并匹配 `sha256(T.raw)`、I 已提交 | 清 M/J，不重建 O | PASS |

退出状态语义：

- POSIX：`signal === 'SIGKILL'`；
- Windows：`status !== 0 && signal === null`；
- 两端：`error === undefined`、proof checkpoint 精确、stdout 有该 checkpoint。

## W6：`COMPONENT-INJECTION / NOT SIGKILL`

W6 是静态证据冲突分类，不是崩溃窗口，不进入上表，也不计入真实 SIGKILL 覆盖率。

| 场景 | 证据 | 状态 |
|---|---|---|
| marker txid 篡改 | 组件级注入；classify 后与 executor 后完整 J/M/I/T/O/Q 快照一致 | PASS（非 SIGKILL） |
| J tombstone hash 篡改（W5） | 组件级注入；W6，classify/executor 后完整快照一致 | PASS（非 SIGKILL） |
| Marker ahead / nonce mismatch | 源码分支存在，未独立构造 | PARTIAL |
| O/Q 同时存在/都不存在/身份不符 | 源码分支存在，未独立构造 | PARTIAL |

## R1 / R2：恢复过程再次中断

| 场景 | 证据 | 状态 |
|---|---|---|
| R1 `deletion:marker-removed` | 真实 child SIGKILL；恢复前 J cleanup、M 无、Q 空、T hash 非空且匹配 `sha256(T.raw)`、I 提交；恢复清 J；第二次恢复零变化 | PASS |
| R2 `deletion:journal-quarantined` → `original-restored` | 两次真实 child SIGKILL；恢复前 J quarantined/M prepared/O 无/Q 1、I 未提交/T 无；恢复后 J quarantined/M prepared/O 恢复且 dev/ino 一致/Q 空；再次恢复清 M/J，O 不变 | PASS |

## No-mutation 快照

`recovery-v2.test.ts` 的 `snapshot()` 记录：

- J/M/I/T 的存在状态与 base64 字节；
- O 的存在状态与 base64 字节；
- Q 目录本身存在状态、排序后的文件名集合、每个文件字节。

调用场景：

| 场景 | 快照时机 | 状态 |
|---|---|---|
| W2bis Index missing | 删除 Index 后、classify 前；classify 后；executor 后 | PASS |
| W6 marker txid 冲突 | marker 篡改后、classify 前；classify 后；executor 后 | PASS |
| W5 tampered hash | J hash 篡改后、classify 前；classify 后；executor 后 | PASS |
| F-01 unsupported | 初始事务现场形成后；unsupported recovery 抛错后 | PASS |

## Executor / 服务 / CLI

| 项目 | 证据 | 状态 |
|---|---|---|
| Classifier 只读 | W2bis/W6/hash 快照 | PASS |
| Executor 只执行 plan | W2bis/W6 blocked 不写；W1–W5/R1/R2 恢复 | PASS |
| file_fsync_only | unsupported 返回 DURABILITY_LIMITED；supported 实际 root sync + 读回 | PASS |
| ensureRecovered / recoverDeletions v2 | `tests/deletion-v2.test.ts`、crash 测试 | PASS |
| CLI recover | `tests/cli-lock-fixes.test.ts` | PASS |
| v1 路径不误走新恢复 | 旧测试套件继续通过 | PASS |

## 平台

| 项目 | 状态 |
|---|---|
| Windows `test` / `test:single` | PASS（581/568/0/13） |
| Linux `test` / `test:single` | PASS（581/580/0/1，见 docs/linux-ci.txt） |
| Typecheck / frozen install | PASS |
| 越界实现 1b-5/1b-6/1b-7/1c | 未实现 |

## 剩余 PARTIAL

- W6 Marker ahead / nonce mismatch、O/Q 冲突分支未独立构造；
- 未做 phase × errno × platform × Agent 数量笛卡尔积。
