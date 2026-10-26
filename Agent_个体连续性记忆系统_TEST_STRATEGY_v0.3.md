# Agent 个体连续性记忆系统：测试策略

**版本：v0.3（配套计划书 v0.9）**  
**状态：测试策略草案，不代表下列测试已全部实现或通过。**

## 1. 测试目标

测试用于验证可观察行为，而不是证明系统“绝对安全”或每种断电方式都能恢复。

1. 保存、查找、更新、归档、删除与导出行为有明确结果。
2. 索引可从活动正文重建；在有可用 tombstone 的受管理流程中，已删除记忆不会复活。
3. 文件系统异常、崩溃和索引损坏不会被静默说成成功。
4. 事务状态、索引内 `last_committed_transaction_id`、隔离卡身份和 tombstone 共同决定恢复，不靠单条状态猜测。
5. Adapter 不允许模型提供身份、分类、敏感级别或分享策略授权。
6. 记忆正文只按授权进入实际构建的云端请求；扫描、审计与外发清单能力如实标明边界。
7. 普通问题不会全库注入；跨 Agent 私有记忆不会越权访问。
8. 审查包不意外包含真实记忆、密钥或无关文件。

同 OS 用户下的应用层目录隔离不防御任意同权限恶意代码；秘密扫描不是完备 DLP；`classified_by` 不是签名；`fsync`、原子替换和本地权限不提供跨所有设备/文件系统的绝对保证。

## 2. 分阶段验证

### 2.1 阶段 1a：本地核心

- CRUD、归档、搜索和导出基本路径。
- 路径规范化、符号链接/硬链接/junction/大小写和 Windows 保留名称等平台相关测试。
- 索引损坏/截断后独立重建；重建遇完整性问题时不覆盖旧权威索引。
- 重建显示处理进度，并且超时/取消不会提交半成品索引。
- `FsOps` 生产实现与故障注入实现遵循相同调用路径。
- 空锁文件的短暂重试和明确错误；残留锁不会按年龄自动删除；锁 break 需要确认并记审计；`memory doctor` 提供人类可读的锁状态说明与建议命令，但不能自动解除锁。
- 归档/软删除后不进入普通活动召回；此阶段不承诺隔离式物理删除恢复保证。
- `backup` 写闸门在备份期间拒绝新写入，最终包内没有未结清事务；`export` 不暂停写入，但遇到活跃事务或一致性校验失败时必须中止。

### 2.2 阶段 1b：删除事务恢复

状态转换细节以同目录独立文件 `Agent_个体连续性记忆系统_DELETE_TRANSACTION_CONTRACT_v0.1.md` 为准。下表测试必须经过生产相同的删除/恢复代码路径：

| 测试名 | 故障注入点 | 预期结果 |
|---|---|---|
| `partial_write_leaves_original_intact` | 新卡写入部分字节后抛错 | 旧卡不变；部分新卡不成为活动卡；明确失败 |
| `prepared_write_failure_does_not_move_card` | `prepared` 日志写入前/时故障 | 正文未移动、无 tombstone；残留标记只有在证据完整时清除 |
| `crash_after_quarantine_recovers_original` | 隔离 rename 后、`quarantined` 状态落盘前终止 | 若索引仍包含目标且索引事务 ID 不匹配，按文件身份恢复原卡 |
| `index_commit_before_state_persistence_recovered_by_txn_id` | 索引提交后、`index_committed` 落盘前终止 | 从索引内 transaction ID 识别本次提交，补齐事务状态与 tombstone |
| `crash_after_index_committed_repairs_tombstone` | 状态落盘后、tombstone 落盘前终止 | 不恢复原卡；补写 tombstone 后清理 |
| `crash_after_tombstone_before_cleanup` | tombstone 已落盘，隔离文件未清理 | 逻辑删除保持完成；只重试清理 |
| `disk_full_during_index_commit_recovers_original` | 隔离后索引写/同步返回 `ENOSPC` | 未提交时恢复原卡；证据不完整时保留隔离卡并阻断写入 |
| `directory_sync_failure_is_not_silent` | 文件操作后目录同步失败 | 错误被报告并进入恢复/降级，不能宣称强耐久性提交 |
| `delete_then_rebuild_does_not_resurrect` | 删除完成后移除/损坏索引 | 重建活动索引时 tombstone 仍阻止已删卡复活 |
| `read_during_delete_returns_recovering` | 读操作与事务窗口交错 | 读操作返回 `stale/recovering`，不输出过期活动视图 |

