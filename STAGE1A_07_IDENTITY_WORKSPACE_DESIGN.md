# Stage 1a-7 设计 v1.3（已冻结）：Agent Identity & Persona Workspace

> 身份语义修订（2026-11-27）：本文档中与“不同 AI 个体可共用 `agent_id`”相关的旧表述，已被 `docs/adr/ADR-AGENT-IDENTITY-003.md` 与 v1.0 计划 §3.3 修订。实现约束仍有效，但不得推导出跨 AI 个体共享身份。

- **版本**：v1.3（2026-11-10，第三轮复审修订：删除 v1 降级旁路、Export 顺序、Registry 完整性、判定语义）
- **状态**：已冻结（Accepted）；1a-7.1 起按本设计实现，不再修改架构
- **替代**：v0.3 的"分支 / 分化"设计（整体延期，见 ADR-002 附录 A）
- **一句话**：一个 Agent、一个主人格、多个子人格；人格只是同一身份的行为面向，不是新 Agent。

---

## 一、最终模型

| 概念 | 标识 | 生命周期 | 说明 |
| --- | --- | --- | --- |
| Agent | `agent_id` | 长期 | 身份与记忆主体 |
| 主人格 | `main_persona_id` | 随 Agent | 基础人格、核心原则、默认行为 |
| 子人格 | `persona_id` | 随配置创建/停用 | 同一 Agent 的行为面向 |
| 会话 | `session_id` | 随会话 | 运行窗口；宿主绑定到 Agent + Persona |

- `persona_id` ≠ `agent_id`；`session_id` ≠ `persona_id`；
- 普通子人格创建**不产生**新 Agent、Workspace、记忆库；
- 只有未来显式身份分化才产生新 `agent_id`，本阶段不实现。

---

## 二、Workspace 结构

```text
<root>/
  workspace-registry.json         # 根级：已初始化 Agent 与 workspace 摘要
  agents/<agent_id>/
    workspace.json                # 身份 + 人格注册表
    identity.md
    current.md
    memories/
    quarantine/
    deletion-journal.json
    index.json
```

### 2.1 `workspace.json` 格式（v1）

```json
{
  "format": "agentmemory-workspace",
  "format_version": 1,
  "agent_id": "fenix",
  "display_name": "Fenix",
  "created_at": "2026-11-09T00:00:00.000Z",
  "template_version": 1,
  "main_persona_id": "main",
  "personas": [
    {
      "persona_id": "main",
      "display_name": "Fenix",
      "status": "active",
      "created_at": "2026-11-09T00:00:00.000Z",
      "config_ref": "host:default"
    }
  ]
}
```

| 字段 | 类型 | 必填 | 约束 |
| --- | --- | --- | --- |
| `format` | string | 是 | 固定 `"agentmemory-workspace"` |
| `format_version` | integer | 是 | 必须为 `1`；未知版本拒绝 |
| `agent_id` | string | 是 | 现有 `AGENT_ID_RE`；与目录名一致 |
| `display_name` | string | 是 | 1–128 个 Unicode 码点；禁止控制字符 |
| `created_at` | string | 是 | 规范 UTC，`YYYY-MM-DDTHH:MM:SS.sssZ` |
| `template_version` | integer | 是 | 1–1,000,000 |
| `main_persona_id` | string | 是 | 必须存在于 `personas[]` |
| `personas` | array | 是 | 1–64 项；`persona_id` 唯一 |
| `personas[].persona_id` | string | 是 | `/^[a-z0-9][a-z0-9_-]{0,31}$/`；`main` 仅用于主人格 |
| `personas[].display_name` | string | 是 | 1–64 码点；禁止控制字符 |
| `personas[].status` | enum | 是 | `active` / `disabled` |
| `personas[].created_at` | string | 是 | 规范 UTC |
| `personas[].config_ref` | string | 否 | `^host:[a-z0-9][a-z0-9_-]{0,63}(?:/[a-z0-9][a-z0-9_-]{0,63}){0,3}$`；禁止 `..`、绝对路径、反斜杠、NUL；核心只作不透明字符串，不读取 |

文件级约束：

