# Stage 1a-7 设计草案：Agent Identity & Workspace（分支与分化）

- **版本**：v0.1（2026-11-07）
- **状态**：设计评审用，**不修改业务代码**
- **依据**：`AgentMemory 身份连续性补充讨论稿`、`ADR-AGENT-IDENTITY-001`、`ADR-AGENT-IDENTITY-002`、已验收的 1a-6 代码
- **结论先行**：三层模型（Agent / Branch / Run）方向正确，但必须做三处收窄——**分支不落成 Agent 目录、`run_id` 不写进记忆、`parent_agent_id` 改为 `shared_origin`**。1a-7 只冻结身份与 Workspace 模型，不实现分支运行时和自动分化。

---

## 一、独立评价

### 赞成

1. **把"分支"和"新 Agent"分开**：多线程调度不应触发身份注册，这是全文最重要的一条。
2. **区分 Agent / Branch / Run 三层**：符合已有 ADR 的身份与运行载体分离原则。
3. **分化需要显式事件**：复制 Workspace ≠ 建立新个体；分化应是可审计、可追溯、不可静默发生的操作。
4. **共同起源而非主从**："亲生姐妹"的类比比 `parent_agent_id` 更准确。
5. **记忆保留来源**：主 Agent 未亲历的事情不得写成主 Agent 亲历，与现有 `origin` 字段的语义一致。

### 需要收窄或纠正

| 讨论稿表述 | 问题 | 建议 |
| --- | --- | --- |
| `branch_id` 作为可选持久标识 | 如果允许"分支记忆独立存储"，最自然的实现是 `agents/<branch_id>/`，而这会破坏 Backup/Export 的"一个 Agent = 一个目录"契约 | 1a-7 中 `branch_id` **只是记忆来源标签**，不产生新目录；分支记忆独立存储留给后续阶段重新设计 |
| `run_id` 出现在记忆模型表 | 每次运行写进长期记忆会把执行细节污染成身份数据 | `run_id` 仅用于日志/审计，**不进入 `meta`** |
| `memory_scope`（Agent/Branch/Run 三层记忆） | 与现有根级策略、单写者锁、Backup 枚举冲突；当前没有任何机制承载 Run 级记忆 | 先用"Agent 级记忆 + 可选 `origin_branch_id` 标签"表达；**不引入独立记忆库** |
| `parent_agent_id` | 暗示永久主从、所有权、可写共享 | 改用 `fork_event_id` / `shared_origin`，两边对称记录同一事件 |
| 分支可以有不同的"性格表现" | 性格配置容易被误读为身份差异 | 人格/风格属于运行配置（`persona_ref`），不写入身份元数据，也不参与身份判定 |
| 分化由谁发起未定 | 模型自触发会变成权限漏洞 | 必须由可信宿主/用户确认；模型只能**提议**，不能执行 |

---

## 二、与当前代码/格式/ADR 的冲突清单（源码证据）

### C1：分支不能存成 Agent 目录

- 当前布局：`<root>/agents/<agent_id>/{memories,identity.md,current.md,index.json,deletion-journal.json,quarantine}`（`src/core/paths.ts:36-60`）；
- Backup 枚举根下 `agents/` 的每个子目录并 `assertAgentId()`，再按 Agent 逐一打包（`src/backup/create.ts:239` 起；根 allowlist `:60`）；
- Export 以 `source_agent_id` 为边界（`src/backup/verify.ts:53`）；
- 如果分支落成 `agents/<branch_id>/`，Backup 会把它当独立 Agent，Export 会把它当另一个 Agent，直接破坏 1a-6 契约。
- **结论**：分支必须是 Agent 内部的概念，不得成为 `agents/` 的兄弟目录。

### C2：任何新的 Agent 级文件都会触发 Backup 格式升级

- Agent 目录 allowlist 目前固定为 `memories/quarantine/deletion-journal.json/index.json/identity.md/current.md`（`src/backup/create.ts:61-68`），未知条目 fail-closed；
- 新增 `workspace.json`、`forks/<event>.json` 等文件 → Backup v1 会拒绝整个根；
- 根级新增 registry 目录同样会被根 allowlist 拒绝（`:60`）。
- **结论**：1a-7 实现时必须把 Backup/Export 升到 **format_version 2**，显式 allowlist 新文件并更新 verifier；不能靠"忽略未知文件"兼容。

### C3：分支级权限与当前策略模型冲突

