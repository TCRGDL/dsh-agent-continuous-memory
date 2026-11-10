# Stage 1a-7 设计交付说明（v1.3，第三轮复审修订）

- **日期**：2026-11-10
- **依据**：任务书 v0.1 + ChatGPT 第三轮复审意见（`review_package_20261110_001.zip`）
- **状态**：设计已最终复审通过并冻结（Stage 1a-7.1 起按此实现）；**本轮只改文档，未修改 `src/`、`tests/`、CLI、依赖或锁文件**
- **结论**：身份架构已获认可；本轮统一四处规则冲突，并清理版本引用与已决开放问题。

## 一、四项必须修正的落实

| # | 问题 | 处理 |
| --- | --- | --- |
| 1 | 保留"无可信上下文自动写 v1"的降级旁路 | 删除该降级：**无可信上下文不写任何版本**；v1 写入只保留给①明确授权的本地兼容维护 ②可信 Session 更新既有 v1 卡（保持 v1，不补 Persona）。与 §4.3、§6、P12、P5 一致 |
| 2 | Export v2 与卡片 v2 顺序不一致 | 统一为：Backup v2 Creator/Verifier → Workspace/Registry → **Export v2 Creator/Verifier** → 完整 schema v2 读写并启用 v2 卡片写入 → CLI 与回归。ADR P14、设计 §十、Backup §七、计划补充同步修改 |
| 3 | Legacy 历史判定语义过强 | `uninitialized` 改为"**当前没有发现该 Agent 的注册记录**（未初始化候选）"；补充 Registry 限制：某 Agent 的 workspace 与其 registry 条目被一起删除时，根级 registry 仍存在也发现不了 |
| 4 | Backup Verifier 缺 Registry 完整性关系 | 新增强制不变式：registry 条目与 initialized workspace **一一对应**；不得有多余条目；`initialized` 必须同时有 workspace 文件与条目；`workspace.present:false` ⇒ `v2_count === 0`。写入 Backup §5.2、错误表与测试清单 |

## 二、顺手清理

| # | 项 | 处理 |
| --- | --- | --- |
| 1 | 设计文档标题 v1.1 / 元数据 v1.2 不一致 | 标题与元数据统一为 **v1.3** |
| 2 | Backup 兼容文档引用旧版本号 | 依据改为 `ADR-002 v1.3` / `设计 v1.3` |
| 3 | Export v2 的 `personaId` 独立字段开放问题 | **关闭**：固定为 `meta.personaId`，不设顶层独立字段 |
| 4 | Delivery 与设计文档的未决事项不一致 | 两处均只保留"同会话人格切换"一项；`pre_workspace_root` 移入已定 |
| 5 | `pre_workspace_root` 过渡态与全量迁移要求 | 明确可长期存在；支持**按单个 Agent 增量初始化**，不强制一次性迁移 |
| 6 | 实施顺序在四处文档里措辞不一 | ADR P14 / 设计 §十 / Backup §七 / 计划补充 / STAGE1A_PLAN §七 全部改成同一顺序与同一句约束 |

## 三、关键规则（最终）

### 3.1 写入边界

- 无可信宿主 Session / 本地管理上下文 → **拒绝所有版本写入**（不写 v2，也不写 v1）；
- 模型请求不能携带/覆盖 `agent_id`、`persona_id`；
- v1 写入仅用于旧版兼容维护或既有 v1 卡的更新，不是模型旁路。

### 3.2 Legacy 六态

| registry | workspace | 状态 |
| --- | --- | --- |
| 无 | 无 | `uninitialized`（未初始化候选，不是已证明的历史状态） |
| 无 | 有 | `unregistered_workspace`（异常） |
| 有 | 无 | `missing_workspace`（异常） |
| 有 | hash 不符 | `corrupt_workspace`（异常） |
| 缺失 | 全根无 workspace | `pre_workspace_root`（过渡态） |
| 缺失 | 任一有 workspace | `registry_absent_with_workspace`（异常） |

### 3.3 Registry 的定位

- 强制不变式：registry 条目 ↔ initialized workspace 一一对应；
- 局部一致性检测，不是不可篡改的身份账本；
- 无法证明的两类历史：① registry 与所有 workspace 同时丢失；② **单个 Agent 的 workspace + 其 registry 条目一起被删除**。

## 四、仍未决定

1. 同会话人格切换是否允许（其余格式与判定规则已冻结）。

## 五、交付物

```text
docs/adr/ADR-AGENT-IDENTITY-001.md          v0.4（未改动）
docs/adr/ADR-AGENT-IDENTITY-002.md          v1.3
STAGE1A_07_IDENTITY_WORKSPACE_DESIGN.md     v1.3
STAGE1A_07_BACKUP_V2_COMPAT.md              v1.3
STAGE1A_07_TEST_PLAN.md                     v1.3
STAGE1A_07_DELIVERY.md                      本文件 v1.3
STAGE1A_PLAN.md                             第七节（顺序已更新）
docs/PLAN_ADDENDUM_v1_STAGE_SEQUENCE.md     v1.4
```

- 273 项测试（268 通过 / 5 跳过）仍是 1a-6 基线；
- 本轮未改任何业务代码、测试代码、CLI、依赖或锁文件。

## 六、复审材料

- 重新生成完整 `review_package_20261110_003.zip` 与对应 Manifest；
- Manifest 含文件相对路径、字节数与 SHA-256；
- 本轮变更仅限上述 **7 个文档**（ADR-001 未改动）。
