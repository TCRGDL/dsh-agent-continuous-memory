# Stage 1a-7.4 交付：Memory Card Schema v2 完整读写

- **版本**：v1.1（2026-11-13，复审定向修复）
- **依据**：`AgentMemory_STAGE1A_07_04_Coding_Taskbook.md`、冻结设计 v1.3、ADR-002 v1.3
- **范围**：v2 生产读取/创建/状态更新、可信 Persona 上下文、索引/视图/搜索保留来源、Backup v2 统计、Export v2 集成
- **未做**：Adapter / Session Binding 持久化、人格切换、Restore/Import、身份分化

## 一、冻结要求 → 当前实现 → 本阶段变更

| 冻结要求 | 当前实现 | 本阶段变更 |
|---|---|---|
| v2 = v1 字段 + `persona_id`，`schema_version: "2"` | 1a-7.3 只读 `parseStoredCard()` | `V2Meta` 纳入 `StoredMeta`；生产读取统一走 `parseStoredCard()` |
| 严格 v2 解析 | `parseV2` 严格字段集合/重复 key/Persona 格式 | `parseMemory()` 委托统一入口，Store/scan/Backup/Export 共用 |
| 严格 v2 序列化 | 无 | 新增 `serializeV2()`；`serializeMemory()` 按版本分派 |
| 可信 Persona 上下文 | 无 | 新增 `createTrustedSession()` 工厂与运行时 brand；`MemoryServiceOptions.trustedSession` |
| 写入前验证 Workspace/Registry | 1a-7.2 解析与一致性检查 | 工厂逐项校验 workspace、registry hash、active persona、main |
| 无上下文不得写卡 | 1a-6 默认写 v1 | `create()` 无 trusted session 抛 `SecurityError`；不降级 v1 |
| v2 Persona 不可变 | 无 | 状态更新只改 status，保留 schema/persona；通用输入无 persona 字段 |
| 读取/列表/搜索/视图保留来源 | v1/legacy 投影 | `MemoryView.personaId`、`IndexEntry.personaId`、index freshness 比较 |
| Backup v2 真实统计 | `v2_count: 0` | Creator 按 `schemaVersion` 统计 v2，`memory_count` 含 v2 |
| Export v2 处理 v2 | 1a-7.3 已支持 | 复用同一 `parseStoredCard()`，集成测试覆盖 |
| v1 维护例外 | CLI 直接写 v1 | CLI 必须 `--legacy-maintenance` + 真实 TTY + 根锁；测试用隔离 seam |

## 二、实现内容

### 2.1 类型、解析与序列化

- `V2Meta` 正式纳入 `StoredMeta`；
- `parseStoredCard()` 成为生产读取入口：Legacy 无版本、v1=`"1"`、v2=`"2"`，其他版本拒绝；
- v2 严格拒绝未知字段、重复 key、缺 `persona_id`、非法 Persona ID；
- `serializeV2()` 写 v1 全部字段 + `persona_id`，非法 Persona 拒绝；
- `serializeMemory()` 按 `schemaVersion` 分派，v1/Legacy serializer 原样保留。

### 2.2 可信 Persona 上下文与底层写入授权

- `createTrustedSession({ root, agentId, personaId, sessionId })` 读取真实 Workspace/Registry 后签发；
- 校验：Workspace 合法、Registry 条目存在、workspace SHA-256 一致、Agent 一致、`main` active、目标 Persona 存在且 active；
- 返回对象带不可伪造的运行时 brand；`MemoryService` 拒绝普通对象冒充；
- `session_id` 只存内存，不写入卡片/Workspace/Backup/Export；
- `MemoryService.create()` 无 trusted session 直接 `SecurityError`，不写 v1、不伪造 `main`；
- `LocalMemoryStore.write()` / `remove()` 需要模块内部运行时 capability；公开的 `store` 无法绕过服务层直接写任何 schema 版本的卡；
- capability 由符号校验，伪造普通对象无效；`src/index.ts` 不导出 capability 签发函数。

### 2.3 写入、状态更新与根锁

- 新卡在可信上下文下写 `schema_version: "2"` + `persona_id`；
- `archive()` / `unarchive()`：v2 必须携带有效 trusted session；v1 可用 trusted session 或显式本地维护；Legacy 只读；
- `writeCardStatus()` 保留原 `schema_version` 与 `persona_id`，只改 status；
- 通用 `CreateMemoryInput` 不接受 `personaId`（测试中传入会被忽略，来源只取 trusted session）；
- 生产写操作（create / archive / unarchive / remove / init）要求调用方传入有效的根级 `AgentLock`，并调用 `lock.assertHeldFor(root)`；
- 锁缺失、属于其他 root、已释放或锁文件身份变化时，在写文件前抛 `LockError`；CLI 复用外层已持有的同一锁句柄；
- 读取操作不要求写锁；测试夹具用隔离的 skip-lock seam，生产 API 不暴露该 seam。

### 2.4 读取、索引、搜索、视图

