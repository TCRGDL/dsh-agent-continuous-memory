# STAGE0_BASELINE_AUDIT：AgentMemory 阶段 0 代码基线审查与契约对照

- **审查对象**：本地实际工作区 `agent_individual_continuous_memory_system`（代码）＋ `H:\workwork\AgentMemory`（记忆数据根）
- **对照契约**：计划书 v0.9、Adapter 输入契约 v0.2、测试策略 v0.3、Gemini 复审决策记录 v0.1
- **本轮范围**：只做盘点、实测与设计核对；未修改任何业务代码，未新建功能
- **结论**：**当前实现是 v0.9 之前的设计（v0.3 时代）的产物**。核心 CRUD/索引/隔离/审查包可用且有测试；v0.9 冻结的数据契约、删除事务状态机、单写者锁、fsync/FsOps、Adapter、备份导出均未实现。阶段 0 本身也未完成：测试策略引用的两份契约文档与 `SECURITY.md` 不在工作区。

---

## 0. 五个问题的直接回答

| 问题 | 回答 |
| --- | --- |
| 当前原型到底实现了哪些功能？ | 单 Agent 的建卡、读卡、列卡、关键词检索（含正文）、删卡（隔离式）、索引重建与损坏恢复、路径/链接隔离、策略闸门（云端/原始对话/跨 Agent 开关）、审查包生成、POSIX 权限 |
| 哪些只有设计、没有代码？ | `schema_version`、`origin`、`status`（active/superseded/archived）、`supersedes`、`certainty`、`sensitivity`、`classified_by`、`source_refs`、tombstone、`prepared/quarantined/index_committed/cleanup_pending` 四态、索引内 `last_committed_transaction_id`、活跃事务标记、单写者锁、fsync/目录同步、FsOps、Adapter 与工具 schema、备份/导出/导入、`memory doctor`、索引重建进度与超时、审计日志、partial 只读视图 |
| 哪些有代码但测试不足？ | 删除事务的崩溃窗口只覆盖 3 个（进程内模拟，非子进程终止）；孤儿隔离文件无诊断也无测试；`create()` 不检查遗留事务记录；无第二写者测试（因为无锁） |
| 哪些与 v0.9 冲突？ | `kind` 枚举（`experience/error/lesson/relationship/fact` vs `event/lesson`）；`contentClass` 取值（`raw` vs `raw_conversation`）；搜索遇到 integrity issue 直接抛错而非返回 `partial=true` 视图；审查包 manifest 用 `clean` 而非 `no_pattern_match` |
| 进 1a 前必须先解决什么？ | ①数据契约（schema_version + origin/content_class/status/supersedes/sensitivity/source_refs）②单写者锁 ③归档（status=archived）④备份/导出 ⑤fsync 与 FsOps ⑥补齐阶段 0 缺失的三份文档 |

---

## 1. 代码基线

### 1.1 目录

```
agent_individual_continuous_memory_system/        # 代码仓库
├── src/
│   ├── index.ts                  # 公开入口（库，不是宿主插件）
│   ├── cli.ts                    # 9 个命令
│   ├── core/    memory-service · memory-types · access-policy · paths · fs-safe · write-safety · hash · errors
│   ├── storage/ local-store · scan · frontmatter · deletion
│   ├── indexing/indexer · rebuild-internal
│   └── review/  review-pack · zip
├── tests/                        # 7 个测试文件
├── scripts/run-tests.ts          # 单进程兜底 runner
├── docs/                         # 审查包说明、pnpm 记录
└── *.md                          # 计划书 v0.9、测试策略 v0.3、Adapter 契约 v0.2、Gemini 记录

H:\workwork\AgentMemory/          # 记忆数据根（只有 agents/），不是代码目录
```

**基线澄清**：任务描述里把 `H:\workwork\AgentMemory` 写作"实际工作区"，但该目录只有 `agents/` 数据，没有源码。代码在 `agent_individual_continuous_memory_system`。本报告按实际代码目录审查，未改动两者。

### 1.2 Git 状态

| 项 | 值 |
| --- | --- |
| 分支 | `main` |
| HEAD | `62f540b feat(storage): quarantine-based deletion with a minimal journal` |
| 工作区 | **脏**：`v0.3` 计划书已删除；v0.9 等四份新文档与本报告未跟踪 |
| 远端 | 无 |
| 与历史包关系 | HEAD 对应 `review_package_20261025_005.zip`；当前工作区多了新文档、少了 v0.3 |

