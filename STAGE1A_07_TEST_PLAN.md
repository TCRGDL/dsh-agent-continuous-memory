# Stage 1a-7 测试计划（Agent Persona Workspace）

> 身份语义修订（2026-11-27）：本文档中与“不同 AI 个体可共用 `agent_id`”相关的旧表述，已被 `docs/adr/ADR-AGENT-IDENTITY-003.md` 与 v1.0 计划 §3.3 修订。实现约束仍有效，但不得推导出跨 AI 个体共享身份。

- **版本**：v1.3（2026-11-10，第三轮复审补充：Registry 完整性、Export v2 顺序）
- **状态**：已冻结（Accepted）；按 1a-7 分段实现
- **原则**：基于现有 `node --test` 与临时根目录，不新建测试平台；每个测试都必须能在无真实宿主时运行（绑定/回执类用显式 fake）

## 一、身份模型

| # | 测试 | 断言 |
| --- | --- | --- |
| I1 | 新 Agent 初始化 | 生成 `workspace.json`，`agent_id` 与目录一致，`main_persona_id: "main"`，`personas` 含且仅含 main |
| I2 | 创建子人格 | 只追加 `personas[]`；不产生新 `agents/<persona>/`、不复制记忆、`agent_id` 不变 |
| I3 | 人格 ID 校验 | 非法/重复/`main` 冲突/超长 → 拒绝 |
| I4 | 不同 Agent 同模型 | 仍是两个独立目录与身份；不因模型相同合并 |
| I5 | 身份字段只读 | 模型/工具无法通过普通记忆写入修改 `agent_id`、`main_persona_id`、`personas[]` |
| I6 | 主人格必存在 | 无 `main_persona_id` 或指向不存在 persona 的 workspace → 非法 |

## 二、会话绑定

| # | 测试 | 断言 |
| --- | --- | --- |
| S1 | 会话绑定 host 映射 | `session_id -> {agent_id, persona_id}` 只由宿主提供；CLI/库参数不能覆盖 |
| S2 | 同一 Agent 多 Session | 两个 session 可分别绑定 main / research，写入互不覆盖身份 |
| S3 | 同一 Persona 多 Session | 同一 persona 可运行多个 session，`personaId` 一致 |
| S4 | 未绑定会话 | 拒绝写记忆；不得默认继承 main |
| S5 | 会话不等于身份 | 不同 session 不产生新 agent；session_id 不写入卡片 |
| S6 | 切换人格 | 切换不改变 `agent_id`；既有卡片 `personaId` 不变；不把旧上下文写成新人格经历 |

## 三、记忆来源

| # | 测试 | 断言 |
| --- | --- | --- |
| M1 | 新卡带 `personaId` | 写入时按绑定记录；读回保留 |
| M2 | 旧卡无 `personaId` | 读回为 `null`；不自动归属 main |
| M3 | 人格不能改写他人来源 | 更新卡不得把 `personaId` 改成另一人格 |
| M4 | 会话上下文不自动长期化 | 未显式写卡时，会话结束不产生记忆 |
| M5 | 导出保留 `personaId` | Export JSONL 的 `meta.personaId` 与源一致 |
| M6 | 搜索/列表显示来源 | 结果保留 `personaId`（或明确 null） |
| M7 | 人格配置修改 | 不改变既有卡片 `personaId`、来源或历史 |

## 四、并发与一致性

| # | 测试 | 断言 |
| --- | --- | --- |
| C1 | 多会话写同一根 | 遵守根锁则串行；第二个写者被拒绝而非覆盖 |
| C2 | 同卡并发更新 | 冲突时报错，不静默 last-wins |
| C3 | 读并发 | 读不阻塞写；不返回半写卡 |
| C4 | 锁释放失败 | 命令不报告干净成功（沿用 6.4 语义） |

## 五、Backup v2 / 兼容

