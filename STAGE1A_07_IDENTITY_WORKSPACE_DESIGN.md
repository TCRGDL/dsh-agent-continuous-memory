# Stage 1a-7 设计 v1.0：Agent Identity & Persona Workspace

- **版本**：v1.0（2026-11-09，依据《架构重审与设计修订任务书 v0.1》重写）
- **状态**：设计待复审；**不修改业务代码**
- **替代**：v0.3 的"分支 / 分化"设计（被整体延期，见 ADR-002 附录 A）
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

## 二、身份创建与识别

### 2.1 新 Agent

- 由可信宿主/用户显式创建；`agent_id` 满足现有 `/^[a-z0-9][a-z0-9_-]{1,31}$/`；
- 生成工作空间骨架：`memories/`、中性 `identity.md`、空白 `current.md`、`workspace.json`；
- 主人格固定为 `main`，`main_persona_id: "main"`；
- 不预设人格行为文本，不伪造经历、关系、承诺或偏好；
- 零记忆 Agent 合法（`memory_count = 0`）。

### 2.2 身份识别

- 读取路径以目录名 + `workspace.json.agent_id` 双重校验；
- 模型、客户端、设备、模型版本、会话、人格均不参与 `agent_id` 推导；
- 没有可信绑定的会话不得自行声明或继承 `agent_id`。

---

## 三、Workspace 结构

```text
<root>/agents/<agent_id>/
  workspace.json        # 身份 + 人格注册表（机器可验证）
  identity.md           # Agent 的叙述性自我描述（宿主中性骨架起步）
  current.md            # 当前状态（空白起步）
  memories/             # Agent 级长期记忆
  quarantine/           # 删除事务隔离（1b）
  deletion-journal.json # 删除事务日志（1b）
  index.json            # 派生索引，可重建
```

### 3.1 `workspace.json`（格式 v1）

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

规则：

- `personas[]` 必须包含 `main_persona_id`；
- `persona_id` 唯一，格式 `/^[a-z0-9][a-z0-9_-]{0,31}$/`，`main` 保留；
- `status` ∈ `active | disabled`；停用不删除记录；
- `config_ref` 指向宿主配置，可为空；**人格行为文本不写入 workspace**；
- 文件由可信宿主/管理命令写入；模型工具不得修改身份字段；
- `template_version` 只描述结构版本，升级不覆盖身份内容或记忆。

### 3.2 叙述文件

- `identity.md`：宿主生成中性骨架（用途、维护边界、"尚未形成自我描述"），Agent 在可信运行时逐步形成叙述；不预填人格/关系/目标/经历/承诺；
- `current.md`：新 Agent 空白；人格切换或会话结束不得把临时上下文自动写入；
- 二者都不参与身份判定。

---

## 四、主人格与子人格

### 4.1 主人格

- 每个新 Agent 必须有且仅有一个主人格，`main_persona_id: "main"`；
- 主人格代表基础人格、核心原则与默认行为；
- 主人格配置可以调整风格，但不能改写 Agent 身份资料、历史事实或既有记忆来源。

### 4.2 子人格

- 子人格由用户/Agent 提议、可信宿主创建；
- 创建只做一件事：向 `workspace.json.personas[]` 追加记录 + 分配 `persona_id`；
- 不创建 `agents/<persona_id>/`，不创建独立 Workspace，不复制长期记忆，不执行分化；
- 子人格可以读取权限允许的 Agent 级记忆，并以自己的 `personaId` 写入新记忆；
- 子人格停用（`status: "disabled"`）不删除其历史记忆，只阻止新会话绑定。

### 4.3 人格配置的职责

允许影响：表达风格、行为偏好、工作习惯、专业侧重点、交流方式、任务策略。

禁止影响：`agent_id`、`main_persona_id`、核心身份资料、真实经历、关系连续性、重要承诺、历史事实、既有记忆的 `personaId`。

---

## 五、会话绑定

- 宿主维护 `session_id -> { agent_id, persona_id }`，绑定发生在会话创建时，由可信上下文提供；
- 绑定是运行时状态，**不写入记忆根**，不进入 Backup/Export；
- 未绑定会话不得读写任何 Agent 记忆；
- 模型不能通过提示词、工具参数或自我声明指定/覆盖 `agent_id`、`persona_id`；
- 会话结束时绑定失效，不自动持久化为长期记忆。

### 5.1 人格切换