- 普通文件、非符号链接、`nlink === 1`；
- UTF-8（非法字节拒绝），无 BOM；JSON 解析拒绝重复 key、尾随内容；
- 未列出的字段一律拒绝（workspace schema v1，fail-closed）；
- 文件 ≤ 64 KiB；
- 写入由管理命令/宿主在根锁下完成，临时文件 + rename。

### 2.2 `workspace-registry.json`（根级）

```json
{
  "format": "agentmemory-workspace-registry",
  "format_version": 1,
  "updated_at": "2026-11-09T00:00:00.000Z",
  "agents": {
    "fenix": {
      "workspace_sha256": "…64 hex…",
      "initialized_at": "2026-11-09T00:00:00.000Z",
      "template_version": 1
    }
  }
}
```

- 用途：区分"当前没有该 Agent 的注册记录"与"workspace 丢失/被替换"；它不证明历史状态；
- ≤ 256 KiB；重复 key、未知字段、非法 agent id、非法 hash 一律拒绝；
- 主人格固定为 `main`，`main_persona_id` 必须等于 `"main"`，且对应条目不得 `disabled`；
- 与 `workspace.json` 在同一个根锁下更新；顺序：先写 workspace，再更新 registry；任何中间态在判定表中 fail-closed；
- **完整性关系**（Backup Verifier 必须校验）：`registry.agents` 与"已初始化 Agent 的 workspace"**一一对应**——不得有 workspace 而无条目，也不得有条目而无 workspace；`initialized` 的 Agent 必须同时具备 workspace 文件与 registry 条目；
- **保证范围**：registry 能发现 workspace 单独缺失、哈希不符、未登记 workspace 等本地不一致；两类情况它无法发现：① registry 与所有 workspace 同时丢失；② **某个 Agent 的 workspace 与其 registry 条目被一起删除**（根级 registry 仍存在）。这两种情况剩余文件都无法证明该 Agent 的历史。它是本地一致性检测，不是不可篡改的身份账本；不引入外部注册系统；
- 迁移/初始化可重复执行：已登记且 hash 一致 → no-op；hash 不一致 → 报错，不覆盖。

### 2.3 叙述文件

- `identity.md`：宿主生成中性骨架；不预填人格/关系/经历/承诺；Agent 后续自述；
- `current.md`：空白起步；会话上下文不自动写入；
- 二者不参与身份判定。

---

## 三、身份创建与识别

### 3.1 新 Agent

- 仅由可信宿主/用户的显式管理操作创建；
- 生成 `memories/`、中性 `identity.md`、空白 `current.md`、`workspace.json`（`main` 主人格）、registry 条目；
- 不预设人格行为文本，不伪造经历/关系/承诺；
- 零记忆 Agent 合法。

### 3.2 身份识别

- 目录名 + `workspace.json.agent_id` + registry 三重校验；
- 模型、客户端、设备、模型版本、会话、人格均不参与 `agent_id` 推导；
- 不经可信绑定的会话不得声明或继承身份。

### 3.3 Legacy / 异常判定（不能只看文件缺失）

| registry | workspace | 状态 | 行为 |
| --- | --- | --- | --- |
| 无条目 | 无文件 | `uninitialized` | **当前没有发现该 Agent 的注册记录**，只是未初始化候选；可读记忆，人格相关操作拒绝；Backup v2 如实标记；**不得据此断言该 Agent 历史上从未初始化** |
| 无条目 | 有文件 | `unregistered_workspace` | 异常；fail-closed；需显式 adopt |
| 有条目 | 无文件 | `missing_workspace` | 异常；**不得当 Legacy**；Backup 中止 |
| 有条目 | hash 不符 | `corrupt_workspace` | 异常；Backup 中止 |
| registry 缺失 | 任一 Agent 有 workspace | `registry_absent_with_workspace` | 异常；fail-closed |
| registry 缺失 | 所有 Agent 无 workspace | `pre_workspace_root` | 合法过渡态；按未初始化处理 |

任何异常状态都不得自动重建 workspace、改写 registry 或静默降级为 Legacy。

---

## 四、主人格、子人格与可信来源

### 4.1 主人格

- 新 Agent 必须有且仅有一个主人格 `main`，且 `status` 必须为 `active`，不得停用；
- 主人格代表基础人格、核心原则与默认行为；
- 配置可调风格，不能改写身份资料、历史事实或既有记忆来源。

