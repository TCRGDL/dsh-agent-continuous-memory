# 阶段 1a-2 交付：新旧格式双读与 v1 写入

- **版本**：2026-10-29
- **前置**：1a-1 已按 `AgentMemory_STAGE1A_01_REVIEW.md` 验收
- **任务说明**：`STAGE1A_02_DESIGN.md`（实现前冻结的边界与字段表）
- **范围**：parser / serializer / 写入路径 / 索引 / 搜索 / `source_id`→`source_refs` 兼容；不含 1a-3 及之后

---

## 一、新旧格式边界

| | 旧格式 | v1 格式 |
| --- | --- | --- |
| 判别 | 无 `schema_version` | `schema_version: "1"` |
| `kind` | 旧五值 | 仅 `event` / `lesson` |
| 读取 | legacy parser → 冻结映射 | v1 parser 严格校验 → 字段原样使用 |
| 写入 | 永不写 | 所有新卡 |

**不静默降级**：`schema_version` 存在但值不是 `"1"`、字段缺失、枚举非法、数组类型错误 → `ValidationError`。反过来，无 `schema_version` 的卡即使带新字段也按旧格式读，未知字段不参与任何决策。

---

## 二、实现要点

### 2.1 类型与访问器

- `StoredMeta = LegacyMeta | V1Meta`，判别字段 `schemaVersion`。
- 读侧统一走 `src/core/meta.ts`：`kindOf / originOf / certaintyOf / contentClassOf / classifiedByOf / statusOf / sensitivityOf / sourceRefsOf / supersedesOf`。除投影层外没有代码直接读 `meta.kind`。

### 2.2 输入兼容层

`src/core/create-input.ts` 的 `normalizeCreateInput()`：

| 输入 kind | 写入 kind | origin | certainty | 标签 |
| --- | --- | --- | --- | --- |
| `event` | `event` | 调用方 / `inferred` | 调用方 / `uncertain` | — |
| `lesson` | `lesson` | 调用方 / `inferred` | 调用方 / `uncertain` | 无（与 v1 同名） |
| `experience` | `event` | `experienced` | `confirmed` | `legacy_kind:experience` |
| `relationship` | `event` | `experienced` | `confirmed` | `legacy_kind:relationship` |
| `error` | `lesson` | `experienced` | `confirmed` | `legacy_kind:error` |
| `fact` | `event` | `learned` | `inferred` | `legacy_kind:fact` |

新卡 `classified_by` 默认 `host`，**绝不会**写成 `legacy`；`status`、`sensitivity`、`supersedes`、`source_refs` 都来自输入或显式缺省，不经过旧卡投影。

### 2.3 `relationship → experienced / confirmed` 的语义

已在设计文档 §4 与代码注释中写明：`confirmed` 是**兼容策略推断**，不是旧卡里存在过的确认字段。旧 `relationship` 只能证明"这条讲的是关系"，不能证明亲历或已确认。保留该映射只为不改动已验收的 1a-1 冻结表；更保守的 `inferred/uncertain` 已记录为待定选项，未经用户同意不会改。

### 2.4 serializer / parser

- `serializeMemory()` 按 `schemaVersion` 分派；`serializeLegacy()` 与 `serializeV1()` 单独导出。
- v1 front matter 键顺序固定，`schema_version` 为 JSON 字符串 `"1"`。
- 旧卡序列化代码保留但**新流程不再调用**。

### 2.5 索引与搜索

`IndexEntry` 改为跨格式统一视图：

| 字段 | 来源 |
| --- | --- |
| `kind` | `kindOf()`（旧卡经冻结映射） |
| `sourceRefs` | v1 用真实数组；旧卡用 `[source_id]`，空串 → `[]` |
| `status` | v1 真实值；旧卡 `active` |

搜索对 `title`、`kind`、**任一** sourceRef 做子串匹配；正文匹配不变。索引新鲜度逐项比较这些字段（含数组顺序）。

---

## 三、测试（新增 8 条，合计 132）

- `legacy_card_reads_without_rewrite`
- `new_card_writes_all_v1_fields`
- `v1_card_round_trips_without_legacy_projection`
- `legacy_create_kind_compatibility_is_explicit`
- `mixed_legacy_and_v1_cards_rebuild_and_search`
- `source_refs_search_compatibility`
- `malformed_v1_card_fails_closed`（缺字段 / v1 里写 `kind: fact` / `schema_version: "2"` 三种）
- `new_card_defaults_do_not_bypass_egress_policy`

1a-1 的 8 条投影测试改为**手写旧格式文件**，不再依赖 `create()`（它现在写 v1）。测试总数从 124 增至 132。

### 实测（Windows 11 / Node 24.21.0，同一轮）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 132 / pass 129 / fail 0 / skipped 3
```

---

## 四、仍未解决（1a-3 及之后）

1. 归档 / `status` 过滤（`archived` 卡目前仍进索引与召回）。
2. 单写者锁、FsOps、backup/export。
3. 旧卡**永不迁移**：`classified_by` 始终是投影出的 `legacy`，不会写回文件。
4. 1b 保留项不变：tombstone、索引事务 ID、真实崩溃测试、partial 视图、孤儿文件诊断。

---

## 五、请重点检查

1. `lesson` 输入与 v1 原生 `lesson` 重名时"不打 legacy 标签"的选择是否可接受（设计文档 §3 已写明理由）。
2. v1 校验是否需要**拒绝未知字段**（当前忽略未知键，避免为将来扩展锁死格式）。
3. 索引 `sourceRefs` 采用数组逐项比较：卡片顺序改变会导致索引重建，这是否符合预期。

---

## 六、复审修正（P1 / P2）

### P1：新卡不再接受 `classifiedBy: "legacy"`

- 枚举拆分：`V1_CLASSIFIED_BY_VALUES = host | user_explicit | migration`（磁盘值）；`PROJECTED_CLASSIFIED_BY_VALUES` 额外含 `legacy`（仅投影）。
- `normalizeCreateInput()` 显式拒绝 `legacy`，抛 `ValidationError`，**不静默改写为 `host`**。
- v1 parser 同样只接受三种磁盘值：手写 `classified_by: "legacy"` 的 v1 卡会被拒绝，不会降级。
- 测试：`v1_create_rejects_legacy_classified_by`（断言失败且目录里没有新增卡片）。

### P2：重复 front matter key 直接失败

`splitFrontMatter()` 遇到重复 key 抛 `ValidationError`，不再由 `Map.set` 静默覆盖。
测试：`duplicate_v1_frontmatter_key_fails_closed`（重复 `kind`、重复 `schema_version`，两种都断言读取失败且扫描报 data issue）。

### 本轮实测

```
pnpm typecheck   exit=0
pnpm test        tests 134 / pass 131 / fail 0 / skipped 3
```