- 策略是根级单文件 `policy/policy.json`（`src/core/paths.ts:57`），没有 per-agent / per-branch 授权；
- 不同分支不同权限在 1a-7 不可实现；
- **结论**：分支继承 Agent 权限，不能提升；per-branch ACL 留到策略模型升级阶段。

### C4：并发分支与单写者锁冲突

- 根级 `AgentLock` 是单写者锁（`src/core/lock.ts`；CLI 对普通命令统一加锁）；
- 多个分支同时写同一根仍会互相阻塞/覆盖；
- **结论**：分支可以是并发计算单元，但写记忆必须串行；1a-7 不实现分支运行时与协调层。

### C5：`origin` 字段不是"谁经历的"

- 现有 `V1Meta.origin` 取值为 `experienced / learned / inferred`（`src/core/memory-types.ts:96`），描述认识论来源；
- 讨论稿的 "主 Agent 亲历 / 分支亲历 / 外部 / 推断" 是**两层信息**：谁 + 如何得知；
- **结论**：保留 `origin` 语义；新增可选的 `origin_branch_id` 表达"哪个分支产生"，不要复用 `origin` 表达归属。

### C6：Export 的 JSONL 对新增 meta 字段是宽松的

- Export 验证器只校验容器、manifest、字节数与 SHA-256，不解析行级 meta 语义（1a-6.3 文档已声明）；
- 因此卡片新增 `origin_branch_id` 不会破坏现有 Export v1；
- 但**workspace/fork 文件**属于新 payload，仍需要格式 v2（见 C2）。

### C7：ADR-001 与新模型不冲突，但需要一个扩展 ADR

- ADR-001 已确定"分叉产生新 `agent_id`、继承记忆保留来源、身份不等于权限"；
- 本讨论补充"分支默认不分化、共同起源对称表达、run 不持久化"；
- **结论**：新增 `ADR-AGENT-IDENTITY-002` 扩展，不重写 001。

### C8：阶段编号需要调整

- v0.9 计划只有 1a / 1b，没有 1a-7；
- 讨论稿提议 1a-7（Identity & Workspace）→ 1b（Deletion）→ 1c（Restore）；
- **结论**：这是**计划变更**，需要在 `STAGE1A_PLAN.md` 与 v0.9 计划中显式记录，不能只写在讨论稿里。

---

## 三、建议的概念与字段

### 3.1 身份层

| 字段 | 位置 | 规则 |
| --- | --- | --- |
| `agent_id` | 目录名 + 卡片 `agentId` | 沿用 `/^[a-z0-9][a-z0-9_-]{1,31}$/`（`access-policy.ts:26`） |
| `workspace.template_version` | `agents/<id>/workspace.json` | 标准模板版本，可识别；模板升级不覆盖已有记忆 |
| `agent.created_at` / `display_name` | 同上 | 仅元数据，不参与身份判定 |

### 3.2 分支与运行

| 字段 | 位置 | 规则 |
| --- | --- | --- |
| `origin_branch_id` | 卡片 meta（可选） | 分支来源标签；`[a-z0-9][a-z0-9_-]{0,31}`；不代表新 Agent |
| `branch.persona_ref` | 运行配置（宿主侧） | 性格/风格配置，不进入身份元数据 |
| `run_id` | 日志/审计 | 不写卡片 |

### 3.3 分化

| 字段 | 位置 | 规则 |
| --- | --- | --- |
| `fork_event_id` | 双方 `workspace.json` | 同一事件 ID；即 `shared_origin` |
| `forked_from_agent_id` | 新 Agent workspace | 仅记录来源，不构成主从 |
| `forked_at` | 双方 workspace | UTC ISO |
| `common_memory_cutoff` | 双方 workspace | 共同记忆截面的描述（时间 + 记忆清单摘要） |
| `common_memory_digest` | 双方 workspace | 复制清单的 SHA-256，用于验证共同过去一致 |

**不使用** `parent_agent_id`；姐妹关系由 `fork_event_id` 推导。

---

## 四、分化协议（设计，不实现）

### 4.1 前置条件

1. 调用方持有根级 `AgentLock`（分化是写操作）；
2. 源 Agent 无未解决删除事务、`quarantine/` 为空、扫描无 issue；
3. 新 `agent_id` 可用且通过正则；
4. 用户/可信宿主显式确认（模型只能提议）；
5. `fork_event_id` 全局唯一，重复请求幂等返回已有事件。

### 4.2 步骤（建议）