### 1.3 版本与依赖

| 项 | 实测 |
| --- | --- |
| OS | Windows 11 (win32 x64) |
| Node | v24.21.0 |
| pnpm | 11.28.5 |
| npm | 不在 PATH（DSH 环境未提供） |
| tsc | 5.9.3（devDependency 固定） |
| @types/node | 22.20.5（devDependency，与 engines `>=22.18.0` 对齐） |
| 运行时依赖 | 无（`dependencies` 为空） |
| 安装状态 | `pnpm install --frozen-lockfile` 通过，`node_modules` 已就绪 |

### 1.4 公开 API（`src/index.ts`）

导出：`MemoryService`（create/read/list/remove/search/reindex/diagnostics/pendingDeletions/recoverDeletions/contextForModel/assertCanShare/init）、`LocalMemoryStore`、索引函数（`rebuildIndex/ensureIndex/indexIsFresh/loadIndex/searchIndex/searchStore`）、策略函数（`loadPolicy/savePolicy/setPolicyFlag` 与三个 require 闸门）、路径函数、审查包函数、错误类型与数据类型。

**没有**：`update` / `archive` / `export` / `backup` / `doctor` / 锁 / Adapter。

### 1.5 CLI（`src/cli.ts`）

`init / write / read / list / delete / reindex / search / policy / pack`。无 `archive / backup / export / import / doctor / lock`。

---

## 2. 测试与类型检查实测

在隔离测试目录下运行（`AGENT_MEMORY_ROOT` 指向临时目录，未触碰真实记忆库）：

| 命令 | 退出码 | 结果 |
| --- | --- | --- |
| `pnpm install --frozen-lockfile` | 0 | 依赖已就绪 |
| `pnpm typecheck`（`tsc --noEmit`） | 0 | 无输出 |
| `pnpm test`（`node --test`） | 0 | tests 111 / **pass 108 / fail 0 / skipped 3**（阶段 0.5 修订后重跑；阶段 0 当时为 95/92） |

跳过项（原样）：

1. `memory directories and files are owner-only on POSIX` — Windows 无 mode 语义
2. `the policy file is owner-only on POSIX` — 同上
3. `refuses a file link to a memory file` — Windows 创建文件符号链接需管理员权限

覆盖范围：`tests/` 下 9 个文件（阶段 0.5 新增 `recovery-fail-closed.test.ts`）、103 处 `test(...)` 声明，运行时展开为 111 个用例（`indexer.test.ts` 的错误码循环把 1 条声明展开成 8 条）。按文件声明数：`memory` 18、`isolation` 8、`indexer` 13、`policy` 5、`review-pack` 22、`fs-safe` 10、`write-safety` 3、`deletion` 8、`recovery-fail-closed` 16。

**没有覆盖**：锁、备份/导出、归档、schema 迁移、fsync/目录同步、ENOSPC、真实子进程崩溃、Adapter。

**关于两份测试日志的差异（不是遗漏，是两个批次）**：

| 日志 | 产生时间 | 结果 | 说明 |
| --- | --- | --- | --- |
| `docs/pnpm-verify.txt`（历史区块） | 隔离式删除合入之前 | 79 / 76 / 0 / 3 | 当时还没有 deletion 测试 |
| 包内 `test_results.txt`（005 期） | 隔离式删除合入之后 | 95 / 92 / 0 / 3 | 阶段 0 审查所用 |
| 当前（阶段 0.5 之后） | 本轮 | **102 / 99 / 0 / 3** | 新增 7 条 recovery fail-closed 测试 |

两份旧日志都保留在 `docs/pnpm-verify.txt` 里作为历史证据，不删除；文件末尾标注 `CURRENT` 的区块才是当前基线。

---

## 3. 模块与关键调用路径