另须测试在 `prepared` 写入前磁盘满、隔离后磁盘满、文件同步失败、目录项同步失败、rename 失败、清理失败和隔离身份不匹配等情况下，系统不误删、不误恢复、不谎报成功。无法自动判定时必须保留证据并阻断写入。

**为何不把阶段 1b 缩减为两类测试：** 部分写入和索引损坏分别验证写入原子性与索引重建，却不能验证删除事务状态机中多个不同的提交边界。隔离后恢复原卡、索引提交后补写 tombstone、tombstone 后只清理隔离文件，是不同的不变量；六类核心场景均保留。范围控制方式是避免对所有 OS × 系统调用 × 错误码做完全笛卡尔穷举，而不是删掉关键状态边界测试。

### 2.3 阶段 2：Adapter 与隐私控制

- 模型工具 schema 只接受 `content`、可选 `sourceRefs`、可选 `eventTime`，并设置 `additionalProperties: false`。
- `model_forged_content_class_ignored_by_adapter`：伪造 `contentClass=distilled` 不得降低限制；审计有记录，不包含不必要的正文内容。
- `forged_agent_id_does_not_cross_agent_boundary`：伪造 Agent ID 不得跨越私有记忆边界。
- `allow_cloud_context_false_excludes_memory_body`：关闭开关后 mock 最终请求载荷不包含任何记忆正文片段；测试必须检查最后的请求载荷，而不是只检查策略函数返回值。
- 设置/CLI 文案明确提示该开关只阻止记忆系统主动注入，不会让模型忘记此前已见内容，也不阻止用户手动粘贴或其他工具独立发送。
- `distilled_secret_pattern_is_blocked`：distilled 正文含形似 API key 的字符串时拒绝或隔离，提示不复述匹配内容。
- `scan_override_bound_to_one_content_hash`：误报复核绑定单个文件/哈希和理由，不能全局放行。
- 手动粘贴内容与模型复述此前见过的内容不属于 `allowCloudContext=false` 能完全控制的路径，测试与产品说明都不得夸大。
- `classified_by` 字段即使被卡片篡改也不能改变授权决策；权限判定只由 Adapter 调用路径与可信宿主上下文决定。
- `adapter_explicit_field_pick_blocks_shallow_merge`：模型原始对象含 `agentId`、`contentClass`、`sensitivity`、`sharePolicy`、未知字段及 `__proto__`/原型相关输入时，Adapter 只提取允许的业务字段，并从可信上下文逐项组装核心入参；禁止原对象直接参与 `Object.assign`、对象展开或通用 merge 权限对象构造。额外字段要按契约拒绝或记录审计，不能覆盖宿主值。

### 2.4 Schema 迁移

当前没有真实 schema 迁移路径时，只测试当前版本读取/验证并保留原文件的基本行为，不编写虚假的迁移混沌测试。第一个真实迁移出现时，必须补充 copy-on-write、原文件保留、原子切换失败与回滚测试。

## 3. 固定行为回归测试清单

阶段 0 冻结这些测试名与预期；之后按实际缺陷追加，不随意删除失败用例。

1. `delete_then_rebuild_does_not_resurrect`
2. `backup_before_delete_with_new_tombstone_does_not_resurrect`
3. `backup_before_delete_without_tombstone_warns`
4. `correction_supersedes_old_fact`
5. `shared_lesson_not_reported_as_experienced`
6. `model_forged_content_class_ignored_by_adapter`
7. `path_traversal_rejected`
8. `second_writer_rejected`
9. `disk_full_during_index_commit_recovers_original`
10. `partial_write_leaves_original_intact`
11. `index_commit_before_state_persistence_recovered_by_txn_id`
12. `empty_lock_file_is_not_auto_deleted`
13. `backup_blocks_writes`
14. `export_aborts_on_active_transaction`
15. `allow_cloud_context_false_excludes_memory_body`
16. `distilled_secret_pattern_is_blocked`
17. `scan_override_bound_to_one_content_hash`
18. `read_during_delete_returns_recovering`
19. `index_rebuild_integrity_issue_preserves_old_index`
20. `forged_agent_id_does_not_cross_agent_boundary`
21. `adapter_explicit_field_pick_blocks_shallow_merge`