- `MemoryRecord.meta` 对 v2 保留 `schemaVersion: 2` / `personaId`；
- `MemoryView` 增加 `personaId`，v2 的 `schemaVersion` 为 2；
- `IndexEntry` 增加 `personaId`，index freshness 比较该字段；
- `SearchHit` 通过 index entry 返回 `personaId`；
- Legacy/v1 不补 `personaId`。

### 2.5 Backup / Export

- Backup v2 Creator 按真实卡片 `schemaVersion` 统计 `legacy_count` / `v1_count` / `v2_count`，`memory_count` 为三者之和；
- Backup v2 Verifier 现在按归档卡片真实 front matter 复核 legacy/v1/v2 计数，篡改 `v2_count` 会被拒绝；workspace/registry 校验继续生效；
- Export v2 复用 `parseStoredCard()`，服务创建的 v2 卡可正常导出并验证；
- Export v1 历史分支不变。

### 2.6 CLI

- 普通 `write` 无 trusted session → `SECURITY`，不落盘；
- v1 维护路径：`--legacy-maintenance`，要求真实 TTY；CLI 已在命令入口持有根级 `AgentLock`；
- `archive` / `unarchive` 同理；`--legacy-maintenance` 不能作为伪造 Persona 的手段；
- CLI 不提供 `--persona-id`。

## 三、测试

新增 `tests/schema-v2.test.ts`（13 条）：

`v2_create_writes_schema_v2_and_persona`、`v2_create_requires_trusted_session`、`v2_create_rejects_disabled_persona`、`v2_archive_preserves_persona_and_schema`、`v2_status_update_requires_trusted_session`、`v1_update_with_trusted_session_stays_v1`、`v2_serializer_roundtrips_persona`、`v2_parser_rejects_unknown_field_and_missing_persona`、`backup_counts_v2_cards`、`v2_export_includes_persona_and_count`、`cli_write_without_legacy_maintenance_is_rejected`、`plain_object_session_is_not_trusted`、`backup_verifier_rejects_tampered_v2_count`。

新增 `tests/write-authorization.test.ts`（20 条）：`public_local_store_cannot_write_v2_without_authorization`、`public_memory_service_store_cannot_bypass_trusted_session`、`unauthorized_store_write_rejects_all_schema_versions`、`memory_service_create_requires_root_lock`、`memory_service_status_update_requires_root_lock`、`memory_service_rejects_lock_for_other_root`、`memory_service_rejects_released_or_replaced_lock`、`memory_service_writes_with_valid_root_lock`、`v1_maintenance_write_also_requires_root_lock`、`assert_held_rejects_same_inode_different_nonce`、`release_preserves_same_inode_replacement_lock`、`memory_service_rejects_replaced_lock_even_if_inode_reused`、`public_api_cannot_retrieve_store_write_capability`、`deep_internal_writer_is_not_a_supported_package_entry`、`production_api_does_not_expose_test_skip_write_lock`、`legacy_maintenance_cannot_bypass_tty_and_root_lock`、`authorized_memory_service_still_writes_v2`、`public_api_does_not_export_ensure_index`、`public_api_does_not_export_rebuild_index`、`public_api_does_not_export_persisting_search_store`。

原有 v1/Legacy、Backup v2、Export v2、Workspace/Registry 回归继续通过。单进程入口与标准 `node --test` 现在都是 402 项；测试辅助文件移出自动发现目录。

