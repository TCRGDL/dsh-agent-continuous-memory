# Tombstone 格式与删除账本契约 v1

**状态**：1b-0 冻结候选  
**定位**：删除历史是“已删除事实”的账本，不是第二份记忆卡；不得保存正文、标题、摘要或任何可用于重建记忆内容的字段。

## 一、物理布局

### 1.1 根级账本

```text
<memory_root>/tombstones.jsonl
```

- 一个 memory root 一份，跨 Agent；每行显式 `agent_id`。
- append-only；1b 不自动压缩、不自动过期、不删除历史。
- 0 字节表示“尚无删除历史”，合法。
- 文件名固定；不得放在 `agents/` 内，避免 Agent 目录被单 Agent 导出时误带其他 Agent 历史。

### 1.2 Backup v3 快照

```text
snapshot/tombstones.jsonl
```

- Backup v3 将根级账本**逐字节复制**到该路径；manifest 记录 bytes/sha256。
- 全根快照，包含全部 Agent。

### 1.3 Export v3 单 Agent

```text
tombstones.jsonl
```

- 只包含 `agent_id === source_agent_id` 的行；
- 保持根账本中的原始顺序；不重排、不压缩；
- 语义与根账本相同，只是过滤视图；
- manifest `source_agent_id` 与每行 `agent_id` 必须一致。

## 二、行格式

UTF-8、无 BOM、LF、每行一个 JSON object，行末必须有 LF；不允许空行、CRLF、截断行。字段固定：

```json
{
  "format": "agentmemory-tombstone",
  "format_version": 1,
  "agent_id": "agent_a",
  "memory_id": "mem-20261116-000000-abcdef",
  "txid": "del-m6x0abc-1a2b3c4d",
  "deletion_commit_seq": 1,
  "deleted_at": "2026-11-16T00:00:00.000Z",
  "source_sha256": "64 lowercase hex",
  "source_bytes": 912,
  "source_persona_id": "main"
}
```

字段规则：

| 字段 | 必填 | 规则 |
|---|---:|---|
| `format` | 是 | 固定 `agentmemory-tombstone` |
| `format_version` | 是 | 固定 `1` |
| `agent_id` | 是 | 现有 `AGENT_ID_RE`；不得为空 |
| `memory_id` | 是 | 现有 `MEMORY_ID_RE` |
| `txid` | 是 | 与 journal 相同；`^del-[a-z0-9]+-[0-9a-f]{8}$`；根账本内全局唯一 |
| `deletion_commit_seq` | 是 | 该 Agent 的单调提交序号；从 1 开始，连续无空洞 |
| `deleted_at` | 是 | canonical UTC ISO；必须满足 `T.deleted_at === J.tombstone_at`（字段名不同，值相同） |
| `source_sha256` | 是 | 原卡完整字节 SHA-256，小写 64 hex |
| `source_bytes` | 是 | 原卡字节数，非负安全整数 |
| `source_persona_id` | 是 | v2 卡的 `persona_id`；Legacy/v1 为 `null` |

明确禁止：`body`、`title`、`content`、`tags`、`config`、任意自由文本、任意未列字段、把 tombstone 当卡片解析。`source_persona_id` 仅保留来源标识，不复制正文。

## 三、定位与唯一性

- 唯一定位键：`(agent_id, memory_id)`。
- `txid` 在根账本内全局唯一（跨 Agent 也不得重复），且与 journal 一一对应。
- `deletion_commit_seq` 是每个 Agent 独立的提交序号：该 Agent 第 N 次成功提交删除为 N；根账本按行追加，跨 Agent 可交错，但同一 Agent 的行在物理文件顺序中必须严格递增且覆盖 1..N；跨 Agent 行不要求全局排序。
- 同一 `memory_id` 在不同 Agent 下允许各有一条；不得跨 Agent 误删/误屏蔽。
- 同一 `(agent_id, memory_id)` 出现第二条不同 txid → invalid（删除历史冲突）。
- 同一 txid 出现两次 → invalid，即使字节相同。
- 同一 `(agent_id, memory_id, txid)` 完全相同重复 → 仍按“重复行”拒绝，而不是静默去重；幂等写入必须在 append 前检查并避免产生第二行。

## 四、验证规则

读取器必须：

1. 以有界方式读取；上限固定为 **16 MiB**（Backup/Export/doctor 共用同一常量，不得各自不同）。
2. 严格 UTF-8；拒绝 BOM；拒绝 CR；非空文件每行以 LF 结束；禁止空行。
3. 每行严格 JSON parser；拒绝重复 JSON key（包括嵌套，若未来有嵌套）。
4. 未知字段拒绝；缺字段拒绝；类型错误拒绝。
5. `deleted_at` canonical UTC；`source_sha256` 小写 hex；`source_bytes` 安全整数。
6. 重复 `txid`、重复 `(agent_id, memory_id)` 拒绝。
7. 跨 Agent 行可以任意交错，不要求全局排序；但同一 Agent 的行必须按 `deletion_commit_seq` 严格递增且连续。验证器按物理行序检查该 Agent 的 seq，不得只看集合。
8. 截断最后一行（无 LF）拒绝；不得用 `trim()` 吞掉。
9. 1b-2 必须提供固定 canonical fixture（完整字符串、UTF-8 bytes、SHA-256），逐字节验证 JSON 行 + LF；同一 fixture 断言 `T.deleted_at === J.tombstone_at`，且 T 不含 `tombstone_at` 字段。
10. 全部通过后，才允许用于“防复活”判定。

