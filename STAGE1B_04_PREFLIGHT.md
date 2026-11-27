# Stage 1b-4 preflight note

## 核对范围

- `DELETE_TRANSACTION_CONTRACT_v1.md` §2–§8
- `STAGE1B_INDEX_TRANSACTION_METADATA.md`
- `TOMBSTONE_FORMAT_v1.md`
- `STAGE1B_TEST_PLAN.md`
- Stage 1b-3 Delivery / Review v0.4
- 当前 `deletion-v2.ts`、`deletion-journal-v2.ts`、`deletion-marker.ts`、`index-v2.ts`、`tombstone-writer.ts`

## 结论

W1–W6 的冻结证据、迁移方向和不可逆点与当前正常路径一致，未发现需要修改 Journal/Index/Tombstone Schema 的冲突。以下为按现有冻结契约实现的明确点：

1. `cleanup_pending` + Q 仍存在：§2.4 明确允许，恢复继续 purge，不属于新的状态。
2. `index_committed_at`：只作为已提交阶段的记录字段；恢复判定使用 J.phase、J.deletion_commit_seq、I.seq/I.last。
3. W4 的 T durable：冻结契约要求“T 完整 durable”。当前 J 没有独立的 T durable 标志；恢复只能以 T 行与 J 时间/字段完全匹配、且 J 记录的 phase 未到 cleanup 作为可观察证据。若恢复时 T 与 J 时间不一致或 J 时间缺失，必须 blocked，不静默补齐。
4. W5 purge/Q 目录同步未知：以 J.phase=cleanup_pending 且 T 匹配为前提；Q 已无时清 M/J。目录同步能力不满足时不得进入 complete。
5. W6 阻断范围：仅当前 Agent 的恢复被 blocked；根级全局预检仍阻止新事务，不修改其他 Agent 的 J/M/Q/T。
6. 恢复自身再次崩溃：每个执行步骤先写证据再执行动作；重复执行按 J 当前 phase 重新分类，已完成的删除/清理动作幂等。

## 实现约束

- Classifier 只读，先返回分类与证据理由；
- Executor 只执行分类允许动作；
- 不新建 Schema，不修改 1b-3 正常路径语义；
- 真实 SIGKILL 与 mock checkpoint 证据分开标注。
