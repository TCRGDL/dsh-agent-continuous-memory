# Stage 1b Backup / Export 新格式兼容方案

**状态**：1b-0 冻结候选  
**结论**：采用 Backup v3 / Export v3 承载真实 tombstone；v1/v2 历史语义不变，v2 仍要求 tombstone 0 字节。

## 一、版本矩阵

| 格式 | tombstone | ledger | 现有 Verifier | 1b 新 Verifier |
|---|---|---|---|---|
| Backup v1 | 必须 0 字节 | `unavailable_in_1a` | 保持 | 不改 |
| Backup v2 | 必须 0 字节 | `unavailable_in_1a` | 保持 | 不改 |
| Backup v3 | 允许 0..N 行 | `included` / `complete:true` | 不适用 | 新增 v3 分支 |
| Export v1 | 必须 0 字节 | `unavailable_in_1a` | 保持 | 不改 |
| Export v2 | 必须 0 字节 | `unavailable_in_1a` | 保持 | 不改 |
| Export v3 | 允许该 Agent 的 0..N 行 | `included` / `complete:true` | 不适用 | 新增 v3 分支 |

**不得**放宽 v2 的 0 字节和 `unavailable_in_1a` 约束；不得让 v2 manifest 携带 v3 ledger。

## 二、Backup v3

### 2.1 manifest 增量

```json
{
  "format": "agentmemory-backup",
  "format_version": 3,
  "deletion_ledger": {
    "status": "included",
    "complete": true,
    "tombstone_count": 2,
    "path": "snapshot/tombstones.jsonl",
    "bytes": 456,
    "sha256": "64 lowercase hex",
    "ledger_durability": "dir_sync | file_fsync_only"
  }
}
```

- `format_version: 3` 触发新校验分支；`agents`/`files`/workspace 结构继承 v2。
- `tombstone_count` 必须等于 payload 行数，且等于根账本行数（全根快照）。
- `files[]` 必须包含 `snapshot/tombstones.jsonl`，bytes/sha256 与 payload 一致。
- 空账本：0 bytes，`tombstone_count:0`，仍然 `status:"included"`, `complete:true`；不得退化为 `unavailable`。
- `ledger_durability` 描述**源 tombstone 账本在快照时的持久化等级**，不是 archive 输出文件的写入等级；只影响报告，不改变 tombstone 内容。

### 2.2 payload

```text
snapshot/tombstones.jsonl
```

- 根级账本逐字节复制；不重排、不重新序列化。
- 仍必须包含 `snapshot/workspace-registry.json`、workspace 文件、memories、identity/current 等 v2 payload。
- 不得包含 `index.json`、`.lock`、quarantine、deletion journal。
- 根锁下取得一致快照；若 journal 非空/active marker 存在/孤儿 quarantine 非空 → 中止 Backup（不发布）。

## 三、Export v3

### 3.1 manifest

```json
{
  "format": "agentmemory-export",
  "format_version": 3,
  "source_agent_id": "agent_a",
  "deletion_ledger": {
    "status": "included",
    "complete": true,
    "tombstone_count": 1,
    "path": "tombstones.jsonl",
    "bytes": 228,
    "sha256": "64 lowercase hex",
    "ledger_durability": "dir_sync | file_fsync_only"
  }
}
```

- 只包含 `agent_id === source_agent_id` 的 tombstone 行；行内容与根账本逐字节一致（过滤不改写行）。
- 空：0 bytes，count 0。
- `tombstones.jsonl` 始终是必填 payload：该 Agent 没有 tombstone 时为 0 字节；有记录时包含从完整根账本过滤出的原始行。
- 仍包含 `memories.jsonl`（v2 行格式不变）。
- 1b-2 必须覆盖 Export v3 非空 ledger 的 Creator/Verifier 正反例；v1/v2 仍严格 0 字节。

### 3.2 乐观双扫描扩展

当前 Export 两次扫描卡片；v3 必须：

1. 每次扫描都读取并严格校验**完整根 `tombstones.jsonl`**，记录完整根账本的 `bytes + sha256`（强内容指纹）；
2. 从同一轮完整快照中过滤出 `agent_id === source_agent_id` 的行，用于 Export payload；
3. 两次完整根账本指纹必须相同；即使 source Agent 过滤结果未变，只要其他 Agent append 了一行，也必须中止；
4. 两次卡片快照与完整账本快照必须一致；journal/marker/quarantine 非空也中止，不发布。

不得在导出过程中恢复/清理任何文件。

## 四、Verifier v3

### 4.1 分支

- `format_version: 1/2`：走现有严格规则；tombstone 非空/ledger 非 unavailable 仍 invalid。
- `format_version: 3`：要求 ledger 结构、payload、行校验、计数、`ledger_durability` 枚举。

