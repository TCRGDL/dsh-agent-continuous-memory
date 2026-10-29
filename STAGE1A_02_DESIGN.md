# 阶段 1a-2 任务设计：新旧格式边界与写入路径

- **状态**：实现前冻结的任务说明（本文）+ 本轮代码与测试
- **前置**：1a-1 已按 `AgentMemory_STAGE1A_01_REVIEW.md` 验收

---

## 一、边界：两种格式，一个库

| | 旧格式（legacy） | 新格式（v1） |
| --- | --- | --- |
| 判别 | 磁盘 front matter **没有** `schema_version` | 有 `schema_version: "1"` |
| `kind` 取值范围 | `experience/error/lesson/relationship/fact` | `event/lesson` |
| 读取 | legacy parser → legacy 投影 | v1 parser 严格校验 → 字段**原样**使用 |
| 写入 | **永不写**（旧卡不迁移） | 所有新卡 |
| 默认值来源 | 旧卡投影的兼容推断 | 调用方显式传入；缺省值单独定义（见 §四） |

**不静默降级**：出现 `schema_version` 但值不是 `"1"`、必需字段缺失、枚举非法、类型错误、**同一字段重复出现**时，一律 `ValidationError`。重复 key 不做"取第一个/最后一个"的猜测——`kind` 出现两次就足以让一张手工改过的卡静默改变类型。**绝不**把这些卡当作旧格式读取。反之，没有 `schema_version` 的卡即使带新字段，也按旧格式解析并忽略未知字段（未知字段不参与任何决策）。

---

## 二、v1 字段表

| 字段 | 必需 | 取值 | 缺省 |
| --- | --- | --- | --- |
| `schema_version` | 是 | `"1"` | — |
| `id` / `agent_id` | 是 | 现有规则 | — |
| `kind` | 是 | `event` / `lesson` | — |
| `origin` | 是 | `experienced` / `learned` / `inferred` | 输入未给时 `inferred` |
| `content_class` | 是 | `raw_conversation` / `distilled` | — |
| `classified_by` | 是 | **仅** `host` / `user_explicit` / `migration` | 新卡默认 `host`；显式传 `legacy` 直接拒绝（`legacy` 只存在于旧卡投影视图，不是 v1 磁盘值） |
| `certainty` | 是 | `confirmed` / `inferred` / `uncertain` | 输入未给时 `uncertain` |
| `source_refs` | 是（可为空数组） | 字符串数组 | 由 `sourceId` 兼容输入推导 |
| `status` | 是 | `active` / `superseded` / `archived` | `active` |
| `supersedes` | 是（可为空数组） | 字符串数组 | `[]` |
| `sensitivity` | 是 | `normal` / `sensitive` / `secret` | `normal` |
| `title` / `recorded_at` | 是 | 现有规则 | — |
| `event_time` | 否 | ISO 时间或 `null` | `null` |
| `tags` | 否 | 字符串数组 | `[]` |

---

## 三、输入兼容层（`normalizeCreateInput`）

只服务于**写入**，与旧卡投影无关。

| 输入 `kind` | 写入 `kind` | `origin` | `certainty` | 额外 |
| --- | --- | --- | --- | --- |
| `event` | `event` | 调用方指定，缺省 `inferred` | 调用方指定，缺省 `uncertain` | — |
| `lesson` | `lesson` | 同上 | 同上 | **无** `legacy_kind` 标签：与 v1 同名，不伪造"来自旧输入" |
| `experience` | `event` | `experienced` | `confirmed` | tag `legacy_kind:experience` |
| `relationship` | `event` | `experienced` | `confirmed` | tag `legacy_kind:relationship` |
| `error` | `lesson` | `experienced` | `confirmed` | tag `legacy_kind:error` |
| `fact` | `event` | `learned` | `inferred` | tag `legacy_kind:fact` |

`lesson` 是唯一在两种格式中重名的值：按 v1 原生输入处理，不附加兼容标签；它的 `origin/certainty` 采用"未声明"的弱默认，而不是旧卡投影的 `learned/uncertain`，因为新写入没有任何"旧分类"可保留。

`contentClass` 输入接受 `raw` / `raw_conversation` / `distilled`；写入统一为后两种之一。

---

## 四、关于 `relationship → experienced / confirmed` 的语义说明

这是**兼容策略推断，不是旧数据中的确认依据**。旧的 `relationship` 只表示"这条记录讲的是关系"，既不能证明叙述者亲历，也不能证明主张已确认。沿用该映射的理由只有两条：

1. 1a-1 已按该表交付并验收，改动会让已冻结的视图语义漂移；
2. 关系记忆的现实来源通常是用户自己的叙述（`origin=experienced` 的常见情形）。

因此本轮**不修改冻结映射**，但在代码注释与本文中明确：`confirmed` 表示"沿用旧分类的语义强度"，不表示系统独立核验过该主张。更保守的替代（`inferred` / `uncertain`）已记录为可选策略，需要用户显式决定后才改。

---

## 五、序列化、索引与搜索

**Front matter（v1）**：键顺序固定，值一律 JSON 字符串/数组/`null`，布尔用字面量 `true/false`（沿用现有 frontmatter 风格）。

**索引 `IndexEntry`**：

| 字段 | 来源 |
| --- | --- |
| `kind` | 统一为 v1 kind（旧卡经冻结映射） |
| `sourceRefs` | v1 用 `source_refs`；旧卡用 `[source_id]`（空字符串 → `[]`） |
| `status` | v1 用真实值；旧卡 `active` |
| 其余 | `id/title/eventTime/recordedAt/sha256/path` |

**搜索**：对 `title`、`kind`、**任一** `sourceRefs` 做子串匹配；正文匹配行为不变。旧 `source_id` 与新 `source_refs` 因此都能命中，无需"主 source"概念。

**索引新鲜度**：逐项比较上述全部字段（含 `sourceRefs` 数组与 `status`）。

---

## 六、外发授权

新卡默认值（`sensitivity: normal`、`classified_by: host`）**不进入**任何授权判断：

- `content_class=raw_conversation` 的卡仍需 `allowRawConversationEgress`；
- `allowCloudContext=false` 时任何卡都不进入上下文；
- `sensitivity` 目前不参与闸门，文档明确它不会因默认 `normal` 而放宽。

---

## 七、本轮测试（新增）

1. `legacy_card_reads_without_rewrite`
2. `new_card_writes_all_v1_fields`
3. `v1_card_round_trips_without_legacy_projection`
4. `legacy_create_kind_compatibility_is_explicit`
5. `mixed_legacy_and_v1_cards_rebuild_and_search`
6. `source_refs_search_compatibility`
7. `malformed_v1_card_fails_closed`
8. `new_card_defaults_do_not_bypass_egress_policy`

---

## 八、不做

1a-3 及之后：归档、锁、FsOps、backup/export 一律不动；1b 的 tombstone / 索引事务 ID / 真实崩溃测试 / partial 视图不变。