## 五、写入与 durability

### 5.1 append 规则

在根锁内：

0. J 已处于 index_committed，且 J.tombstone_at 已生成并持久化（若为空，先写 J 固定时间，保持 index_committed；之后不得重新生成）；用该值作为本行 `deleted_at`。
1. 读取并校验现有账本（0 字节合法）。
2. 若全局 `txid` 已存在：
   - 内容完全一致（含 agent/memory/seq/hash）→ 幂等成功，不追加；
   - 内容不同或属于不同 Agent → fail-closed。
3. 若 `(agent_id, memory_id)` 已存在不同 txid → fail-closed。
4. 按固定字段顺序序列化 canonical JSON，无多余空白，`JSON.stringify` + 单个 LF：`format`、`format_version`、`agent_id`、`memory_id`、`txid`、`deletion_commit_seq`、`deleted_at`、`source_sha256`、`source_bytes`、`source_persona_id`。
5. 用 `openAppend` 打开（`O_APPEND`，拒绝 symlink/hardlink，打开前后核对 dev/ino）；写入完整行；`fsync` 文件；关闭。
6. 尝试目录同步（`fsyncDir`）：
   - `supported` → 成功；
   - `unsupported` → 记录 `durability: "file_fsync_only"`，不谎报目录已同步。
7. 读回新账本，重新校验并确认该行存在；失败则不得推进 journal 到 `cleanup_pending`。
8. 校验新行 `deletion_commit_seq` 等于该 Agent 当前最大 seq + 1；否则不得推进。

### 5.2 durable / committed

Tombstone 行在以下条件同时满足时为 durable：

- 字节写入完成；
- 文件 `fsync` 成功；
- 目录同步成功（若能力支持）；
- 读回校验通过。

若 `dirSync=unsupported`：只能记为 `file_fsync_only`，**不得进入 cleanup_pending，不得 purge Q/删除 J/M，不得进入 complete**；journal 保留 index_committed + Q，报告 `DURABILITY_LIMITED`。该策略明确接受“文件内容已 fsync 但目录项未证明”的较弱保证，不会把二者等同。1b 不实现绕过该限制的自动清理。

### 5.3 原子性

- 根账本 append 不是跨行事务；写入中途崩溃可能留下截断尾行。
- 截断尾行是**损坏**，不是“空行”；恢复不得自行删除或补齐，必须 fail-closed 并报告。
- 不允许用“清空后重写整个账本”的方式修复；1b 不提供压缩/清理。

## 六、与 journal 的对应

- journal 记录 txid、source sha256、source bytes、deletion_commit_seq、tombstone hash。
- tombstone 行与 journal 的映射：`txid`、`agent_id`、`memory_id`、`source_sha256`、`source_bytes`、`source_persona_id`、`deletion_commit_seq` 逐字段相等；**`T.deleted_at === J.tombstone_at`**（T 无 `tombstone_at` 字段，不得改名）。
- journal 的 `tombstone_sha256` 是 tombstone **完整 JSON 行字节 + 末尾 LF** 的 SHA-256；用于验证 append 后读回内容。
- W4/W5：`T.deleted_at === J.tombstone_at`；J.tombstone_at 为空或值不同 → blocked，不从 T 静默补齐（方案 A）。
- journal phase=`cleanup_pending` 当且仅当 tombstone durable 且 hash 匹配。
- 不得先写 tombstone 后写 journal；顺序是：T durable → journal 记录 hash/phase。若 T 已 durable 但 journal 未推进，恢复按 W4 补齐 journal，不得重复 append。

## 七、与 Backup / Export v3 的关系

- Backup v3 根级快照复制根账本；manifest `deletion_ledger`：

```json
{
  "status": "included",
  "complete": true,
  "tombstone_count": 2,
  "path": "snapshot/tombstones.jsonl",
  "bytes": 456,
  "sha256": "64 lowercase hex",
  "ledger_durability": "dir_sync"
}
```

- Export v3 单 Agent 过滤；manifest 同结构，`tombstone_count` 是该 Agent 行数。
- 空账本：`status:"included"`, `complete:true`, `tombstone_count:0`, 0 bytes；v3 可接受。
- v1/v2 的 `unavailable_in_1a` / 0 字节约束不变；不得用 v3 头写进 v2 包。

## 八、1c 消费契约（不实现 Restore/Import）

1c 可直接读取 `(agent_id, memory_id, txid, source_sha256, source_bytes, deleted_at)`：

- 若备份中再次出现同 `(agent_id, memory_id)`，且备份不含对应 tombstone → 可能是旧快照；1c 必须显式询问/拒绝，不得自动复活。
- 若 tombstone 的 `source_sha256` 与备份卡片不同 → 不是同一历史版本，1c 必须拒绝自动合并。
- 1c 不得把 tombstone 转成记忆卡，也不得据此改写 Persona 来源。
- 同一 `memory_id` 不同 Agent 绝不互相屏蔽。

1b 只提供 tombstone 解析/校验/防复活判定原语，不提供 Restore/Import 命令。

## 九、保留策略

- 默认永久保留；1b 不自动压缩、过期、删除。
- 任何 compaction 必须是独立设计并获批准；必须保留 `(agent_id,memory_id,txid)` 全部历史，不能丢掉仍可能影响旧备份恢复的 tombstone。
- 删除账本损坏时 fail-closed；不得“重建空账本”继续。
