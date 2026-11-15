# Stage 1a-7.5 交付：CLI 只读接口

- **版本**：v1.1（2026-11-15，复审定向修复）
- **依据**：`AgentMemory_STAGE1A_07_05_Coding_Taskbook.md`、冻结 Workspace/Registry 设计
- **范围**：`agent list`、`agent status`、`persona list` 及参数/只读安全测试
- **未做**：Persona 写命令、Session Binding、Adapter、恢复/索引写入、身份分化

## 一、实现

新增纯只读 inspection 模块 `src/workspace/inspect.ts`：

- 复用 `parseWorkspace()` / `parseWorkspaceRegistry()`、`ensureSafeSubdir()`、`readFileVerified()`、`fileIdentity()`；
- 枚举 `agents/` 与 Registry 条目的并集，按 Agent ID 稳定排序；
- 逐项分类冻结的 `WorkspaceState`，包括 `unregistered_workspace`、`missing_workspace`、`corrupt_workspace`、`registry_absent_with_workspace`、`pre_workspace_root`；
- 读取前后核对文件 dev/ino，检测并发替换；
- 不调用任何 init/migrate/recovery/index 写入函数。

CLI：

- `agent list [--root] [--json]`
- `agent status --agent <id> [--root] [--json]`
- `persona list --agent <id> [--root] [--json]`
- `agent` 严格子命令扩展为 `list/status/init/migrate`，其中只有 init/migrate 走 TTY + AgentLock；
- `persona` 严格子命令 `list/create/disable`；`create/disable` 明确 `not implemented in 1a-7`；
- 三个只读命令加入 `LOCK_EXEMPT`，不获取锁、不要求 TTY；
- `agent list` 不允许 `--agent`；`status`/`persona list` 必须且只能给一个 `--agent`；
- JSON/人类可读输出结构见 `docs/CLI_READONLY.md`。

## 二、只读安全

成功、空结果、错误路径统一验证零写入：

- 不创建 root、`agents/`、`.lock`、`index.json`、workspace/registry；
- 不移动/删除记忆卡或 quarantine；
- 不触发删除恢复；
- 不重建持久索引。

`agent list` 对 Agent 目录或 Registry 中的异常项逐项显示诊断；不静默跳过。非法 Registry/Workspace JSON、重复 key、未知字段、hash/template 不匹配按完整性错误或 `corrupt_workspace` 报告，不自动修复。

## 三、测试

新增 `tests/cli-readonly.test.ts`（25 条），覆盖：

- `agent list`：initialized + uninitialized、missing + unregistered、pre_workspace_root、registry_absent_with_workspace、corrupt hash、root/agents 不存在不创建、稳定排序、JSON；
- `agent status`：initialized、uninitialized 说明、pre、unregistered、missing、corrupt（非法 JSON/重复 key/hash/template）、registry absent、root absent、非法 Registry 重复 key、非法 Agent ID/未知参数；
- `persona list`：main、active 子 Persona、disabled、config_ref 不透明、无 Workspace/未登记/损坏拒绝、重复/非法 Persona 拒绝；
- `persona create/disable` 明确未实现且无副作用；
- 参数严格性：`agent list --agent`、缺 `--agent`、重复 flag、未知 flag；
- 零写入快照：成功/失败前后 root 文件集合、字节和 SHA-256 全部相同；
- 符号链接 Agent 目录拒绝。

### 实测（Windows 11 / Node 24.21.0 / pnpm 11.28.5 / TS 5.9.3）

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 427 / pass 418 / fail 0 / skipped 9
node --test                      tests 427 / pass 418 / fail 0 / skipped 9
```

跳过项为 Windows 平台无法执行的符号链接/硬链接/POSIX 权限语义；符号链接 Agent 目录用例在本机实际执行通过。

## 四、已知限制

1. 只读结果不是跨多个文件的原子快照；检测到关键文件 dev/ino 变化时拒绝报告正常。
2. `agent list` 对被链接/非法 Agent 目录整体报错，不逐项猜测。
3. 不提供 Persona create/disable、Session Binding 或 Adapter。
4. 不自动迁移 Legacy/v1，不自动修复 Registry/Workspace。
5. Linux 独立复跑由复审环境完成；本机无 WSL，不伪报 Linux 结果。

## 五、变更文件

```text
src/workspace/inspect.ts       纯只读 Workspace/Registry inspection
src/cli.ts                     agent list/status、persona list、严格参数与帮助
tests/cli-readonly.test.ts     新增 25 条
scripts/run-tests.ts           注册新测试
docs/CLI_READONLY.md           输出与只读契约文档
```

## 六、复审定向修复（v1.1）

### P1：`rootState` 必须来自根级整体状态

`inspectAgent()` 不再用目标 Agent 的 `workspacePresent` 推断根状态；它复用 `inspectRoot()` 的纯只读全根扫描计算 `rootState`，目标 Agent 状态仍由 `inspectOne()` 独立计算。

修复后的边界：

- Registry 缺失、其他 Agent 有 Workspace、目标 Agent 不存在/无 Workspace → root `registry_absent_with_workspace`，目标 `uninitialized`；
- Registry 缺失、全根无 Workspace → root `pre_workspace_root`，目标按自身状态为 `uninitialized`；
- 目标 Agent 自己有 Workspace 且 Registry 缺失 → root 与目标都为 `registry_absent_with_workspace`；
- root 不存在 → `root_absent`；Registry 存在 → `initialized`；
- 全根扫描遇到非法目录/符号链接仍 fail-closed。

新增测试：`agent_status_root_state_is_independent_of_target_agent`、`agent_status_pre_workspace_root_with_target_candidate`、`agent_status_root_state_fix_is_zero_write`；既有 pre/registry-absent 测试同步改为目标 `uninitialized`。

### 修正后实测

```
pnpm install --frozen-lockfile   exit=0
pnpm typecheck                   exit=0
pnpm test                        tests 427 / pass 418 / fail 0 / skipped 9
node --test                      tests 427 / pass 418 / fail 0 / skipped 9
```