```
CLI (src/cli.ts)
  └─ MemoryService (core/memory-service.ts)
       ├─ create(): 校验 → assertStoreHealthy() → LocalMemoryStore.write() → read() → rebuildIndex() → 失败则 rollbackOrReport()
       ├─ remove(): assertStoreHealthy() → store.read() → stageDeletion() → rebuildIndex() → markIndexed() → purgeStaged()
       ├─ search(): searchStore() → ensureIndex()（integrity issue 时抛错）
       └─ contextForModel(): 读策略 → 闸门 → 读卡片正文
            ├─ LocalMemoryStore (storage/local-store.ts)  → paths + fs-safe
            │    ├─ layout(): ensureSafeSubdir('agents/<id>/memories')
            │    ├─ write(): writeExclusive(O_EXCL, 0600)
            │    └─ scan(): scanMemories() (storage/scan.ts)
            ├─ indexer (indexing/indexer.ts): rebuildIndex/ensureIndex/indexIsFresh → writeFileAtomic('index.json')
            ├─ deletion (storage/deletion.ts): stageDeletion / restoreStaged / purgeStaged / recoverDeletions / journal
            └─ review (review/review-pack.ts): buildReviewPack → zip.ts
```

写路径关键点：`fs-safe.ts:176 writeExclusive` → `writeAll`（循环写满）→ 失败按 `dev+ino` 清理；`fs-safe.ts:224 writeFileAtomic` 用随机临时名 + rename，失败清临时文件。
删除路径：`deletion.ts:101 stageDeletion` 先写 journal 再 rename，`240 recoverDeletions` 只遍历 journal。

---

## 4. v0.9 契约差异矩阵

状态图例：✅ 已实现且有测试证据　🟡 已实现但缺测试证据　🟠 部分实现　⬜ 尚未实现　⚠️ 与契约冲突　➖ 本阶段不适用

### 4.1 记忆数据契约

| 能力 | v0.9 要求 | 现状 | 状态 | 证据 |
| --- | --- | --- | --- | --- |
| `schema_version` | 必需 | 无 | ⬜ | `core/memory-types.ts:18-38` 无该字段 |
| `id` | 兼容 4/6 位后缀 | 4 或 6 位，严格正则 | ✅ | `core/access-policy.ts` `MEMORY_ID_RE`；`memory.test.ts` legacy/new id 用例 |
| `kind` | 仅 `event`/`lesson` | `experience/error/lesson/relationship/fact` | ⚠️ | `core/memory-types.ts:7-15` |
| `origin` | `experienced/learned/inferred` | 无 | ⬜ | 同上 |
| `content_class` | `raw_conversation`/`distilled` | `raw`/`distilled`（`contains_raw_conversation` 布尔落盘） | 🟠／⚠️ | `memory-types.ts:61`；`storage/frontmatter.ts` |
| `classified_by` | 诊断字段，由可信入口生成 | 无 | ⬜ | — |
| `source_refs` | 数组，可为空 | 单个 `sourceId: string` | 🟠 | `memory-types.ts:26` |
| `status` | `active/superseded/archived` | 无（只能物理删除） | ⬜ | — |
| `supersedes` | 可选 | 无 | ⬜ | — |
| `certainty` | 三档，缺失保守补齐 | 无 | ⬜ | — |
| `sensitivity` | `normal/sensitive/secret` | 无 | ⬜ | — |
| CRUD 的「改」 | update / supersede / archive | 只有 create/read/list/remove | ⬜ | `core/memory-service.ts` 无 update/archive |
| 卡内正文限制 | 有上限 | 64 Ki 字符 | ✅ | `memory.test.ts` caps body size |

### 4.2 索引

| 能力 | 现状 | 状态 | 证据 |
| --- | --- | --- | --- |
| 可重建 JSON 索引 + sha256 | 有 | ✅ | `indexer.test.ts` rebuild/stale/delete 用例 |
| 损坏/截断后独立重建 | 有（不依赖旧索引） | ✅ | `a truncated index.json…`、`an empty or structurally wrong…` |
| data issue 记录并继续 | 有 | ✅ | `a data error is recorded as an issue…` |
| integrity issue 阻断权威提交 | 有（`IntegrityError`，旧索引字节不变） | ✅ | `an integrity issue blocks rebuild, ensure and freshness…` |
| `last_committed_transaction_id` | 无 | ⬜ | `core/memory-types.ts:80-85` 索引无该字段 |
| partial 只读视图（`partial=true`） | 无；`search()` 直接抛错 | ⚠️ | `ensureIndex()` 抛 `IntegrityError`；`indexer.test.ts` 断言 search 抛错 |
| 重建进度/超时/取消 | 无 | ⬜ | — |

### 4.3 删除事务与恢复

