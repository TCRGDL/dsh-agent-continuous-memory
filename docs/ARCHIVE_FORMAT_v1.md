# 归档格式契约 v1（Backup / Export）

- **状态**：1a-6.1 冻结候选
- **适用范围**：`agentmemory-backup` 与 `agentmemory-export` 的容器、清单、路径与限额
- **相关文档**：`STAGE1A_06_DESIGN_v0.1.md`、`STAGE1A_06_PLAN_ADDENDUM.md`、`docs/adr/ADR-AGENT-IDENTITY-001.md`

本契约只覆盖**创建与验证所需的格式**；不包含 restore/import、tombstone 系统、加密或增量备份。

---

## 1. 容器

- 标准 ZIP，**仅 stored（method 0）**；无加密、无数据描述符、无 ZIP64、无多磁盘、无 archive comment；
- local/central `version-needed` 与 `version-made-by` 固定为 20，flags 固定 `0x0800`（UTF-8），disk start 与内/外部属性固定 0；
- 中央目录必须紧接 EOCD 之前结束，且所有记录被完整消费；local entry 从 offset 0 开始、首尾相接，最后一项结束位置必须等于 central directory 起点（不允许前置数据、padding、间隙）；
- 文件名为合法 UTF-8，遵循 Windows portable 规则：禁止保留设备名、冒号（ADS）、段尾空格/点、`< > : " | ? *`、控制字符与非 ASCII；
- 限额：10,000 条目、单条目 16 MiB、payload 总计 512 MiB、整个输入 buffer 600 MiB。

完整性依据是 manifest 的 `bytes` + `sha256`；ZIP CRC 只作为损坏信号，不是签名。

## 2. Backup

### 2.1 结构

```text
manifest.json
snapshot/
  agents/<agent_id>/
    identity.md          # 可选
    current.md           # 可选
    memories/<memory_id>.md
  policy/policy.json     # 可选，仅当 policy.included = true
  tombstones.jsonl       # 必须存在，且 0 字节
```

### 2.2 冻结语义

- **零记忆 Agent 合法**：`memory_count = 0`、`legacy_count = v1_count = 0`，可以只含 `identity.md` / `current.md`，不需要伪造记忆卡。
- **空根 Backup 合法**：`agents: []`，只需 `snapshot/tombstones.jsonl`（0 字节）；`policy.included = false` 时不得有 policy 文件。
- **计数一致**：每个 Agent 的 `memory_count` 必须等于 payload 中该 Agent 的 `memories/*.md` 文件数；`legacy_count + v1_count = memory_count`。legacy/v1 分项与文件内容的交叉核对留给 6.2 创建器；当前验证器只核对文件级数量。
- **Agent 对应**：payload 中出现的每个 `agent_id` 必须在 `manifest.agents` 中声明；未声明 Agent 直接拒绝。
- **路径 allowlist**：只允许上表列出的五类路径；未知文件名、未知目录、`snapshot/unknown/...` 一律拒绝。
- **policy**：`included=true` 时必须存在且通过 `parsePolicyText()` 校验；`included=false` 时不得存在。

### 2.3 Manifest 必填

`format`、`format_version=1`、`created_at`（严格 `YYYY-MM-DDTHH:mm:ss.sssZ`）、`snapshot_scope="memory_root"`、`snapshot_mode="exclusive_root_lock"`、`agents[]`、`files[]`、`indexes="omitted_rebuild_on_restore"`、`runtime_lock="omitted"`、`policy{included,restore_requires_explicit_opt_in:true}`、`deletion_ledger`、`attachments="not_supported_in_1a"`。

## 3. Export

```text
manifest.json
memories.jsonl
tombstones.jsonl        # 必须存在，且 0 字节
```

- payload 只允许这两个文件，多一个都拒绝；
- `source_agent_id` 必须通过 `assertAgentId()`；允许零记忆 Agent（`memories.jsonl` 0 字节，计数全 0）；
- `memory_count = legacy_count + v1_count`，`status_counts` 只允许 `active/superseded/archived`、非负、三项齐全且合计等于 `memory_count`；
- 行级 JSONL schema 与 `record_format` 语义核对留给 1a-6.3；当前验证器只核对容器、manifest schema、条目字节数与 SHA-256。

## 3.1 Export 的一致性边界

- Export 不获取根级独占锁，采用乐观协议：初始/发布前 `lockStatus` 检查 + 两次完整扫描；
- 它**不是原子快照**，不阻止写入；只检测遵守 `AgentLock` 协议的写者与双扫描可观察到的竞争（新增/删除/替换/字节或格式变化/`dev+ino` 变化）；
- 绕过 `AgentLock` 的任意外部写入不在保证范围内；
- 行内 `source_record_sha256` 是源 `.md` 文件字节指纹，**不是**该 JSONL 行的完整性摘要；JSONL 完整性由 `manifest.files[].sha256` 负责，且前者不能从解析后的 `meta`/`body` 重新计算。

## 4. 删除历史（1a 限制）

- Backup 与 Export 的 `tombstones.jsonl` **必须严格 0 字节**；非空即拒绝，即使 JSONL 合法、SHA-256 正确。
- `deletion_ledger` 必须是 `{status:"unavailable_in_1a", complete:false, tombstone_count:0}`。
- 空文件**不代表**"历史上没有删除"；只表示当前版本没有可用删除账本。恢复/导入与防复活保证留待 1b。

## 5. Manifest 校验规则

- 严格 JSON；**拒绝重复 key**（含嵌套对象）；
- `files[]` 路径唯一、不得包含 `manifest.json` 自身、`bytes` 为非负安全整数、`sha256` 为 64 位小写十六进制；
- payload 集合与 `files[]` 必须完全一致（缺失或多余都失败）；
- `created_at` 必须为规范 UTC：格式正则 + 严格解析 + `toISOString()` 回等；
- 两种格式的必需字段缺失、类型错误、枚举越界均失败。

## 6. 尚未冻结 / 留给后续

- 附件、关系、分享状态（`not_supported_in_1a`）；
- 加密、签名、密钥管理；
- 增量/去重/云端同步；
- restore/import 的合并顺序与 tombstone 应用规则（1b）。
