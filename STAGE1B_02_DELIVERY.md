# Stage 1b-2 交付：Backup v3 / Export v3 Creator 与 Verifier

- **版本**：v1.0（2026-11-20）
- **依据**：`AgentMemory_STAGE1B_02_TASKBOOK_v1.0.md`、Stage 1b-0 冻结设计（review v0.6）、Stage 1b-1 验收（review v0.4）
- **范围**：共用 Tombstone JSONL parser、v3 Verifier、Backup v3 Creator、Export v3 Creator、CLI 默认 v3/显式 v2
- **未做**：Tombstone writer、journal v2、index v2、active marker 写入、W1–W6 删除恢复、doctor、Restore/Import

## 一、工作包 A：Verifier v3

### 1.1 共用 Tombstone parser

新增 `src/storage/tombstone-ledger.ts`：

- 统一读取/解析全部 Tombstone 行，Backup/Export 不各自复制 schema；
- 有界读取，复用 `TOMBSTONE_MAX_BYTES`（16 MiB）；
- 接受 0 字节；严格 UTF-8、无 BOM、LF only、无空行、最后一行必须 LF；
- 每行严格 10 个字段，拒绝未知/缺字段、重复 JSON key、错误类型/格式；
- 全局 txid 唯一、`(agent_id,memory_id)` 唯一；每个 Agent seq 按物理行从 1 连续递增，跨 Agent 可交错；
- 返回类型安全记录、每行原始 Buffer（含 LF）、bytes 和 SHA-256；
- `readTombstoneSource(root, ops)` 通过 FsOps 读取：拒绝 symlink/hardlink/非普通文件/超限/读取期间身份变化；仅 `ENOENT` 映射为空账本，绝不创建源文件。

固定 canonical fixture 已加入测试：

```text
339 bytes
sha256 8101218d919a7e38e37219d1ce0f3138d998888c615aaec59a6094c1a039a806
T.deleted_at === J.tombstone_at
T 不含 tombstone_at 字段
```

### 1.2 v3 manifest

- Backup/Export manifest 版本 union 扩展为 `1 | 2 | 3`。
- v3 顶层字段集合与 v2 完全相同；`format_version=3`。
- `deletion_ledger` v3 严格 7 字段：`status:"included"`、`complete:true`、count/path/bytes/sha256/ledger_durability；未知/缺字段拒绝。
- v1/v2 继续走原 `unavailable_in_1a` 规则，不放宽 0 字节。

### 1.3 v3 payload

- Backup v3：`snapshot/tombstones.jsonl` 必填，可 0..N；每行 Agent 必须在 `manifest.agents[]`；count/bytes/sha256 同时匹配 payload、ledger 元数据和 `files[]`。
- Export v3：`tombstones.jsonl` 必填，可为 0 字节；每行 `agent_id` 必须等于 `source_agent_id`；count/bytes/sha256 匹配。
- Export v3 仍只允许 `memories.jsonl` 与 `tombstones.jsonl`；Backup v3 继续沿用 v2 payload allowlist。
- Verifier 纯只读，不访问 memory root，不执行恢复/修复。

## 二、工作包 B：Backup v3 Creator

- `createRootBackup({ ... formatVersion?: 2|3, fsOps? })`，默认 3。
- 根 allowlist 增加 `tombstones.jsonl`；Agent allowlist 识别 `deletion-active.json`，但 payload 不包含它。
- 根 ledger 不存在：归档内合成 0 字节，不创建源文件；存在：严格读取并逐字节复制。
- `deletion_ledger.path` 固定 `snapshot/tombstones.jsonl`；count/bytes/hash 对应完整根账本。
- `ledger_durability` 从 `FsOpsV1b.durability()` 映射，`file_fsync_only` 合法且如实报告。
- 每个 Agent 的 journal、active marker、quarantine 非空均阻断。
- 发布前再次校验源账本；首次不存在、发布前出现 → 中止。
- 生成 Buffer 先 `verifyArchive()` 自验证，再发布。

## 三、工作包 C：Export v3 Creator

- `createAgentExport({ ... formatVersion?: 2|3, fsOps? })`，默认 3。
- 无锁乐观双扫描：
  1. 扫描源 Agent 卡片；
  2. 读取/严格验证完整根账本并记录 bytes/sha256；
  3. 过滤 `agent_id === source_agent_id` 的原始行；
  4. 第二次完整扫描并再次验证完整根账本；
  5. 比较两次卡片快照与完整根账本指纹；
  6. 最后 `assertUnlocked` 后才发布。
