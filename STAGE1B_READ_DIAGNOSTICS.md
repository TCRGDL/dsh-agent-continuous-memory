# Stage 1b 只读诊断、partial view 与 memory doctor

**状态**：1b-0 冻结候选  
**核心原则**：只读不修复；不得把不完整结果伪装成权威完整结果。

## 一、状态定义

| 状态 | 含义 | 读取行为 |
|---|---|---|
| `clean` | 无 pending journal、无 marker、无孤儿 quarantine、index/tombstone 可验证 | 现有 read/list/search 正常 |
| `recovery_needed` | 只读检测到存在未结清删除事务；doctor 不持有锁，不能证明“正在恢复” | 报告需恢复；实际恢复只能由持锁的写进程/显式 recover 调用执行 |
| `stale` | index 与磁盘不一致，但无未结清事务 | 有锁时重建；无锁时只读扫描/临时索引，不落盘 |
| `partial` | 某些卡片/事务无法验证，或用户显式请求排除项 | 仅通过显式 partial API 返回，标记 `partial:true` |
| `blocked` | journal/marker/index/tombstone 矛盾、损坏、身份不符 | fail-closed；不返回普通结果，doctor 报告 |

## 二、现有读 API 的语义保持不变

1b **不得**把 `MemoryService.read/list/readView/listViews/contextForModel/search` 从 fail-closed 改成“自动恢复”或“静默跳过”。

- 存在 pending deletion 且无锁：抛 `RecoveryIncompleteError`（当前行为，`memory-service.ts:188-210`）。
- 有锁：先恢复，再正常返回。
- 无 pending、index stale：`read/list` 直接 scan；`search` 无锁只建临时索引，不写 `index.json`。
- 任何读路径都不写 journal/index/tombstone/quarantine。

## 三、显式 partial API（1b-6）

新增接口（名称待 1b-6 定稿，本设计固定语义）：

```ts
interface PartialReadResult<T> {
  partial: true;
  data: T;
  exclusions: Array<{
    memoryId?: string;
    txid?: string;
    reason: 'pending_transaction' | 'unverified_card' | 'orphan_quarantine' | 'index_stale';
    detail: string;
  }>;
}
```

规则：

- 仅显式调用 `readPartial/listPartial` 才返回 partial；普通 API 不隐式降级。
- `partial:true` 必须出现在顶层；不得只放在日志。
- `exclusions` 必须列出被排除的 memory/txid 与原因；不得省略。
- partial 结果不得写入 index、缓存、Backup/Export 或任何“权威快照”。
- partial 只能用于“读取已证明的卡片 + 明确排除未证明项”；不能把未证明项当作不存在。
- 无锁时不得触发恢复；partial 视图不推进事务。

## 四、`memory doctor` 第一版（1b-5）

只读命令：

```text
memory doctor [--root <dir>] [--json]
```

不取锁、不要求 TTY、不写文件。

### 4.1 输出结构

```json
{
  "root": "<root>",
  "rootExists": true,
  "state": "clean | recovery_needed | stale | partial | blocked",
  "agents": [
    {
      "agentId": "agent_a",
      "workspaceState": "initialized",
      "journal": { "present": false, "records": 0, "txids": [] },
      "activeMarker": { "present": false, "valid": true },
      "index": { "present": true, "version": 2, "lastCommittedTransactionId": null },
      "tombstones": { "present": false, "count": 0, "valid": true },
      "quarantine": { "files": 0, "orphans": [] },
      "problems": []
    }
  ],
  "durability": { "fileFsync": true, "dirSync": "supported | unsupported" }
}
```

### 4.2 检查项

- journal 存在、可解析、phase 合法、单活跃事务、txid 唯一；
- marker 与 journal 的 txid/phase/agent 一致；
- index version/agent/txid/seq 与 journal 一致；
- tombstone 语法、重复键、重复 (agent,memory)、hash 校验；
- quarantine 中每个文件是否能匹配 journal 记录；无匹配 = `orphan_quarantine`；
- Journal 记录对应 Q/O 缺失或身份不符；
- 不得读取/输出记忆正文。

### 4.3 错误分类

```text
OK
PENDING_RECOVERY
ORPHAN_QUARANTINE
JOURNAL_CORRUPT
MARKER_MISMATCH
INDEX_EVIDENCE_LOST
TOMBSTONE_CORRUPT
TOMBSTONE_CONFLICT
IDENTITY_MISMATCH
DURABILITY_LIMITED
```

doctor 只报告，不修复；退出码可固定为 0（诊断成功）或 1（存在 blocked），但不得因诊断而写盘。

## 五、孤儿 quarantine

- 扫 `agents/<id>/quarantine/` 全部文件；
- 与 journal 的 `quarantine_name` 集合比对；
- 无 journal 匹配：报告 `ORPHAN_QUARANTINE`，列出文件名、字节数、dev/ino、修改时间；**不得删除、移动、改名或放回 memories**；
- 文件名不符合 `<memory_id>.<txid>.md`：报告 `INVALID_QUARANTINE_NAME`；
- 只有人工确认后才能处理；1b 不提供自动清理。

## 五bis、doctor 不声称 recovering（C2）

- doctor 是只读命令，不取锁，不能证明当前有进程正在恢复。
- doctor 的状态只使用 `recovery_needed`（检测到 pending），不使用 `recovering`（需要锁持有证明）。
- 如果同时存在锁，doctor 可以只读报告 `lock.held`，但不得把“锁存在”解释为“恢复成功”。

## 六、读取与锁的边界

| 操作 | 锁 | 写盘 |
|---|---|---|
| read/list/readView/listViews/contextForModel | 不要求 | 否 |
| search | 不要求 | 无锁临时索引；有锁可刷新 |
| reindex | 要求 | 是 |
| recoverDeletions | 要求 | 是 |
| doctor | 不要求 | 否 |
| partial read | 不要求 | 否 |

- 只读命令不得调用 `MemoryService.init()`、`recoverDeletions()`、`reindex()`、`rebuildIndex()`、持久化 `ensureIndex()`。
- 读路径遇到 blocked 时报告，不尝试修复。

## 六bis、作用域与限制

- 单活跃事务的作用域是**每 Agent 最多一个非终态事务**；不同 Agent 可以各自有 pending 现场。doctor 按 Agent 分组报告。
- 根锁保证同一时刻只有一个写者，不等于全根只有一个 pending transaction。
- tombstone/Backup/Export/doctor 共用 16 MiB 账本上限；doctor 超限时报告 TOMBSTONE_CORRUPT，不截断读取。
- Export 源 Agent 有 pending 时中止；根 ledger 被其他 Agent 并发追加时，乐观双扫描检测到变化即中止。

## 七、缓存与快照

- partial 结果不缓存；每次调用重新扫描。
- doctor 结果不缓存；不写 `doctor.json`。
- CLI `--json` 只输出到 stdout，不产生 sidecar。
- Backup/Export 不得把 partial 视图当完整快照；遇 pending/blocked 按 Archive 契约中止或报告。

## 八、范围边界

- 1b-5 只做 doctor 最小只读能力；不做自动修复。
- 1b-6 才做显式 partial API；不改变普通 API 的 fail-closed 语义。
- 不实现 tombstone 清理、quarantine 自动恢复、索引自动修复。
- 不实现 `memory doctor --fix`。