### 4.2 tombstone 校验

复用 `TOMBSTONE_FORMAT_v1.md` 的验证器：

- UTF-8/no BOM/LF/无空行/严格 JSON/无重复 key/未知字段拒绝；
- 重复 txid、重复 `(agent_id,memory_id)` 拒绝；
- Backup v3：每行 agent 必须在 manifest agents 中，且 `tombstone_count` 等于行数；不得出现未声明 Agent。
- Export v3：每行 `agent_id === source_agent_id`；`tombstone_count` 等于行数。
- `files[].bytes/sha256` 与 payload 一致；ledger 的 bytes/sha256 与 files 一致。
- 不得把 tombstone 解析成卡片；不得要求 `persona_id` 存在于当前 Workspace（历史来源可能已被停用/配置变化）。

### 4.3 拒绝条件（新增）

- v3 ledger `status` 不是 `included` 或 `complete` 不是 true；
- `path` 不等于规定路径；
- `bytes/sha256` 与 payload 或 files[] 不符；
- `tombstone_count` 不符；
- Backup v3 出现未声明 Agent；
- Export v3 出现其他 Agent；
- `ledger_durability` 不是枚举值；
- v3 payload 含 v2 不允许的额外文件。

## 五、Creator 部署顺序

1. 先部署 v3 Verifier（只读，能验证新格式）；
2. 再部署 v3 Creator（能生成新格式）；
3. 再启用真实 tombstone 写入（1b-3）；
4. v2 Creator/Verifier 保留；新 Backup/Export 默认走 v3；
5. 在真实 tombstone 写入启用前，v3 Creator 也必须能生成 0 字节 ledger（空历史）。

不得先写非空 tombstone 再补 Verifier；不得用 v2 头承载 v3 内容。

## 六、历史归档兼容

- v1/v2 Backup/Export 永久按原规则验证；测试保留历史 fixture。
- 新 Verifier 不能把 v2 包误判为 v3；v2 仍要求 0 字节 tombstone。
- 旧 Verifier 读 v3 必须按 `format_version` 拒绝（若旧版本不支持 3）；不要求旧版本“认识”v3。
- `deletion_ledger` 的 v2 固定值 `unavailable_in_1a` 不移除、不改写。

## 五bis、tombstone seq/全局唯一（B1/B6/B7）

- 每条 v3 tombstone 行必须含 `deletion_commit_seq`；Backup/Export v3 Verifier 按 Agent 校验 1..N 连续且严格递增。
- `txid` 在整份 Backup/Export 账本内全局唯一；同一 txid 不同 Agent 或不同内容均 invalid。
- index 丢失时，可由合法 ledger 的 max seq 重建高水位；ledger 损坏/空洞时 blocked，不重置 seq=0。
- Backup 全根快照：任意 Agent 有 pending journal/active marker/quarantine 非空 → 中止。Export 单 Agent：源 Agent 有 pending 即中止；根 ledger 全局变化（其他 Agent append）由乐观双扫描发现并中止。

## 七、1c 消费边界

1c 可以用 v3 ledger：

- 判断备份中的 `(agent_id,memory_id)` 是否曾被删除；
- 比较 `source_sha256` 与备份卡片字节，决定是否需要用户确认；
- 拒绝自动复活、自动合并、跨 Agent 屏蔽。

1b 不实现 Restore/Import；不定义“自动恢复已删除卡”的用户流程。

## 八、空/边界行为

| 场景 | Backup v3 | Export v3 |
|---|---|---|
| 空 root | 0-byte ledger + 0 agents valid | 不适用（需 source agent） |
| 零记忆 Agent | 0-byte ledger valid | 0-byte ledger valid |
| 全删除 Agent | 非空 ledger + 无卡片 valid | 非空 ledger + 空 memories.jsonl valid |
| Legacy/v1/v2 混合 | 卡片格式计数不变，ledger 独立 | 同 |
| 多 Agent 同 memory ID | 每行 agent_id 区分 | 仅 source agent |
| journal 非空/ quarantine 非空 | 中止，不发布 | 中止，不发布 |

## 九、待决

- Backup v3 是否需要同时记录“tombstone ledger 的高水位 seq/txid”？1b-0 建议不需要；Verifier 只需内容与计数，防复活由 1c 判断。
- Export v3 是否允许把 ledger 行重新排序？固定为“根账本顺序过滤”，不排序。
- 若 1b-1 发现 Windows 目录同步能力受限，manifest 的 `ledger_durability` 必须如实为 `file_fsync_only`；不得因此拒绝整个 v3 格式。