## 4. 文件系统注入策略

详见同目录独立文件 `Agent_个体连续性记忆系统_FSOPS_FAULT_INJECTION_v0.1.md`。Adapter 权限入口详见 `Agent_个体连续性记忆系统_ADAPTER_INPUT_CONTRACT_v0.2.md`。最低要求：

- `FsOps` 以狭窄接口覆盖关键写入、同步、rename、目录操作、身份查询和清理。
- 生产与测试必须走同一业务调用路径；测试实现按操作/调用序号注入错误。
- `writeAll` 可写部分字节后失败；可注入 `ENOSPC`、`EIO`、`EACCES`、rename 失败、`syncFile`/`syncDir` 失败。
- 指定事务阶段的模拟崩溃须用独立子进程终止后重启恢复，不将可捕捉异常完全等同于进程死亡。

## 5. 锁、备份与用户可见状态

- 第二写者被拒绝。锁初始化期间读到空文件，做有上限的短暂重试后给出诊断，不删除锁。
- `memory lock status` 应显示锁文件字段、PID、创建时间与进程存活检查结果；无法可靠判定时显示 `unknown`。`memory lock break --force` 必须要求用户确认并写入审计日志。
- `memory doctor` 应给残留锁提供可理解的诊断和建议命令，但不得自动删除锁。进程“未发现”只是一条诊断线索，不能单独证明锁可安全移除。
- 读操作遇到活跃事务标记时输出：“记忆库正在从上次中断中恢复，当前结果可能不完整；请运行 `memory doctor`，恢复完成后重试。”
- `backup` 期间显示“备份期间暂不接受写入”。`export` 不暂停写入，但出现活动事务或视图不一致时中止，不生成伪完整包。
- 索引重建显示已处理文件数，并支持可配置超时；超时不提交部分索引。

## 6. 审查包、扫描与外发文案

- 默认只接受显式白名单；测试真实/假密钥、假记忆目录、绝对路径、敏感日志、符号链接、junction、硬链接和 ZIP 路径穿越。
- 人工复核仅针对单个文件/哈希与具体误报理由；真实密钥不准通过误报流程放行。
- Manifest 扫描状态用 `no_pattern_match` 或 `passed_with_known_limits` 等明确值，不用 `clean` 或 `safe`。扫描未命中已知模式不证明无秘密。
- 请求载荷 SHA-256 指纹后置到实际 Adapter 外发路径稳定后；即便未来加入，也只称“本地请求载荷指纹（仅客户端一致性检查）”。
- 审计日志用于观测/取证，不是预防控制；MVP 只输出本地原始 CLI 日志，不做用户可见聚合，也不增加每日/每周新增趋势、召回命中率等常驻产品统计。保留排障所需的当前状态、最近一次关键操作结果和重建进度。

## 7. 平台矩阵与结果记录

每次正式测试记录：

- OS/版本、Node.js 与 pnpm 版本；目录所在文件系统/类型（例如本地 NTFS、POSIX、本地同步目录）。
- `pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm test` 的实际结果。
- 通过/失败/跳过数量，以及每个跳过项的理由。
- 注入操作/错误码/事务状态、进程退出阶段、恢复后活动卡/隔离卡/索引/tombstone 状态。
- 是否使用真实外发请求；任何本地载荷指纹都不得声称证明服务端收到的内容。

Linux 通过不等于 Windows 通过；模拟磁盘满不等于真实断电；`fsync` 成功不等于硬件提供无条件持久化。正式报告还应记录 OS、Node 版本、文件系统/存储目录类型；`memory doctor` 不得把未验证的网络/同步目录或硬件写缓存描述成已保证。

## 8. 失败处理

1. 每项发现给出最小复现和固定回归测试。
2. 数据不可恢复、权限绕过、未授权外发和误删除列为阻断项。
3. “建议已提出”“代码已修改”“测试通过”“独立审查通过”必须分开记录。
4. 修复后重跑相关测试与全量测试；不只报告“已修复”。