- 其他 Agent append 即使源 Agent 过滤结果不变，也会因完整根账本指纹变化而中止。
- 输出原始行 bytes（含 LF），不重新序列化、不排序。
- 源 Agent 的 journal/marker/quarantine pending 阻断；其他 Agent pending 不直接阻断，但根账本必须完整合法。

## 四、工作包 D：版本选择与 CLI

- `createRootBackup` / `createAgentExport` 默认 v3。
- 显式 `formatVersion:2` 保留：
  - Backup 全根 ledger 非空时拒绝；
  - Export 源 Agent 过滤结果非空时拒绝；
  - v2 payload 仍 0 字节 / `unavailable_in_1a`。
- CLI `backup create` / `export create` 默认 v3；`--format-version 2` 选择 v2。
- 参数只接受 2/3；其他值、重复参数、未知参数由既有 strict 参数规则拒绝。
- `verify` 自动识别 v1/v2/v3，输出 format/version、ledger 状态、tombstone count、bytes、durability。
- help 文案已标注 `--format-version 2|3`。

## 四bis、复审 v0.1 阻断修复

- **B1**：Backup 输出目标拒绝 `<root>/tombstones.jsonl`，不覆盖根账本；新增回归测试断言失败且路径不存在。
- **B2**：`isLedger()` 对 v1/v2 采用严格三字段 allowlist，拒绝 `path` / `bytes` / `sha256` / `ledger_durability`；Backup v2 篡改测试已加。
- **B3**：Tombstone reader 在 open 后 `fstat` 和最终 `lstat` 均校验普通文件、`nlink === 1`、size 与 bytes；新增 openRead 前注入 hardlink 的失败测试。
- **B4**：CLI durability 断言改为接受平台真实值 `dir_sync` 或 `file_fsync_only`，Linux 不再被 Windows 值锁死。
- **N1**：Backup 最终 Tombstone recheck 通过同一注入 `FsOps` 重新 `readTombstoneSource`，校验 present/bytes/sha256。

## 五、测试

新增 `tests/tombstone-v3.test.ts`（20 条），覆盖：

- canonical fixture bytes/SHA/时间映射；
- 两 Agent 交错与 per-Agent seq；
- truncation、CRLF、重复 txid；
- 根账本缺失不创建源文件；
- Backup v3 非空逐字节复制与自验证；
- Backup v3 缺失账本合成 0 字节；
- Export v3 源 Agent 过滤；
- Export v3 空账本 0 字节；
- v3 manifest ledger count 篡改拒绝；
- v2 Creator 遇到非空历史拒绝。

原有 v2 测试改为显式 `formatVersion:2`，保持历史语义；v1/v2 Verifier 回归不变。

### 实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5 / TS 5.9.3）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 507 / pass 494 / fail 0 / skipped 13（Windows）；Linux 507/506/0/1（docs/linux-ci.txt）
pnpm test:single                 tests 507 / pass 494 / fail 0 / skipped 13（Windows）；Linux 507/506/0/1（docs/linux-ci.txt）
```

13 条跳过：Windows 符号链接/打开目录 rename 限制与 POSIX mode/ACL 差异，未计为 PASS。CLI durability 断言已按平台能力接受 `dir_sync` 或 `file_fsync_only`；Linux 由复审环境执行。

## 五bis、覆盖矩阵

`STAGE1B_02_TEST_MATRIX.md` 按任务书 §9.1–§9.6 列出每项测试证据与状态；PARTIAL/MISSING 不记为 PASS。

## 六、限制与后续

1. 本阶段只读 Tombstone，不写源账本；真实 append 在 1b-3。
2. 未实现 journal v2/index v2/marker/tombstone 写入、W1–W6、doctor、Restore/Import。
3. `file_fsync_only` 会写入 v3 manifest，不拒绝归档；它只报告源 root 当前能力，不追溯历史机器。
4. canonical fixture 不自动重生成，测试直接固定 bytes/hash。
5. 根账本读取仍受 16 MiB 上限；1b-3 writer 必须在 append 前检查 `current_size + line_bytes`。
6. `openAppend` 文档签名已对齐 `openAppend(path, rootReal)`；不修改其行为。

## 七、源码变更

```text
src/storage/tombstone-ledger.ts   共用 parser + 安全读取
src/backup/verify.ts              v3 manifest/payload 分支、ledger/files/schema 校验
src/backup/create.ts              Backup v3，逐字节根账本、默认 v3、v2 兼容
src/backup/export.ts              Export v3，完整根账本双扫描、原始行过滤
src/cli.ts                        默认 v3、--format-version、ledger 摘要
src/index.ts                      导出类型（如需要）
tests/tombstone-v3.test.ts        20 条
tests/backup-*.test.ts            显式 v2 回归
tests/export-*.test.ts            显式 v2 回归
tests/cli-backup-export.test.ts   默认 v3 输出断言
FSOPS_FAULT_INJECTION_v1.md       openAppend(path, rootReal) 签名对齐
```

## 八、终审收尾（2026-11-22）

本轮只做三件收尾事项，不重写已通过的生产代码、不进入 Stage 1b-3。

### 8.1 源码一致性证据：新增 `scripts/tree-hash.mjs`

Windows 与 Linux 的测试记录此前分属两个提交，缺少"测试的是同一份源码"的直接证据。本轮补一个两端可复算的规范摘要：

```text
算法：对 tracked 文件（排除 docs/pnpm-verify.txt）逐文件 sha256，
     拼成 "<sha256>  <path>"，按整行字节序排序，用 LF 连接（末尾不加换行），
     再对结果取 sha256。

