# 阶段 1a-1 交付：数据契约冻结与只读投影

- **范围**：定义 v0.9 数据契约的只读视图，旧卡按映射投影；**不改写入路径、不改磁盘格式**
- **前置**：阶段 0.5 已按 v0.4 验收
- **决策**（已按"推荐"执行）：旧 `kind` 不迁移、`content_class` 新值 `raw_conversation`、`sensitivity` 默认 `normal` 且不放宽闸门、锁按记忆根（留给 1a-4）

---

## 一、做了什么

新增 `src/core/memory-view.ts`：

```ts
projectMemory(record: MemoryRecord): MemoryView
```

`MemoryView` 字段（v0.9 契约）：`schemaVersion / kind / origin / contentClass / classifiedBy / certainty / sourceRefs / status / supersedes / sensitivity`，加上原有 `id/agentId/title/eventTime/recordedAt/tags/body`。

服务层新增两个只读入口（同样经过恢复闸门）：

```ts
service.readView(id)   // 单卡投影
service.listViews()    // 全量投影
```

**不写盘**：投影只从内存中的 `MemoryRecord` 派生；测试用 `readFileSync` 前后字节比对证明文件未被改写。

---

## 二、旧卡映射表（冻结）

| 旧 `kind` | 投影 `kind` | `origin` | `certainty` |
| --- | --- | --- | --- |
| `experience` | `event` | `experienced` | `confirmed` |
| `relationship` | `event` | `experienced` | `confirmed` |
| `error` | `lesson` | `experienced` | `confirmed` |
| `lesson` | `lesson` | `learned` | `uncertain` |
| `fact` | `event` | `learned` | `inferred` |

其余字段：

| 视图字段 | 来源 |
| --- | --- |
| `schemaVersion` | 固定 `1`（投影目标版本，不落盘） |
| `contentClass` | `containsRawConversation ? "raw_conversation" : "distilled"` |
| `classifiedBy` | `"legacy"` —— 卡片早于该字段，不假装是宿主签名 |
| `sourceRefs` | `[sourceId]`，为空字符串时 `[]` |
| `status` | `"active"` |
| `supersedes` | `[]` |
| `sensitivity` | `"normal"`（**不因此放宽任何外发判断**） |
| `tags` | 原 tags + `legacy_kind:<旧值>`（仅投影，不写盘） |

映射表以 `LEGACY_KIND_MAP` 导出，后续 1a-2 写新卡时直接复用同一张表。

---

## 三、测试（新增 8 条）

- `legacy_card_projection_preserves_bytes`
- `kind_maps_to_event_or_lesson`
- `certainty_defaults_to_uncertain_when_unknown`
- `legacy_kind_kept_as_tag`
- `content class and source refs are projected from the legacy fields`
- `projection fills the remaining contract fields conservatively`
- `the view is a copy: mutating it does not affect the store`
- `projectMemory works on a record read directly from the store`

关键断言：投影前后卡片文件字节完全一致；`legacy_kind` 只出现在视图标签里，`store.read()` 的 meta.tags 不含它。

---

## 四、实测（Windows 11 / Node 24.21.0）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 124 / pass 121 / fail 0 / skipped 3
```

跳过项：POSIX 模式位 ×2、Windows 文件符号链接 ×1。

本轮日志已绑定 `commit` 与 `source_sha256`（见 `docs/pnpm-verify.txt` 的 CURRENT 区块）。

---

## 五、未做 / 留给后续

- **1a-2**：新卡写入 `schema_version` 等字段，写入路径才会改变。
- **1a-3**：`status` 归档。
- 读取仍走旧 `MemoryMeta`；投影是附加视图，不替换现有 API。
- 1b 范围不变：tombstone、索引事务 ID、真实崩溃测试、partial 视图、孤儿文件诊断。

---

## 六、请重点检查

1. 映射表是否与 v0.9 的语义一致（尤其 `error → lesson`、`fact → event + inferred`）。
2. `certainty` 的默认值是否足够保守：`lesson` 一律 `uncertain`，`fact` 一律 `inferred`。
3. `classifiedBy = "legacy"` 是否比写成 `"host"` 更诚实。
4. 投影是否真的没有副作用——测试只比对了单张卡；是否需要加"库级别字节不变"的断言（当前由 `listViews()` 后再次读取同一文件覆盖）。