| # | 测试 | 断言 |
| --- | --- | --- |
| B1 | v1 旧包 | 升级后仍 valid |
| B2 | v2 新包 | 含 workspace；verify valid |
| B3 | legacy Agent | `workspace.present:false`；零记忆合法 |
| B4 | workspace 缺失/哈希不符 | verifier invalid |
| B5 | agent_id 不一致 | invalid |
| B6 | main_persona 缺失/不在列表 | invalid |
| B7 | persona 重复/非法/status 越界 | invalid |
| B8 | workspace 未知键 | v2 invalid；v1 包仍 valid |
| B9 | 未知 Agent 条目 | 备份中止并指名 |
| B10 | 自检失败 | 不发布归档 |
| B11 | 空根 / 全 legacy / 零记忆 | 三种组合均合法 |
| B12 | 迁移后备份 | 自动变 v2，记忆字节不变 |

## 六、旧数据与迁移

| # | 测试 | 断言 |
| --- | --- | --- |
| L1 | 无 workspace 的旧 Agent | 标记为 `uninitialized` 候选，不当作已证明的 Legacy；不虚构主人格 |
| L2 | 显式迁移 | 创建 workspace；不覆盖 identity/current/memories |
| L3 | 重复迁移 | 幂等；不一致报错 |
| L4 | 迁移中断 | 无半写 workspace；临时文件清理 |
| L5 | 旧卡 personaId | 保持 null；迁移不改写 |

## 七、CLI / 只读接口（预留）

| # | 测试 | 断言 |
| --- | --- | --- |
| A1 | `agent list` | 只读；不存在的 root 不被创建 |
| A2 | `agent status` | 报告 legacy/异常；不写文件 |
| A3 | `persona list` | 只读展示 registry；非法 workspace 报错 |
| A4 | 未实现命令 | 明确 "not implemented in 1a-7"，不暗中执行 |

## 八、测试数据与边界

- 所有测试使用临时根目录，禁止触碰真实 `H:\workwork\AgentMemory`；
- 至少一个用例覆盖 `personaId` 含中文/长文本正文的导出；
- 至少一个用例覆盖 `workspace.json` 的 UTF-8、换行符差异（CRLF/LF）；
- 所有跳过必须写原因（平台链接权限、Windows 路径语义等）；
- 现有 273 项测试继续保持全绿，作为 1a-6 基线。

## 九、验收映射

| 复审标准 | 测试组 |
| --- | --- |
| 身份模型一致 | I1–I6 |
| ADR 与设计一致 | I1、I6、M1–M3 |
| 人格/会话/Agent 不混淆 | S1–S6 |
| 记忆来源可靠 | M1–M7 |
| 并发约束可执行 | C1–C4 |
| Backup v1/v2 兼容 | B1–B12、W8–W10 |
| 旧数据处理 | L1–L5 |
| 无过度设计 | 人工检查字段/命令清单 |

## 十、复审补充用例（v1.1）

### 10.1 卡片 schema v2 往返

| # | 测试 | 断言 |
| --- | --- | --- |
| R1 | 创建 v2 卡 | `schema_version: "2"`、`persona_id` 必填且合法 |
| R2 | 读取 v2 卡 | `personaId` 保留；不降级为 v1 |
| R3 | 重写 v2 卡（status/archive） | `persona_id` 不丢失；字节可重解析 |
| R4 | 更新 v1 卡 | 仍为 v1；不静默添加 `persona_id` |
| R5 | 修改 v2 卡 persona_id | 拒绝；不得改写历史归属 |
| R6 | v2 卡缺 persona_id | 拒绝 |
| R7 | v2 卡未知 front matter 字段 | 拒绝（v2 严格） |
| R8 | 未知 schema_version（如 "3"） | 拒绝；不得计入 legacy |
| R9 | Export v2 | `record_format: "v2"`、`meta.personaId`、`v2_count` 正确 |
| R10 | Backup v2 计数 | legacy/v1/v2 求和等于 memory_count |