1. 生成 `fork_event_id`；
2. 在临时目录创建新 Agent 骨架（`memories/` + `workspace.json`）；
3. 复制源 Agent 共同记忆（原始字节），并写入共同截面摘要；源目录**只读**；
4. 写入双方 workspace 的分化元数据（源 Agent 侧只追加 `forks/<event>.json` 或 workspace 事件列表，不改记忆）；
5. fsync 文件内容（目录 fsync 留 1b/持久化阶段）；
6. 原子 rename 到 `agents/<new_id>/`；
7. 发布 fork 事件记录；
8. 释放锁。

### 4.3 复制策略（需拍板）

| 方案 | 优点 | 缺点 |
| --- | --- | --- |
| A. 物理复制记忆卡 | 简单、可离线、与现有 Backup/Export 一致 | 空间翻倍；memory id 跨 Agent 重复 |
| B. 只读引用（内容寻址） | 省空间、天然一致 | 需要新的内容存储层，超出 1a 范围 |

**建议 1a-7 采用 A**，并明确：memory id 仅在 Agent 内唯一；未来 Import 必须处理跨 Agent 重复 ID。复制后的卡片保留 `fork_event_id` 来源标记。

### 4.4 中断与幂等

- 临时目录 + `fork_event_id` 命名，失败清理；
- 重试同一事件：若目标已存在且事件匹配 → 幂等成功；不匹配 → 拒绝；
- 源 Agent 永远不被修改（除追加 fork 事件记录）；
- 不删除、不覆盖已存在的目标 Agent 目录。

---

## 五、记忆分层与整合（建议）

| 层 | 存储 | 说明 |
| --- | --- | --- |
| Agent 级长期记忆 | `agents/<id>/memories/` | 所有已整合/待整合卡片；`status` 控制可见性 |
| 分支局部经验 | 同一目录，卡片带 `origin_branch_id` | 不单独建目录；默认参与 Agent 检索，可按 branch 过滤 |
| Run 级上下文 | 不落盘 | 由宿主/Adapter 管理，任务结束清理 |

**整合规则**：主 Agent 把分支经验写成新卡片时，`origin` 不得为 `experienced`（除非亲历），`sourceRefs` 指向分支来源卡片，`certainty` 按证据设置；不得把分支经历直接改写为主 Agent 亲历。

---

## 六、Registry / Workspace 的最小模型

### 6.1 建议文件

```text
<root>/agents/<agent_id>/workspace.json     # 权威：身份元数据、模板版本、分化事件
<root>/agents/<agent_id>/memories/*.md      # 不变
```

- `workspace.json` 成为 Agent 级唯一新增权威文件；
- registry（列表/姐妹查询）**由扫描 workspace.json 派生**，不建根级权威索引；
- 这样根 allowlist 不变，只有 Agent 目录 allowlist 增加一个文件 → Backup v2。

### 6.2 workspace.json 草案

```json
{
  "format": "agentmemory-workspace",
  "format_version": 1,
  "agent_id": "fenix",
  "display_name": "Fenix",
  "created_at": "2026-11-07T00:00:00.000Z",
  "template_version": 1,
  "fork": {
    "shared_origin": "fork-20261107-aaaaaa",
    "forked_from_agent_id": "fenix",
    "forked_at": "2026-11-07T00:00:00.000Z",
    "common_memory_cutoff": "2026-11-07T00:00:00.000Z",
    "common_memory_count": 42,
    "common_memory_digest": "…"
  }
}
```

非分化 Agent 的 `fork` 为 `null`；`forked_from_agent_id` 只是来源记录，不是所有权。

---

## 七、对讨论稿 A–E 问题的直接回答

### A. 身份与分支模型

1. **赞成三层**，但 `run_id` 只做日志，不进记忆；
2. **分支可持久也可不持久**：1a-7 只要求 `branch_id` 是稳定标签；分支生命周期由宿主管理，不在存储层强制；
3. 区分标准：**是否被宿主明确指派 `branch_id` 并允许写入记忆**。工具调用/后台任务默认不是分支；
4. 性格差异放 `persona_ref`（运行配置），不进入 `agent_id`/`workspace.json` 的身份字段。

### B. 记忆归属与整合