| 能力 | 现状 | 状态 | 证据 |
| --- | --- | --- | --- |
| 隔离目录 `quarantine/` | 有，不参与扫描 | ✅ | `deletion.test.ts` 隔离文件不入库用例 |
| 事务记录 | 有，但只有 `staged`/`indexed` 两态 | 🟠／⚠️ | `storage/deletion.ts:20-32` |
| 契约四态 `prepared/quarantined/index_committed/cleanup_pending` | 无 | ⬜ | — |
| tombstone | 无 | ⬜ | 全局无该词 |
| 活跃事务标记 | 无 | ⬜ | — |
| 索引提交后崩溃可判定 | **不可判定**（无索引事务 ID） | ⬜ | 见 §5A |
| 卡片隔离后崩溃恢复 | 有（`staged` + 身份校验） | ✅ | `recovery restores a deletion that was interrupted…` |
| 清理失败保留记录 | 有（`indexed` + `pendingDeletions()`） | ✅ | `an indexed deletion is reported as pending…` |
| 孤儿隔离文件诊断 | 无（只遍历 journal） | ⬜ | `deletion.ts:240-293` |
| 崩溃测试真实子进程终止 | 无（进程内直接调 `recoverDeletions`） | ⬜ | `deletion.test.ts` 用 `stageDeletion` 模拟 |
| 删除后防复活（重建索引） | 无 tombstone，物理删除后无法复活；但**备份恢复场景无防护** | 🟠 | — |

### 4.4 锁、并发与读写一致性

| 能力 | 现状 | 状态 |
| --- | --- | --- |
| 单写者实例锁（O_EXCL + 元数据 + 同步） | 无 | ⬜ |
| 空锁文件短期重试 / 残留锁不自动删 | 无 | ⬜ |
| `memory lock status` / `lock break --force` | 无 | ⬜ |
| 活跃事务期间读返回 `stale/recovering` | 无 | ⬜ |
| 同进程按 Agent 串行化写 | 无显式串行化（Node 单线程，但异步交错未约束） | 🟠 |

### 4.5 持久化与 FsOps

| 能力 | 现状 | 状态 | 证据 |
| --- | --- | --- | --- |
| 临时文件 + 独占创建 + 原子替换 | 有 | ✅ | `fs-safe.ts:176/224`；`fs-safe.test.ts` |
| 完整写入（循环写满） | 有 | ✅ | `writeAll`；4 MB 用例 |
| 失败清理（按身份） | 有 | ✅ | 三条 `write-safety.test.ts` + `fs-safe` 用例 |
| fsync（文件） | **无**（全局无 `fsync`） | ⬜ | grep 无匹配 |
| 目录项同步 | 无 | ⬜ | — |
| 统一 `FsOps` 接口 | 无（8 个文件直接 `import from 'node:fs'`） | ⬜ | `cli/core/…/storage/review` 均直接调用 |
| 故障注入生产同路径 | 部分：`scan` 注入 reader、`writeExclusiveUsing` 注入写函数，均为内部模块 | 🟠 | `storage/scan.ts`、`core/fs-safe.ts:181` |
| ENOSPC 注入 | 无 | ⬜ | — |
| 真实子进程崩溃注入 | 无 | ⬜ | — |

### 4.6 Adapter / 宿主

| 能力 | 现状 | 状态 |
| --- | --- | --- |
| Adapter 模块 | 不存在；`src/index.ts` 只是库入口 | ⬜ |
| 工具 schema（`additionalProperties:false`） | 不存在 | ⬜ |
| 可信 `agentId/contentClass/sensitivity/sharePolicy` 注入 | 不存在 | ⬜ |
| 伪造字段剥离与审计 | 不存在 | ⬜ |
| `Object.assign`/展开合并风险 | 全局无该模式（`grep` 无匹配），但因为没有 Adapter，不能据此认为已防护 | ➖ |

### 4.7 备份、导出、审查包

| 能力 | 现状 | 状态 | 证据 |
| --- | --- | --- | --- |
| `backup`（写闸门） | 无 | ⬜ | — |
| `export` JSONL（tombs/关系） | 无 | ⬜ | — |
| `import` + 防复活 | 无 | ⬜ | — |
| 审查包白名单 + 排除 + 扫描 + ZIP 回读 | 有 | ✅ | `review-pack.test.ts` 21 条 |
| 路径/链接拒绝 | 有 | ✅ | 同上 |
| Manifest 扫描措辞 | `scan: "clean"` | ⚠️ | 契约要求 `no_pattern_match`/`passed_with_known_limits` |
| 审查包排除隔离目录 | 有 | ✅ | `exclusionReason('…/quarantine/…') === 'quarantine'` |