### 10.2 Workspace 丢失与 Legacy 判定

| # | 测试 | 断言 |
| --- | --- | --- |
| W1 | registry 无条目 + 无 workspace | `uninitialized`（未初始化候选）；可备份；人格操作拒绝；**不得据此断言历史从未初始化** |
| W2 | registry 无条目 + 有 workspace | `unregistered_workspace`；备份中止；不自动 adopt |
| W3 | registry 有条目 + workspace 缺失 | `missing_workspace`；备份中止；不得当 Legacy |
| W4 | registry 有条目 + hash 不符 | `corrupt_workspace`；备份中止 |
| W5 | registry 缺失 + 全根无 workspace | `pre_workspace_root`；备份 valid |
| W6 | registry 缺失 + 任一 workspace | 备份中止 |
| W7 | 人为删除 workspace 后运行 list/status | 报告异常；不写文件、不重建 |
| W8 | registry 有多余条目（无对应 initialized Agent） | verifier invalid（完整性不变式） |
| W9 | initialized Agent 缺 registry 条目或缺 workspace 文件 | verifier invalid |
| W10 | `workspace.present:false` 但 `v2_count > 0` | verifier invalid |

### 10.3 迁移、初始化与中断

| # | 测试 | 断言 |
| --- | --- | --- |
| T1 | 迁移成功 | workspace + registry 同时存在且 hash 一致 |
| T2 | 迁移重复执行 | 幂等；不覆盖 identity/current/memories |
| T3 | 迁移在写 workspace 后、写 registry 前中断 | 下次运行报 `unregistered_workspace`；不自动提交 |
| T4 | 迁移在写 registry 前中断后重试 | 显式 adopt/rollback；不覆盖已有 workspace |
| T5 | 初始化目标已存在 | 拒绝；不覆盖已有 Agent |
| T6 | 初始化/迁移与备份并发 | 根锁串行；备份看到一致状态或中止 |

### 10.4 Backup / Export 过渡窗口

| # | 测试 | 断言 |
| --- | --- | --- |
| V1 | 先部署 Backup v2、尚无 workspace | v2 备份 valid；标记 pre_workspace_root |
| V2 | 旧 v1 Creator 遇 workspace.json | 中止（不静默漏备） |
| V3 | v2 卡片出现前备份 | v2_count = 0；v1 归档仍 valid |
| V4 | 先写 workspace 再升级 Backup（错误顺序模拟） | 文档明确禁止；测试断言旧 Creator fail-closed |
| V5 | Export v1 旧包 / Export v2 新包 | 各自 valid；互不误判 |
| V6 | v2 包被旧 verifier 读取 | 因 format_version 拒绝（fail-closed） |
| V7 | Export v2 先于 v2 卡片写入部署 | Export v2 独立可用；此时 `v2_count` 恒为 0 |
| V8 | v2 卡写入早于 Export v2（错误顺序模拟） | 文档明确禁止；断言该顺序下导出会漏计 |

### 10.5 可信来源

| # | 测试 | 断言 |
| --- | --- | --- |
| P1 | 模型请求带 persona_id/agent_id | 被忽略或拒绝；不得生效 |
| P2 | 无宿主绑定写 v2 卡 | 拒绝 |
| P5 | 无宿主绑定写 v1 卡 | 拒绝；v1 只允许明确授权的旧版兼容或本地维护路径 |
| P6 | 主人格停用 | 拒绝；`main` 必须保持 `active` |
| P7 | v2 卡 persona_id 不存在 | 拒绝写入 |
| P8 | v2 卡引用已停用 persona | 历史卡允许；新写入拒绝 |
| P9 | config_ref 含 `..`、绝对路径、反斜杠、超长 | 拒绝 |
| P3 | 本地管理命令创建 persona | 只写 workspace；不产生 Agent/记忆 |
| P4 | 会话切换人格 | 既有卡片 persona_id 不变 |