### 4.2 子人格

- 由用户/Agent 提议，可信宿主或本地管理命令创建；
- 创建只向 `personas[]` 追加记录 + 分配 `persona_id`；
- 不建目录、不建 Workspace、不复制记忆、不执行分化；
- 停用（`status: disabled`）不删除历史记忆，只阻止新会话绑定。

### 4.3 可信 Persona 来源

| 来源 | 能做什么 | 不能做什么 |
| --- | --- | --- |
| 可信宿主 Session | 注入 `{agent_id, persona_id, session_id}`；写 v2 卡 | 不能伪造用户授权；不能超出绑定 |
| 本地管理命令（TTY + 根锁） | `agent init/migrate`、`persona create/disable` | 不能替模型伪造会话绑定 |
| 模型请求 | 只能提议 | 不得携带/覆盖 `agent_id`、`persona_id` |

- 写卡 API 从执行上下文取 `persona_id`；**无可信上下文时不得写任何版本的记忆卡**；v1 写入只保留给明确授权的旧版兼容或本地维护路径，不能成为未绑定模型会话的旁路；
- `agent_id` 始终由宿主绑定或管理命令给出，不从请求体推断。

### 4.4 `persona_id` 的语义

- **记录者/产生者**：该卡由哪个人格产生或提交；
- **不是亲历者**：亲历/学习/推断由 `origin` 表达；
- **不是确认者**：确认关系由 `sourceRefs`、`classifiedBy` 等表达；
- **写入后不可变**：纠错必须新建卡片 + `supersedes`，不得编辑历史归属；
- 磁盘 `persona_id` 与 API/Export 的 `personaId` 一对一映射，不重命名、不丢失；
- v2 卡的 `persona_id` 必须存在于对应 Agent 的 `workspace.json`；新写入只能使用 `active` 人格，历史卡可引用已停用（`disabled`）人格；
- 不同人格不能把对方经历伪装成自己的亲历。

---

## 五、记忆卡 schema v2

### 5.1 为什么必须升版本

现有 v1 parser 只认识固定字段，未知 front matter 会被忽略；serializer 只写已知字段。把 `persona_id` 塞进 v1 会在任何重写（archive/update）时被删除，**不能安全往返**。因此人格来源必须走显式 schema 版本。

### 5.2 v2 定义

- `schema_version: "2"`；
- 字段 = v1 全部字段 + `persona_id`（snake_case，必填，格式同 persona 正则）；
- parser：
  - 无 `schema_version` → legacy（不变）；
  - `"1"` → v1（不变）；
  - `"2"` → v2；缺 `persona_id`、未知字段、重复 key → 拒绝；
  - 其他版本 → 拒绝；
- serializer：v2 写 `persona_id`；v1 永远不写；v1 更新保持 v1，不静默加字段；
- 更新规则：v2 卡的 `persona_id` 不可修改；修改请求必须拒绝；
- 创建规则：**只有携带可信 persona 上下文才写卡，且只写 v2**；没有可信上下文一律拒绝写入——不写 v2，**也不降级写 v1**；
- v1 写入路径只保留给两种情形：① 明确授权的本地兼容维护操作（TTY + 根锁）；② 可信 Session 更新**既有的 v1 卡**（保持 v1，不自动补 `persona_id`）。二者都不得成为未绑定模型会话的旁路；
- Export JSONL：v2 卡 `record_format: "v2"`，`meta` 含 `personaId`；v1 卡仍为 `"v1"`；legacy 仍为 `"legacy"`。

### 5.3 计数

| 字段 | 含义 |
| --- | --- |
| `legacy_count` | 无 `schema_version` 的卡 |
| `v1_count` | `schema_version: "1"` |
| `v2_count` | `schema_version: "2"` |
| `memory_count` | `legacy_count + v1_count + v2_count` |

- Backup v2 / Export v2 manifest 增加 `v2_count`；
- 零记忆 Agent 三项均为 0；
- v1 Creator 遇到未知 `schema_version` 必须 fail-closed，不得计入 legacy。

---

## 六、会话绑定