### 4.8 平台与权限

| 能力 | 现状 | 状态 |
| --- | --- | --- |
| POSIX 0700/0600 | 有，Windows 跳过测试 | ✅（POSIX 未在本机验证） |
| Windows ACL 检查 | 只文档说明，无检查 | 🟠 |
| `memory doctor` | 无 | ⬜ |

---

## 5. 三项高风险审查

### A. 删除事务恢复

**当前状态机**（`storage/deletion.ts`）：journal 记录 `phase: staged | indexed`，字段为 `txid/memoryId/originalName/quarantineName/dev/ino/stagedAt`。

| 契约要求判定的场景 | 当前能否判定 | 说明 |
| --- | --- | --- |
| 1. `prepared` 状态崩溃 | 部分 | 无 `prepared` 概念。近似场景：journal 已写、rename 前崩溃 → 恢复时 `staged`、原卡仍在、隔离文件不存在。**修正**：当前恢复代码先判原路径存在性——原卡存在时不会直接清记录；它会先比对原卡 `dev+ino` 与日志，匹配才判定"移动未发生"并清除过期记录，不匹配则保留记录并报 `needsAttention`（阶段 0.5 已按此收紧，见 `tests/recovery-fail-closed.test.ts`）。仍缺的是活跃事务标记与索引事务 ID 的交叉验证 |
| 2. 卡片已进隔离、索引未提交 | **能** | `staged` + 隔离文件存在 + 原路径空 → 校验 `dev+ino` 后移回；原路径被占用则保留并报告（有测试） |
| 3. 索引已提交、`index_committed` 未落盘 | **不能** | 崩溃后 journal 仍是 `staged`，恢复会把卡移回——删除被"撤销"，而索引（已提交）不含它。结果不是数据丢失，但**与契约要求的"补齐 index_committed 与 tombstone"相反**。根因：索引里没有 `last_committed_transaction_id` |
| 4. tombstone 未持久化 | **不适用/不能** | 没有 tombstone 机制 |
| 5. tombstone 已落盘、隔离文件未清理 | 部分 | 无 tombstone；等价状态是 `indexed` + 文件仍在 → 恢复时重试清理（有测试） |
| 6. 文件系统错误 / 索引损坏 / 证据矛盾 | 部分 | 恢复能处理"文件不存在/身份不符/路径被占用"，但**不检查索引状态**，也没有"证据矛盾时阻断写入"——`create()` 只看卡片的 integrity issue，不看未结清事务 |

**明确缺失**：`last_committed_transaction_id`（索引）、tombstone、活跃事务标记、`prepared/quarantined/index_committed/cleanup_pending` 四态、证据交叉验证、启动时"存在未结清事务则阻断写入"。

**结论**：不满足阶段 1b 验收；当前实现不能被描述为"删除事务恢复契约已实现"。

### B. Adapter 权限边界

**不存在 Adapter。** `src/index.ts` 明确是库入口（文件头注释也这么写），没有工具 schema、没有宿主上下文注入、没有字段白名单、没有审计。

- 因此"模型参数能否覆盖宿主字段"**当前不构成风险**——没有模型入口。
- 同时也不能声称"已按契约防护"：契约要求的 10 条测试（§5）一条都没有。
- 好消息：全局 grep 未发现 `Object.assign`、`...args`、通用 merge 模式，未来实现时没有既有坏味道要清理。

**结论**：未实现；阶段 2 才验收。适配层必须新建，不能把 `MemoryService` 直接注册为工具。

### C. FsOps 与故障注入

- 没有 `FsOps` 抽象；`node:fs` 直接出现在 8 个文件。
- 已有两个内部注入点（`scan` 的 `read`、`writeExclusiveUsing` 的 `write`），能触发"部分写入后失败"和"读取抛 EACCES/ELOOP"。
- 真实可注入的故障：rename 失败（目标为目录，真实 EPERM）、索引截断（真实写坏文件）、隔离身份变化（真实替换文件）。
- **无法注入**：fsync 失败（没有 fsync）、目录同步失败、ENOSPC、真实进程崩溃（测试用同进程直接调用恢复函数）。
- 测试策略 §4 明确要求"指定事务阶段的模拟崩溃须用独立子进程终止后重启恢复"，当前不满足。

**结论**：部分具备，但离 `FsOps` 契约有实质差距；这不影响现有测试的可信度，只影响 1b 的故障覆盖。