1. **不建独立分支存储**（1a-7）；用卡片标签；
2. 分支提交经验 = 写卡片（带 `origin_branch_id`）+ 可选"提议"清单，由主 Agent 整合；
3. **需要**区分：`origin`（如何得知）+ `origin_branch_id`（谁产生）+ `sourceRefs`（引用）；
4. 整合后保留原始来源：新卡片 `sourceRefs` 指向分支卡片 ID，不覆盖原卡片；
5. 并发写冲突：当前用单写者锁串行；不做乐观合并；
6. 分支临时信息默认不进入 Agent 长期记忆，除非显式整合（写卡）。

### C. 分化与共同起源

1. 必要信息：`fork_event_id`、双方 `agent_id`、`forked_at`、共同截面（时间/数量/摘要）、授权记录；
2. **发起**：用户/可信宿主确认；主 Agent 可提议；分支不能自执行；
3. 截面 = 复制清单（记忆 ID + 摘要），不是模糊时间点；
4. 复制策略建议 A（物理复制）；
5. 源 Agent 只读 + 追加事件记录；绝不改写已有记忆；
6. 中断：临时目录 + 幂等事件；重复执行返回已有结果；冲突拒绝；
7. 共同起源用对称的 `shared_origin`，不用 `parent_agent_id`。

### D. 安全与权限

1. 分支默认继承 Agent 全部记忆权限；按任务裁剪留到策略升级；
2. 1a-7 **不做** per-branch 权限；
3. 分支能否派生分支：宿主策略决定；1a-7 不实现运行时，文档禁止模型自行派生；
4. 分化**必须**由可信宿主执行身份注册，模型不得执行；
5. `agent_id`/`branch_id` 来自宿主配置，工具参数不得覆盖；Adapter 必须白名单。

### E. 兼容

1. Backup/Export **先维持 v1**；实现 workspace 文件时升级 v2；
2. 新设计可容纳分支标签与分化事件，但**不实现分支存储**；
3. 旧 Agent 通过"无 workspace.json = 旧格式"读取兼容；
4. Restore/Import 时：只有存在 workspace.json 且 `fork` 元数据匹配，才视为同一身份；否则必须显式确认，不得把分支目录当 Agent 恢复；
5. 预留：`fork_event_id`、`shared_origin`、`origin_branch_id`、workspace.json 格式；**不预留**运行时调度器、分支 ACL。

---

## 八、推荐的最小实现路径

| 步骤 | 内容 | 产出 | 风险 |
| --- | --- | --- | --- |
| 1a-7.1 | 冻结本设计与 ADR-002；更新 STAGE1A_PLAN 阶段编号 | 文档 | 无 |
| 1a-7.2 | `workspace.json` 读写 + 旧 Agent 兼容（无文件 = legacy）+ Backup/Export **v2** allowlist 与 manifest | 代码 + 格式契约 | 需要 verifier 同步升级，不能静默忽略 |
| 1a-7.3 | 只读 registry 扫描（列出 Agent、workspace 元数据） | CLI `agent list/status` | 无 |
| 1a-7.4 | 分化：CLI/库 API + 临时目录 + 幂等事件 + 复制 + 共同截面 | 代码 + 测试 | 必须持锁、源只读 |
| 1a-7.5 | 分支标签：`origin_branch_id` 可选字段 + 创建时透传 + 过滤 | 代码 + 测试 | 不建独立存储 |

不进入 1a-7：分支运行时、并发分支协调、per-branch 权限、跨设备同步、自动分化、Restore/Import。

---

## 九、开放问题（需要用户/复审拍板）

1. **复制 vs 引用**：是否接受物理复制（空间换简单）？
2. **memory id**：复制后保留原 ID（Agent 内唯一）还是重新分配？保留会降低 Import 复杂度，但跨 Agent 重复。
3. **workspace.json 位置**：`agents/<id>/workspace.json` 是否可接受？它触发 Backup v2。
4. **registry**：派生扫描足够，还是需要根级权威 registry（会再次触发根 allowlist 变更）？
5. **分化授权**：用户单方确认是否足够？是否需要主 Agent 与分支双方的显式确认记录？
6. **分支记忆默认可见性**：分支产生的卡片是否默认进入 Agent 召回，还是需要 `includeBranch` 过滤？
7. **阶段编号**：1a-7 → 1b → 1c 是否正式替换 v0.9 的 1a/1b 顺序？

---

## 十、明确不做的

- 不修改现有 Backup/Export v1 格式；
- 不实现分支运行时、调度器、消息总线；
- 不实现 per-branch 权限、跨设备同步、Agent 联邦；
- 不实现 Restore/Import、tombstone、防复活；
- 不实现自动身份分化；
- 不在本轮写任何业务代码。
