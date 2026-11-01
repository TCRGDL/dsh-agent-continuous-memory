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
5. 任何其他文件系统错误 → 原样抛出。

## 4. 释放与破锁

- `lock.release()`：仅当锁文件仍是自己创建的那个文件（`dev+ino` 相同）时删除；返回是否删除。
- `breakLock(root, { force, reason })`：
  - 必须 `force === true` **且** `reason` 非空，否则 `ValidationError`；
  - 返回破锁前的状态；文件不存在时返回 `held: false`。
- **不存在按年龄/心跳自动过期**：锁残留只能由人显式破。

## 5. CLI

```
lock --root <dir> status
lock --root <dir> break --force --reason "<why>"
```

- `lock status` 输出 JSON：`{held, path, info?, pidAlive?, problem?}`；
- `pidAlive` 只是提示（`process.kill(pid, 0)`），**不影响任何自动行为**；
- `lock` 命令本身不加锁（否则无法观察/修复锁）。

除 `lock` / `policy` / `pack` / 帮助外，所有 CLI 命令在派发前获取锁、`finally` 释放。这会把只读命令也串行化，属于 1a 阶段的保守选择；原因是 `list/search` 可能触发索引重建（写 `index.json`）。

## 6. 失败与恢复

- 进程崩溃 → 锁残留；下一次命令报 `LOCKED` 并给出持有者信息；
- 人为确认后 `lock break --force --reason` 清除；
- 破锁与释放都通过身份校验，避免误删别人刚拿到的锁。

## 7. 测试（9 条）

`lock_records_pid_and_nonce`、`second_writer_rejected`、`empty_lock_file_is_not_auto_deleted`、`stale_lock_is_not_removed_by_age`、`lock_status_reports_holder`、`release_does_not_remove_a_replaced_lock`、`lock_break_requires_confirmation`、`cli_second_instance_is_rejected`、`cli_lock_break_requires_force_and_reason`。

## 8. 本轮不做

- 不做租约、心跳、超时自动过期；
- 不做多进程并发写（拿到锁之后仍假设单写者）；
- 不做跨机器锁（NFS/SMB 语义不保证，`O_EXCL` 在部分网络盘上不可靠——文档明确说明仅支持本机文件系统）；
- 不把锁接入库调用者（`MemoryService` 不自动加锁；CLI 与显式 `AgentLock` 调用者负责）；
- 不做锁的审计历史。