---

## 6. 已知问题清单（按风险）

| # | 问题 | 证据 | 风险 |
| --- | --- | --- | --- |
| 1 | 数据契约与 v0.9 冲突（kind 枚举、content_class 取值、无 schema_version/origin/status/supersedes/certainty/sensitivity/source_refs） | `core/memory-types.ts` | **阻断 1a** |
| 2 | 无单写者锁 | 无 `lock` 代码 | **阻断 1a** |
| 3 | 无归档/软删除（`status=archived`） | `MemoryService` 无 archive | **阻断 1a** |
| 4 | 无 backup/export | CLI 无对应命令 | **阻断 1a** |
| 5 | 无 fsync / 目录同步 | grep 无匹配 | **阻断 1a**（契约要求关键写入同步） |
| 6 | 无 FsOps | 8 个文件直接调 fs | **阻断 1a**（契约列为阶段 0/1a 产出） |
| 7 | 阶段 0 文档不齐：删除事务契约、故障注入契约、SECURITY.md 缺失（测试策略 v0.3 明确引用前两者） | 工作区无这些文件 | **阻断阶段 0 验收** |
| 8 | 删除事务只有两态，缺 `last_committed_transaction_id`/tombstone/活跃事务标记 | §5A | **阻断 1b** |
| 9 | 崩溃测试是同进程模拟，不是子进程终止 | `deletion.test.ts` | 重要（1b 验收） |
| 10 | 孤儿隔离文件无诊断、无测试 | `recoverDeletions` 只遍历 journal | 重要（1b） |
| 11 | `create()` 不检查未结清删除事务 | `assertStoreHealthy()` 只看卡片 | 重要 |
| 12 | integrity issue 时 `search()` 抛错，缺 `partial=true` 只读视图 | `ensureIndex` 抛 `IntegrityError` | 重要（与 5.7 冲突） |
| 13 | manifest 用 `clean` 措辞 | `review-pack.ts` 输出 `scan: 'clean'` | 一般（与测试策略 §6 冲突） |
| 14 | 工作区脏：v0.3 计划书被删、四份新文档未跟踪 | `git status` | 一般（影响基线可追溯） |
| 15 | 调试残留 `.tmp-link/`（含 probe.mjs 与 private.md） | 工作区 | 一般（卫生） |
| 16 | 删除 journal 为单文件读改写，并发删除会丢记录 | `deletion.ts:82` | 已知限制，需 1b 前决定是否换 jsonl |

---

## 7. 建议的阶段 1a / 1b 最小任务顺序

### 阶段 1a（建议 6 步，每步独立可审）

1. **补齐阶段 0 缺失文档**：`DELETE_TRANSACTION_CONTRACT_v0.1.md`、`FSOPS_FAULT_INJECTION_v0.1.md`、`SECURITY.md`。不写代码，先把契约文本冻结。
2. **数据契约迁移（只读兼容 + 新字段）**：加 `schema_version/origin/status/supersedes/certainty/sensitivity/classified_by/source_refs`；`kind` 收敛为 `event/lesson` 并提供旧卡只读映射（`experience→event`、`error/fact/relationship→event+tag`，不静默改写文件）。
3. **归档（软删除）**：`archive(id)` 置 `status=archived`，检索默认排除，索引记录状态。
4. **单写者锁**：`agents/../.lock` 原子创建 + 写入 PID/nonce/时间 + 空锁重试；`lock status`、`lock break --force`；启动时检测。
5. **FsOps + fsync**：把关键写入收进最小接口（write/rename/syncFile/syncDir/unlink），生产实现加 `fsync`；测试实现按调用序号注入。
6. **backup/export 原型**：JSONL 导出 + 一致性备份（备份期间写闸门），导出遇活跃事务中止。

### 阶段 1b（在 1a 之上）

7. 事务四态 + tombstone + 活跃事务标记 + 索引内 `last_committed_transaction_id`。
8. 六类核心故障自动测试（子进程终止 + FsOps 注入）。
9. 孤儿隔离文件诊断；删除后重建/旧备份恢复防复活端到端测试。
10. 读路径 `stale/recovering` 与 partial 只读视图。

---

## 8. 各项任务的前置条件、验收与测试