- 1a-7 只冻结约束：切换不改变 `agent_id`；不改变既有记忆来源；不把旧人格临时上下文伪装成新人格经历；
- 是否允许同会话内切换由宿主决定；若允许，宿主必须显式记录切换点或新建会话；
- 切换不得改写历史卡片的 `personaId`；
- 运行时不实现"人格切换器"，只保留接口边界。

---

## 六、记忆归属与人格来源

### 6.1 归属

- 记忆所有者始终是 `agent_id`；
- 子人格不拥有独立记忆库，只作为来源标签；
- 记忆共享、记忆学习与身份合并是不同概念。

### 6.2 `personaId` 字段

- 新记忆卡在 front matter 增加可选 `personaId`（v1 卡片的附加字段，不提升 `schema_version`）；
- 写入时由宿主绑定决定；未经绑定的写入（旧 CLI/库调用）可为 `null`；
- 旧卡没有该字段 → 来源未知，读取时显示 `personaId: null`，**不得**自动归属给 `main`；
- 读取/搜索/导出必须保留该字段；导出 JSONL 的 `meta` 携带它；
- 不同人格不能把对方的经历伪装成自己的亲历；引用/整合时保留 `sourceRefs`。

### 6.3 旧卡与迁移

- legacy Agent（无 `workspace.json`）的人格未知；迁移不自动补造主人格；
- 显式迁移可创建 `workspace.json`，`main_persona_id` 由用户确认后写入；不覆盖既有记忆；
- 迁移不修改旧卡的 `personaId`（保持 `null`）；
- 迁移可重复执行：已存在且一致 → no-op；不一致 → 报错。

---

## 七、并发写入约束

- 根级单写者锁继续有效：多会话/多人格的写操作必须串行；
- 宿主可以为同一 Agent 的多个会话排队写入，但不得并发写同一记忆卡；
- 读取可以并行；读到写入中的状态必须由现有 index/journal 规则处理；
- 1a-7 不实现多写者合并、broker 或冲突自动解决；
- 并发冲突不得静默覆盖：写入前校验目标卡存在性与身份，冲突报错。

---

## 八、旧数据与备份兼容

### 8.1 legacy 识别

- 无 `workspace.json` → legacy Agent；`main_persona_id` 未知，`personas: []`；
- 有 `workspace.json` 但 `agent_id` 与目录不一致 → 异常，拒绝当正常 Agent；
- 有文件但 JSON/schema 非法 → 异常，不静默降级。

### 8.2 Backup v2

- Backup v2 增加 `workspace.json` 与 manifest 摘要字段；
- Backup v1 归档继续可验证；
- 详细契约见 `STAGE1A_07_BACKUP_V2_COMPAT.md`。

### 8.3 Export

- Export 保持 v1 memory-only；
- 卡片 `personaId` 随 `meta` 导出；workspace、人格注册表、session 绑定**不导出**；
- Restore/Import 不在本阶段；1c 需要显式处理人格元数据缺失。

---

## 九、当前实现 / 预留 / 不做

| 类别 | 内容 |
| --- | --- |
| **1a-7 实现** | `workspace.json` 读写；新 Agent 初始化；legacy 识别；显式迁移；`personaId` 卡片字段；Backup v2；只读 registry/CLI 查询 |
| **只预留** | 人格创建/停用命令；Session 绑定接口；人格切换约束；Host Adapter 的绑定注入 |
| **明确不做** | 身份分化、fork 事件、物理复制、三方确认、崩溃恢复、跨 Agent 同步、persona 运行时调度、per-persona 权限、多设备同步 |

---

## 十、实现步骤（设计通过后）

1. **1a-7.1**：冻结本设计与 ADR；更新计划；
2. **1a-7.2**：`workspace.json` 读写、legacy 识别、显式迁移、只读 registry；
3. **1a-7.3**：`personaId` 卡片字段与解析/导出；
4. **1a-7.4**：Backup v2（allowlist、manifest、verifier 双版本）；
5. **1a-7.5**：CLI `agent list/status`、`persona list`（只读）；
6. **1a-7.6**：测试计划与回归。

不进入 1a-7：fork/分化、跨设备、多人格调度器。

---

## 十一、待复审确认

1. 人格行为文本放宿主配置（`config_ref`）是否足够，还是需要 Workspace 内 Persona 文件？
2. 旧卡 `personaId: null` 是否允许长期存在，还是迁移时必须显式确认归属？
3. `workspace.json` 放在 Agent 目录并触发 Backup v2 是否接受？
4. 同会话人格切换是否允许，还是强制新会话？
5. 子人格停用后历史记忆是否仍参与默认召回？