- 宿主维护 `session_id -> {agent_id, persona_id}`；
- 绑定是运行时状态，不写入记忆根，不进入 Backup/Export；
- 未绑定会话不得读写 Agent 记忆；
- 模型不能通过提示词、工具参数或自我声明指定/覆盖绑定；
- 会话结束绑定失效，不自动长期化。

### 6.1 人格切换

- 是否允许同会话切换由宿主决定；1a-7 只冻结约束；
- 切换不改变 `agent_id`；不改变既有卡片 `persona_id`；不把旧上下文伪装成新人格经历；
- 若允许切换，宿主必须显式记录切换点或新建会话。

---

## 七、记忆归属与来源

- 记忆所有者始终是 `agent_id`；
- v2 卡记录 `persona_id`（记录者）；
- 无 `persona_id` 的旧卡来源未知，不自动归 main；
- 读取/搜索/导出保留 `persona_id`；
- 不同人格共享记忆，但不得伪装亲历；
- 会话临时上下文不自动成为长期记忆。

---

## 八、并发写入约束

- 根级单写者锁继续有效；多会话写串行；
- 读取可并行；写入前校验目标卡存在性与身份，冲突报错；
- 不实现多写者合并、broker 或自动冲突解决；
- 并发冲突不得静默覆盖。

---

## 九、旧数据与备份兼容

- 无 workspace 且 registry 无条目 → `uninitialized`（**未初始化候选**：只表示当前没有注册记录），不推断主人格，也不断言历史上从未初始化；
- 迁移显式执行；**允许按单个 Agent 增量迁移**：其余 Agent 继续停留在 `pre_workspace_root` / `uninitialized` 都是合法状态，不要求一次性全量迁移；
- 迁移不覆盖 `identity.md` / `current.md` / `memories`；不修改旧卡；
- Backup v2 增加 `workspace.json`、`workspace-registry.json`、`v2_count`；
- Backup v1 归档继续可验证；
- Export v2 增加 v2 记录与 counts；Export v1 继续可验证；
- 详细契约见 `STAGE1A_07_BACKUP_V2_COMPAT.md`。

---

## 十、实施顺序（复审要求）

1. **1a-7.1 Backup v2 Creator/Verifier**：支持 `workspace.json`、registry、v2 counts；v1 归档仍 valid；此时**不写** workspace；
2. **1a-7.2 Workspace 初始化/迁移 + registry**：写 workspace、registry；旧 Creator 已能识别并 fail-closed；
3. **1a-7.3 Export v2 Creator/Verifier**：JSONL 支持 `v2` 记录与三计数；v1 Export 仍可验证；
4. **1a-7.4 完整 schema v2 读写支持并启用 v2 卡片写入**：此时 Backup 与 Export 都已能识别 v2 卡；
5. **1a-7.5 CLI 只读**：`agent list/status`、`persona list`；
6. **1a-7.6 回归与过渡测试**。

顺序约束：

- 不允许先写 workspace/卡片、后补 Backup v2；否则中间版本无法创建备份；
- **v2 parser/serializer 可以提前写**，但在 Backup v2 与 Export v2 都支持之前，生产环境**禁止启用 v2 卡片写入**（否则旧 Creator/Exporter 会把 v2 卡误判或漏计）；
- Export v2 必须早于 v2 卡片写入启用，不得与卡片 v2 合并为同一步交付。

---

## 十一、当前实现 / 预留 / 不做

| 类别 | 内容 |
| --- | --- |
| 实现 | workspace/registry 读写、初始化/迁移、persona 注册表、卡片 v2、Backup v2、Export v2、只读 CLI |
| 预留 | persona 创建/停用命令、Session 绑定接口、宿主注入 |
| 不做 | 身份分化、fork、物理复制、三方确认、崩溃恢复、跨 Agent 同步、persona 调度器、per-persona 权限、多设备同步 |

---

## 十二、已定与待定

**已定**（本轮冻结）：

- `pre_workspace_root` 允许长期作为过渡态存在；**不强制一次性迁移全部旧 Agent**，支持按单个 Agent 增量初始化（显式命令 + 根锁）。

**待定**：

1. 同会话人格切换是否允许（其余格式与判定规则已由 ADR 冻结）。