| 任务 | 前置条件 | 验收标准 | 必须新增/沿用的测试 |
| --- | --- | --- | --- |
| 1 文档补齐 | v0.9/test strategy 已冻结 | 三份文档存在且与 v0.9 术语一致；测试策略引用的文件名可解析 | 文档交叉引用检查（人工） |
| 2 数据契约 | 任务 1 | 新卡写全字段；旧卡可读且不被改写；`kind` 冲突有映射表 | `schema_version_is_written`、`legacy_card_reads_without_rewrite`、`kind_mapping_is_explicit` |
| 3 归档 | 任务 2（status） | 归档卡不出现在 list/search/context；可恢复 | `archive_excludes_from_active_recall`、`archived_card_can_be_restored` |
| 4 单写者锁 | 任务 1（锁契约） | 第二进程被拒；空锁不自动删；break 需确认并审计 | `second_writer_rejected`、`empty_lock_file_is_not_auto_deleted`、`lock_break_requires_confirmation` |
| 5 FsOps + fsync | 任务 1（注入点清单） | 生产与测试走同一路径；sync 失败被报告；无静默忽略 | `partial_write_leaves_original_intact`、`directory_sync_failure_is_not_silent`、`disk_full_during_index_commit_recovers_original` |
| 6 backup/export | 任务 2、3 | 备份包内无未结清事务；导出遇事务中止；恢复旧备份不复活 | `backup_blocks_writes`、`export_aborts_on_active_transaction`、`delete_then_rebuild_does_not_resurrect` |
| 7 事务四态 + tombstone | 1a 全部 + 任务 5 | 六类崩溃窗口均可判定；证据矛盾时阻断写入 | 测试策略 §2.2 的 10 条 |
| 8 故障自动化 | 任务 5、7 | 全部走生产路径、子进程终止 | 同上 + `read_during_delete_returns_recovering` |
| 9 孤儿与防复活 | 任务 7 | 孤儿文件被诊断且不删除；旧备份恢复时按 tombstone 阻断 | `orphan_quarantine_reported`、`backup_before_delete_with_new_tombstone_does_not_resurrect` |
| 10 partial 视图 | 任务 2 | `partial=true` 且列出被排除项；禁止缓存为权威索引 | `integrity_issue_partial_read_view` |

---

## 9. 需要用户拍板的设计分歧

只列真正影响后续走向的，其余实现细节本报告已直接给建议。

1. **`kind` 枚举怎么收敛**：v0.9 只要 `event/lesson`，现有 5 类承载了早期设计。统一后的建议如下——**旧卡文件一个字节都不改**，映射只发生在读取视图/索引投影里；旧类型原值保留在卡片 front matter 中，投影时以 `legacy_kind` 标签带出，供迁移期诊断：

   | 旧 `kind` | 投影 `kind` | 投影 `origin` | 保留信息 |
   | --- | --- | --- | --- |
   | `experience` | `event` | `experienced` | 原值 `legacy_kind=experience` |
   | `relationship` | `event` | `experienced` | 原值 `legacy_kind=relationship` |
   | `error` | `lesson` | `experienced` | 原值 `legacy_kind=error` |
   | `lesson` | `lesson` | `learned`（无来源证据时 `uncertain`） | 原值 `legacy_kind=lesson` |
   | `fact` | `event` | `learned` + `certainty=inferred` | 原值 `legacy_kind=fact` |

   需要你确认的只有一点：**是否接受"旧卡不迁移、只做读时投影"**。若要求真迁移，必须先有 copy-on-write 与回滚测试（v0.9 §10.4）。
2. **`content_class` 取值改名**：`raw` → `raw_conversation` 会改变已落盘卡片的字段值。建议新卡写新值、读取时把 `raw` 当 `raw_conversation` 的别名；需要确认是否允许双写期。
3. **删除 journal 换 jsonl**：单文件读改写在并发删除时会丢记录。建议 1b 前换 append-only jsonl + 压缩。是否现在换，还是等 1b 与四态一起改？
4. **`H:\workwork\AgentMemory` 的定位**：它现在只是数据根，但任务描述称其为"工作区"。需要确认后续是否要把代码也搬到该目录下，否则文档里的路径会长期不一致。

---

## 10. 审查包

本轮为只读审查，代码未改。如需独立复核，可在下一轮用现有打包器生成（白名单 + 排除记忆目录），本报告与测试输出可直接作为 `REVIEW.md` 与 `test_results.txt` 输入。当前工作区含未跟踪文档与调试残留，打包前需先清理（见问题 14、15）。