### 实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 402 / pass 393 / fail 0 / skipped 9
```

## 四、已知限制

1. 没有完整 Adapter / Session Binding 持久化；`createTrustedSession()` 是最小宿主注入边界，调用方必须自行保证 `session_id` 来自真实会话。
2. 不做人格切换、跨窗口调度、多模型接入。
3. 不自动迁移 Legacy/v1；旧卡保持原版本与无 Persona 语义。
4. v2 历史卡的 `persona_id` 不可修改；只允许 status 更新。
5. 不做 Restore/Import、身份分化、跨 Agent 同步。
6. CLI 只保留显式 v1 维护路径；没有可信绑定时不创建 v2。

## 五、变更文件

```text
src/core/memory-types.ts        V2Meta 纳入 StoredMeta；IndexEntry.personaId
src/core/meta.ts                isV2 / personaIdOf；Legacy/v1/v2 统一访问器
src/core/trusted-session.ts     新增可信上下文工厂与 brand
src/core/memory-service.ts      trusted session、v2 创建、状态更新授权
src/storage/frontmatter.ts      parseMemory 统一入口、serializeV2、v2 分派
src/storage/scan.ts             parseStoredCard
src/storage/local-store.ts      parseStoredCard
src/storage/card-update.ts      v2 状态更新保留 persona
src/core/memory-view.ts         v2 视图保留 personaId
src/indexing/indexer.ts         IndexEntry.personaId + freshness
src/backup/create.ts            v2_count / memory_count
src/cli.ts                      --legacy-maintenance + TTY
src/index.ts                    导出 isV2/personaIdOf/createTrustedSession/V2Meta
tests/schema-v2.test.ts         新增 13 条
support/service-fixture.ts     测试用 v1 维护 / skip-lock seam
src/storage/write-authorization.ts  Store 写入 capability
tests/*.test.ts                 既有服务改由 testService 构造
scripts/run-tests.ts            注册新测试
```

## 六、复审定向修复（v1.1）

### P0：底层 Store 写入 capability

`LocalMemoryStore.write(meta, body, capability)` 与 `remove(id, capability)` 现在要求运行时 capability；没有 capability、或传入伪造对象，都在触碰文件前抛 `SecurityError`。capability 只由 `src/storage/write-authorization.ts` 内部签发，`MemoryService` 的授权写入路径调用；`src/index.ts` 不导出签发函数。公开的 `MemoryService.store` 仍可用于读取/诊断，但不能直接写卡。

### P1：MemoryService 根锁契约

`MemoryServiceOptions.lock` 接收 CLI/宿主已获取的 `AgentLock`；`create` / `archive` / `unarchive` / `remove` / `init` 在恢复、扫描或写文件之前调用 `assertHeldFor(root)`。锁缺失、属于其他 root、已释放或锁文件被替换时 fail-closed。CLI 将外层同一锁句柄传入服务，不重复获取；读取路径不受影响。

### P1：统一测试入口

测试辅助文件从 `tests/helpers/` / `test-support/` 移到 `support/service-fixture.ts`，避免 `node --test` 把它当作空测试文件；`tty-cli.mjs` 同步移入 `support/`。单进程入口 `scripts/run-tests.ts` 与标准 `node --test` 现在覆盖同一集合，均为 402 项。

### 复审修正后实测

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 402 / pass 393 / fail 0 / skipped 9
node --test                      tests 402 / pass 393 / fail 0 / skipped 9
```

## 七、第二轮复审定向修复（v1.2）

### P0-1：公共写入边界

- `package.json` 增加 `exports: { ".": "./src/index.ts" }`；深层 `src/storage/...` 不是受支持的包入口。
- Store capability 绑定到具体 store / root / agent，不再是全局通用令牌；`LocalMemoryStore.write/remove` 对 capability、store、root、agent 四者同时校验。
- `src/index.ts` 不导出 capability 签发器；`TEST_SKIP_WRITE_LOCK` 已从生产源码移除。
- 测试写夹具改为每次写操作获取真实 `AgentLock`，不再有跳过锁的生产/测试开关。
- `LEGACY_MAINTENANCE` 仍仅由受控 CLI 本地维护路径和隔离测试夹具使用；不能绕过 TTY 或根锁。

### P0-2：锁 nonce 与 inode 重用

- `assertHeldFor()` 在 dev/ino 之外重新读取锁文件并比对原锁 nonce；同 inode、不同 nonce 的替换锁被拒绝。
- `release()` 只在当前锁仍带原 nonce 时删除；旧句柄不会删除同 inode 的新锁。
- 读取前后均核对文件身份，避免替换竞态。

### P1-3：恢复与索引持久化

- `recoverDeletions()` / `reindex()` 必须持根锁；`read/list/readView/listViews/contextForModel` 遇到 pending deletion 但没有锁时抛 `RecoveryIncompleteError`，不静默恢复或删除 quarantine。
- `search()` 无锁时只构建临时索引，不写 `index.json`；持锁时才持久化重建。
- `ensureIndex()` / `rebuildIndex()` 不再从公共 `src/index.ts` 导出；`reindex()` 是需要锁的受支持写入入口。

### 第二轮修正后实测

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 402 / pass 393 / fail 0 / skipped 9
node --test                      tests 402 / pass 393 / fail 0 / skipped 9
```

Windows 11 / Node 24.21.0：9 个跳过项仍为平台能力（符号链接/硬链接/POSIX 权限等）。
Linux 独立运行由复审环境执行；本机无 WSL，未在本轮自行声称 Linux 结果。

## 八、第三轮复审定向修复（v1.3）

- `src/index.ts` 公共入口移除 `ensureIndex`、`rebuildIndex`、`searchStore`；这些函数仍在内部模块，供 `MemoryService` 使用。
- 对外持久化重建入口只保留 `MemoryService.reindex()`，强制根级 `AgentLock`。
- 对外搜索入口只保留 `MemoryService.search()`：无锁只用临时索引，持锁才刷新 `index.json`。
- 纯读取的 `loadIndex`、`indexIsFresh`、`searchIndex`、`summarizeIndex` 保留。

新增测试：`public_api_does_not_export_ensure_index`、`public_api_does_not_export_rebuild_index`、`public_api_does_not_export_persisting_search_store`、`public_search_without_lock_does_not_persist_index`、`memory_service_reindex_with_valid_root_lock_persists_index`。

### 第三轮修正后实测

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 402 / pass 393 / fail 0 / skipped 9
node --test                      tests 402 / pass 393 / fail 0 / skipped 9
```