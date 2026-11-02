# 阶段 1a-5 设计：单写者实例锁

- **版本**：2026-11-01
- **前置**：1a-4 已按复审决定完成
- **范围**：`<root>/.lock` 单写者锁、状态查询、显式破锁；不做多进程并发写支持、不做锁租约/心跳、不做自动过期

---

## 1. 为什么按"根"而不是按 Agent

锁的作用域是**记忆根**（`<root>/.lock`），不是单个 Agent 目录。两个 Agent 共享同一根时，它们共享索引布局、策略文件与删除日志目录，并发写同样会互相覆盖。按根加锁是能覆盖这些共享状态的最小作用域。

## 2. 锁文件

`<root>/.lock`，内容为一行 JSON：

```json
{"version":1,"pid":1234,"host":"...","nonce":"<16 hex>","acquiredAt":"ISO","command":"write"}
```

- `pid` 用于告诉人类是谁持有，**不用于自动判断可抢占**；
- `nonce` 防止 PID 复用被误认；
- `command` 是可选的持有者提示，不参与判定。

## 3. 获取语义

1. 确保根目录存在，用 `O_EXCL` 写入锁文件（`writeExclusive`，经 FsOps）。
2. 成功 → 返回 `AgentLock` 句柄（含身份 `dev+ino`，用于安全释放）。
3. 已存在且内容可解析 → 抛 `LockError`（code `LOCKED`），消息包含 pid/host/时间/命令。
4. 已存在但**为空或不可解析** → 限次重试（默认 5 次 × 20ms）后抛 `LockError`，**绝不自动删除**。
5. 锁文件已创建但 **fstat 无法取得可验证身份** → 抛 `LockError`，不返回句柄、不执行业务命令；文件保留供人工诊断，**不冒险删除**。
6. 任何其他文件系统错误 → 原样抛出。

## 4. 释放与破锁

- `lock.release()`：仅当锁文件仍是自己创建的那个文件（`dev+ino` 相同）时删除；返回是否删除。
- `breakLock(root, { force, reason, expectedNonce? })`：
  - 必须 `force === true` **且** `reason` 非空，否则 `ValidationError`；
  - 状态读取与内容验证使用同一份身份快照；`expectedNonce` 不符时报 `LockError` 并保留当前锁；
  - 返回破锁前的状态；文件不存在时返回 `held: false`。
- **不存在按年龄/心跳自动过期**：锁残留只能由人显式破。

## 5. CLI

```
lock --root <dir> status
lock --root <dir> break --force --reason "<why>" [--expect-nonce <nonce>]
```

`status` / `break` 也接受出现在 flags 之后（与 usage 一致）；两种顺序等价，例如 `lock status --root <dir>` 同样可用。

- `lock status` 输出 JSON：`{held, path, info?, pidAlive?, problem?}`；
- `pidAlive` 只是提示（`process.kill(pid, 0)`），**不影响任何自动行为**；`break` 时若为真，CLI 输出"该 PID 似乎仍存活"的警告；
- `break --expect-nonce` 只允许破除操作者检查过的那把锁；nonce 不符时报 `LOCKED`，新锁保留；
- `lock` 命令本身不加锁（否则无法观察/修复锁）。

除 `lock` / `pack` / 帮助外，**所有**访问记忆根的 CLI 命令在派发前获取锁、`finally` 释放——包括 `read` / `list` / `search` / `reindex` 与 `policy`（查询与 `--set` 都加锁）。这是刻意的保守串行化：`list/search` 可能触发索引重建，`policy --set` 会写共享策略文件。共享读锁优化不属于本轮。

释放失败（锁文件已变化）时，CLI 向 stderr 输出 `[LOCK]` 警告，**不会**尝试删除新出现的锁文件。

## 6. 失败与恢复

- 进程崩溃 → 锁残留；下一次命令报 `LOCKED` 并给出持有者信息；
- 人为确认后 `lock break --force --reason` 清除；`--reason` 只表达意图并回显，不构成持久审计记录；
- 破锁与释放都通过身份校验，避免误删别人刚拿到的锁；`breakLock` 先取身份快照再读内容，身份不匹配即保留当前锁并报错。

## 7. 测试（17 条）

`lock_records_pid_and_nonce`、`second_writer_rejected`、`empty_lock_file_is_not_auto_deleted`、`stale_lock_is_not_removed_by_age`、`lock_status_reports_holder`、`release_does_not_remove_a_replaced_lock`、`lock_break_requires_confirmation`、`cli_second_instance_is_rejected`、`cli_lock_break_requires_force_and_reason`、`lock_break_does_not_remove_replacement_lock`、`lock_break_reports_lock_changed_since_inspection`、`cli_policy_set_is_blocked_by_existing_root_lock`、`cli_policy_query_uses_root_lock`、`cli_lock_break_warns_when_holder_alive`、`lock_acquire_fails_closed_when_identity_cannot_be_verified`、`cli_lock_status_accepts_documented_flag_first_order`、`cli_lock_break_accepts_documented_flag_first_order`。

## 8. 保证范围（必须如实表述）

- CLI 命令受根级锁保护（`lock` / `pack` / 帮助除外）。
- 显式使用 `AgentLock.acquire()` 的库调用方受锁保护；释放失败时应记录警告，不得删除新锁。
- **直接调用 `MemoryService` 而未获取 `AgentLock` 的调用方不受单写者锁保护。** 本阶段不隐式加锁。
- 未来 Adapter 应在会话生命周期获取一次锁，而不是每次服务调用。

## 9. 本轮不做

- 不做租约、心跳、超时自动过期；
- 不做多进程并发写（拿到锁之后仍假设单写者）；
- 不做跨机器锁（NFS/SMB 语义不保证，`O_EXCL` 在部分网络盘上不可靠——文档明确说明仅支持本机文件系统）；
- 不把锁接入库调用者（`MemoryService` 不自动加锁；CLI 与显式 `AgentLock` 调用者负责，未持锁的库调用方不受保护）；
- 不做锁的审计历史。
