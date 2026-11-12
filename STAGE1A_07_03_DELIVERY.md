# Stage 1a-7.3 交付：Export v2 Creator / Verifier

- **版本**：v1.0（2026-11-12）
- **依据**：`AgentMemory_STAGE1A_07_03_Coding_Taskbook.md`、`AgentMemory_STAGE1A_07_03_Export_V2_Spec_Addendum.md`、冻结的 Stage 1a-7 设计 v1.3
- **范围**：Export v2 创建器与验证器、只读 v2 卡片解析、JSONL v2 行级校验；保留 Export v1
- **未做**：Memory Card Schema v2 生产写入、Restore/Import、身份分化、CLI 新功能

## 一、实现内容

### 1.1 只读 v2 卡片解析

- `src/core/memory-types.ts` 增加 `V2Meta` 读模型（v1 字段 + 必填 `personaId`）；
- `src/storage/frontmatter.ts` 增加 `parseStoredCard()`，按真实 `schema_version` 区分 legacy / v1 / v2；
- v2 解析严格：未知 front matter 字段、重复 key、缺少 `persona_id`、非法 Persona ID 一律拒绝；
- 该解析器只供 Export v2 Creator 使用；`MemoryService` / 生产写入路径仍不识别 v2，未开放 v2 写入。

### 1.2 Export v2 Creator（`src/backup/export.ts`）

- 新导出统一 `format_version: 2`，manifest 增加 `v2_count`；
- 逐卡读取原始字节，按 `schema_version` 分类为 `legacy` / `v1` / `v2`；
- v2 记录必须能加载对应 Agent 的 `workspace.json` + `workspace-registry.json`，且 registry hash 与 workspace 一致；
- `meta.personaId` 必须存在于源 Workspace；历史记录允许 Persona 为 `disabled`；
- 缺少 Workspace/Registry、Persona 不存在、v2 卡字段非法 → 拒绝导出，不猜测补齐；
- JSONL canonical 形式：UTF-8 无 BOM、LF、每条记录后一个 LF、零记录为 0 字节；
- 顶层六个字段：`record_format`、`id`、`agent_id`、`meta`、`body`、`source_record_sha256`；Persona 只放在 `meta.personaId`；
- 计数：`memory_count = legacy + v1 + v2`，`status_counts` 合计等于 `memory_count`；
- 生成后仍通过 `verifyArchive()` 自检，再经过锁复核与输出路径检查后发布。

### 1.3 Export v2 Verifier（`src/backup/verify.ts`）

- `format_version: 2` 独立分支；v1 分支保持原语义；
- 对 `memories.jsonl` 执行严格 framing：UTF-8、禁 BOM、禁 CR、非空文件必须以 LF 结束、禁止空行；
- 每行严格 JSON object、拒绝重复 key、顶层六字段齐全且无未知字段；
- 校验 `record_format` ∈ legacy/v1/v2，`id` 格式与重复，`agent_id` 与 manifest 一致；
- 校验 `meta.id`、`meta.agentId`、`meta.schemaVersion` 与 envelope 对应；v2 必须含合法 `meta.personaId`，legacy/v1 不得出现 `personaId`；
- 核对三类记录数、`memory_count`、`status_counts` 与实际行；
- 继续复用原有 ZIP 结构、Manifest 文件字节数/SHA-256、空 tombstone 校验。

### 1.4 Export v1

- 现有 Creator/Verifier/测试保持原样；v1 包仍按 v1 规则验证；
- 不重写、不升级、不补造 Persona。

## 二、测试

新增 `tests/export-v2.test.ts`（13 条）：

`export_v2_writes_v2_records_and_counts`、`export_v2_requires_workspace_for_v2_record`、`export_v2_rejects_unknown_persona`、`export_v2_allows_disabled_persona_on_historical_card`、`export_v2_rejects_unknown_card_frontmatter_field`、`export_v2_verifier_rejects_wrong_record_format`、`export_v2_verifier_rejects_persona_on_v1_record`、`export_v2_verifier_rejects_duplicate_memory_id`、`export_v2_verifier_rejects_unknown_top_level_field`、`export_v2_verifier_rejects_missing_trailing_newline`、`export_v2_verifier_rejects_crlf_and_blank_lines`、`export_v2_verifier_rejects_missing_persona_id`、`export_v2_verifier_rejects_manifest_count_mismatch`。

原有 Export v1 的 16 条测试继续通过；Backup v2 / Workspace / Registry 回归保持全绿。

### 实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 350 / pass 341 / fail 0 / skipped 9
```

## 三、已知限制

1. Export v2 只读取 v2 卡片；生产环境仍不能创建/更新 v2 卡（1a-7.4 才启用）。
2. Verifier 只做最小行级 envelope 与计数校验，不承担完整 Card Schema v2 业务语义。
3. 没有 v1→v2 转换；v1 归档只按 v1 规则验证。
4. 跨设备同步、Restore/Import、身份分化不在本阶段。

## 四、变更文件

```text
src/core/memory-types.ts        V2Meta 读模型
src/storage/frontmatter.ts      parseStoredCard（只读 v2）
src/backup/export.ts            Export v2 Creator
src/backup/verify.ts            Export v2 Verifier 分支
tests/export-v2.test.ts         新增 13 条
scripts/run-tests.ts            注册新测试
```
