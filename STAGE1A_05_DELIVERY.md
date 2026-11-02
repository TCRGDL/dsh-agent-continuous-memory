# 阶段 1a-5 交付：单写者实例锁

- **版本**：2026-11-01
- **设计**：`STAGE1A_05_DESIGN.md`
- **范围**：`<root>/.lock`、状态查询、显式破锁、CLI 串行化；不含租约/心跳、多进程并发写、跨机器锁

---

## 一、实现

新增 `src/core/lock.ts`：

```ts
AgentLock.acquire(root?, { command?, attempts?, delayMs? }): AgentLock
lock.release(): boolean
lockStatus(root?): { held, path, info?, pidAlive?, problem? }
breakLock(root, { force, reason }): LockStatus
```

锁文件 `<root>/.lock` 是一行 JSON：`version/pid/host/nonce/acquiredAt/command?`。

- 获取：`O_EXCL` 写入（经 `writeExclusive`＋FsOps），失败时区分"已有合法持有者"与"空/不可解析"；
- 空或不可解析：限次重试后抛 `LockError`，**不删除**；
- 释放：`removeIfSameFile`，只有仍是自己创建的那个文件才删除；
- 破锁：必须 `--force` + 非空 `--reason`，否则 `ValidationError`；
- 新增错误 `LockError`（code `LOCKED`，带 `details` 提示如何显式破锁）。

## 二、CLI 接入

- 新增 `lock --root <dir> status` 与 `lock --root <dir> break --force --reason "<why>"`（可选 `--expect-nonce`）；
- 除 `lock` / `pack` / 帮助外，**所有**访问记忆根的命令派发前取锁、`finally` 释放，**包括 `policy` 的查询与 `--set`**；
- 只读命令也串行化：`list/search` 可能重建索引（写 `index.json`），1a 阶段按保守选择处理；
- 释放失败（锁文件已变化）时向 stderr 输出 `[LOCK]` 告警，不删除新锁。

## 三、行为边界

| 场景 | 行为 |
| --- | --- |
| 第二个进程启动 | `LOCKED`，消息含持有者 pid/host/时间 |
| 锁文件为空 | 重试后 `LOCKED`，文件保留 |
| 锁文件来自崩溃进程 | 不自动清除；`lock status` 可看到 `pidAlive` 提示 |
| 人为确认后 | `lock break --force --reason` 清除；`pidAlive` 为真时告警"PID 似乎仍存活"；输出回显 reason（不宣称形成持久审计） |
| 破锁前锁已换人 | `--expect-nonce` 与当前 nonce 不符时 `LOCKED`，新锁保留 |
| 释放时锁已被替换 | 不删除；CLI 输出 `[LOCK]` 警告并返回 false |

`pidAlive` 仅用于提示，不驱动任何自动行为。

## 四、测试（新增 17 条，合计 186）

`lock_records_pid_and_nonce`、`second_writer_rejected`、`empty_lock_file_is_not_auto_deleted`、`stale_lock_is_not_removed_by_age`、`lock_status_reports_holder`、`release_does_not_remove_a_replaced_lock`、`lock_break_requires_confirmation`、`cli_second_instance_is_rejected`、`cli_lock_break_requires_force_and_reason`、`lock_break_does_not_remove_replacement_lock`、`lock_break_reports_lock_changed_since_inspection`、`cli_policy_set_is_blocked_by_existing_root_lock`、`cli_policy_query_uses_root_lock`、`cli_lock_break_warns_when_holder_alive`、`lock_acquire_fails_closed_when_identity_cannot_be_verified`、`cli_lock_status_accepts_documented_flag_first_order`、`cli_lock_break_accepts_documented_flag_first_order`。

既有 169 条在 CLI 接入锁后全部保持通过；本轮补 8 条回归/CLI/故障注入测试后总计 186 条。

### 实测（Windows 11 / Node 24.21.0，同一轮）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 186 / pass 183 / fail 0 / skipped 3
```

> 早前的 178/175 与 183/180 是锁回归与参数解析修正前的结果，仅作历史保留。

### 复审修正（v0.1）

- **P1 参数顺序**：`status` / `break` 现在可以出现在 flags 之后，与 usage 一致；`lock --root <dir> status` 与 `lock status --root <dir>` 等价。新增两条按文档顺序调用的 CLI 测试。
- **P2 身份获取失败**：`AgentLock.acquire()` 在 `writeExclusive` 返回 `null` 身份时抛 `LockError`，**不返回句柄、不执行业务命令、不删除文件**，并在消息中说明"文件可能已创建，需人工确认后清理"。新增故障注入测试 `lock_acquire_fails_closed_when_identity_cannot_be_verified`（`fstat` 首次调用失败），确认文件保留且后续仍可人工处理。

## 五、已知限制

1. **仅本机文件系统**：网络盘上的 `O_EXCL` 语义不保证，不承诺跨机器互斥。
2. **无租约/心跳/自动过期**：崩溃留下的锁需要人工破。
3. **库调用者不自动加锁**：`MemoryService` 不隐式取锁；**直接调用 `MemoryService` 而未持有 `AgentLock` 的调用方不受单写者锁保护**。CLI 与显式 `AgentLock` 调用者负责；Adapter 应在会话生命周期取锁（1b/适配层处理）。
4. 只读命令与 `policy` 也串行化，属 1a 保守取舍；后续可细分"需要写索引/策略"的命令。
5. 破锁是显式管理操作，`--reason` 只表达意图并回显，**不构成持久审计记录**；没有审计历史。

## 六、请重点检查

1. 只读命令是否也应该取写锁（当前取，因为可能重建索引）。
2. `lock break` 要求 `--force` + `--reason` 是否足够；是否需要额外确认（如交互式提示）。
3. 库调用者不自动加锁的定位是否可接受，还是应在 `MemoryService` 构造时强制。