用法：node scripts/tree-hash.mjs
```

- 清单来源：有 git 时用 `git ls-files -z`；无 git 时解析 `.git/index`（等价）。
- 输出 JSON 含 `files` / `excluded` / `source_sha256` / `dirty`；
  `dirty > 0` 表示工作区与索引不一致，此时摘要不得用于跨环境比对。
- **本机（Windows）实测值与对应提交号记录在 `docs/pnpm-verify.txt` 的 CURRENT 区块**；
  该文件本身被排除在摘要之外，因此追加日志不会改变摘要值。
- Linux 端复算命令相同：`node scripts/tree-hash.mjs`。两个 `source_sha256` 相同即证明同源；
  若不同，则按任务书要求把本提交的干净快照重新推到验证仓库再跑一次 CI。

### 8.2 覆盖矩阵：只留一个权威结论

`STAGE1B_02_TEST_MATRIX.md` 末尾原有一批旧版 PARTIAL/MISSING 清单（其中仍写着 Linux 正式记录未完成），
与文件开头的 PASS/REF 判定自相矛盾。本轮：

- 结论段重写为**唯一权威结论**；
- 旧清单移入「附录 A：历史覆盖状态（已被取代，仅存档）」，并逐条标注哪些已在本轮关闭；
- 修正 `pnpm test 与 test:single` 的排版错误（`t` 被吞掉）。

### 8.3 CLI verify 参数化集成测试

新增 `tests/cli-verify-matrix.test.ts`，Backup / Export 各 3 条，共 6 条：

| 归档 | 版本 | 归档来源 | 断言 |
|---|---|---|---|
| Backup | v1 | fixture（生产 CLI 拒绝创建 v1） | `version: 1` + `deletion history: unavailable_in_1a` |
| Backup | v2 | 真实 `backup create --format-version 2` | `version: 2` + 同上 |
| Backup | v3 | 真实 `backup create` | `version: 3` + `included; count 0; 0 bytes; durability (dir_sync\|file_fsync_only)` |
| Export | v1 | fixture | `version: 1` + `unavailable_in_1a` |
| Export | v2 | 真实 `export create --format-version 2` | `version: 2` + 同上 |
| Export | v3 | 真实 `export create` | `version: 3` + 含 count/bytes/durability 的 included 摘要 |

关于 Export v3「payload 多/少文件」：既有 `tombstone-v3-matrix.test.ts` 的
`export_v3_verifier_rejects_each_ledger_field_and_payload_shape` **已覆盖 v3 分支**
（删除 `tombstones.jsonl`、追加 `extra.json` 均判 invalid），矩阵中原本标为
「REF（v3 未独立）」是错的，本轮已更正为 PASS，未新增重复测试。

### 8.4 本轮实测

```text
pnpm typecheck   exit=0
pnpm test        tests 507 / pass 494 / fail 0 / skipped 13\npnpm test:single tests 507 / pass 494 / fail 0 / skipped 13
```

13 条跳过与上轮相同（Windows 符号链接/目录 rename 限制 + POSIX mode/ACL 差异），未计 PASS。
本轮新增的 6 条测试来自 8.3。
