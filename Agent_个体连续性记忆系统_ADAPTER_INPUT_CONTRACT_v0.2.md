# Adapter 工具输入与权限注入契约

**版本：v0.2**  
**配套：Agent 个体连续性记忆系统分阶段计划书 v0.9**  
**状态：阶段 0 设计契约，尚不表示 DSH 集成已实现。**

## 1. 一句话信任模型

核心 API 只由可信 Adapter 调用；Adapter 是唯一从宿主上下文取得 `agentId`、输入事件来源和策略分类的组件。模型工具 schema 不暴露授权字段。核心 API 不通过参数内容猜测“字段是否来自模型”，也不要求同一 OS 用户威胁模型下的密码学身份验证。

`exports` 白名单是防误注册/减少误用的工程约束，不是对同权限恶意代码的安全边界。`classified_by` 是卡片中的诊断和迁移字段，不是签名，不得单独用于授权。

## 2. 显式字段提取，禁止原始对象合并

Adapter 不得将模型工具参数对象直接传入核心 API，也不得把它与宿主上下文通过 `Object.assign(modelArgs, hostContext)`、`{ ...modelArgs, ...hostContext }`、反向展开顺序或通用 merge 组合成核心权限对象。即使当前合并顺序看似让宿主值胜出，也属于脆弱实现，稍后改动字段顺序就可能形成权限覆盖；原型相关字段也不能进入权限决策路径。

正确做法是先校验原始输入，再逐个提取明确允许的业务字段，接着从可信宿主上下文读取并显式赋值 `agentId`、`contentClass`、`sensitivity`、`classifiedBy` 等核心字段。核心入参应由 Adapter 新建，不复用模型对象；不认识的字段按 schema 拒绝，若它们绕过 schema 到达 Adapter，则不得影响核心入参，并按契约记录审计。

伪代码仅说明边界，不要求该命名：

```ts
const content = validateContent(rawArgs.content);
const sourceRefs = validateOptionalSourceRefs(rawArgs.sourceRefs);
const eventTime = validateOptionalEventTime(rawArgs.eventTime);

const coreInput = {
  content,
  sourceRefs,
  eventTime,
  agentId: trustedHost.agentId,
  contentClass: classifyFromTrustedCallPath(trustedHost, sourceRefs),
  sensitivity: trustedPolicy.sensitivityFor(trustedHost, content),
  classifiedBy: "host",
};

return memoryStore.create(coreInput);
```

以上伪代码不是可直接复制的完整实现；关键约束是“显式 pick + 新建核心入参”，而非信任对象合并结果。

## 3. 模型可传字段

建议保存工具 schema：`additionalProperties: false`

| 字段 | 模型可提供？ | 校验规则 | Adapter 处理 |
|---|---|---|---|
| `content` | 必需 | 非空字符串；大小限额；写入前跑秘密模式扫描 | 作为待保存正文，不能由正文自我决定分类或敏感级别 |
| `sourceRefs` | 可选 | 数组长度限额；每条引用必须是本地可解析且调用者有权访问的 ID | 验证后保留来源；未知/越权引用拒绝或剔除并记录审计 |
| `eventTime` | 可选 | 有效时间格式与边界；不能接受路径/命令等混入值 | 仅作为待验证的事件时间提示；不作为授权依据 |
| `agentId` | 禁止 | 不在工具 schema 中 | 可信宿主上下文注入；模型伪造值不得生效 |
| `contentClass` | 禁止 | 不在工具 schema 中 | 由 Adapter 按可信输入来源与写入路径确定。模型不能指定 `distilled` |
| `sensitivity` | 禁止 | 不在工具 schema 中 | 由宿主策略给出基线；模型不能降低级别，只能触发提高或交由策略判断 |
| `sharePolicy` | 禁止 | 不在工具 schema 中 | 不是该保存工具的参数；默认本地私有，外发授权走独立策略路径 |
| `classified_by` | 禁止 | 不在工具 schema 中 | 由 Adapter/迁移代码设置，仅用于诊断，不作授权判断 |

## 4. 分类规则

- 模型发起的普通保存工具调用不能自行把内容标记为 `distilled`。MVP 默认将无法独立验证来源的保存内容归为严格的本地类别（例如 `raw_conversation` / 本地限定策略），并拒绝云端外发，直到可信流程能证明其来源类别。
- 如果未来存在独立、可审计的摘要生成流程，`distilled` 必须由 Adapter/核心可信流程根据其操作路径与源引用生成，而不是从模型参数照抄。
- `sensitivity` 只能由可信宿主策略设定或上调；模型请求值 `normal` 不能覆盖宿主给出的 `sensitive/secret`。
- 输入中带有额外禁止字段时，工具注册层应因 `additionalProperties: false` 拒绝该调用。若字段越过 schema 到达 Adapter 防线，Adapter 必须确保这些字段不参与权限决策、记录“伪造授权字段尝试”审计事件，并按既定错误策略拒绝整次调用或丢弃这些字段。无论采取哪种路径，绝不能因此获得更宽松权限。

## 5. 必须固定的测试

1. 工具 schema 列出的可写字段恰好为 `content`、可选 `sourceRefs`、可选 `eventTime`。
2. schema 拒绝 `agentId/contentClass/sensitivity/sharePolicy/classified_by` 等额外字段。
3. 对 Adapter 直接注入一份带伪造字段的原始对象，验证伪造字段不生效；普通模型工具保存走默认保守分类，不得因为 `contentClass=distilled` 而降级策略。
4. `contentClass=distilled` 与 `sensitivity=normal` 的伪造尝试至少留下不包含完整敏感正文的审计事件。
5. Agent A 伪造 `agentId=agent_B`，不得读写 B 的私有记忆。
6. `allowCloudContext=false` 时，mock 最终请求载荷中不存在记忆正文片段。模型复述它此前已经见过的内容不属于这个开关能控制的行为；用户手动粘贴内容也不由记忆注入开关拦截。
7. `distilled` 正文包含形似 API key 的模式时，扫描必须拒绝或隔离，并输出不泄漏匹配内容的诊断。
8. 扫描误报复核只能绑定单个文件/内容哈希与理由，不能全局关闭扫描。
9. 原始模型对象携带 `agentId`、`contentClass`、`sensitivity`、`sharePolicy`、未知字段或原型相关字段时，显式字段提取不让它们进入核心权限入参；禁止对象浅拷贝/展开/通用 merge 污染宿主字段。
10. `classified_by` 被篡改、模型传入伪造字段或未知属性时，授权结果仍只由可信调用路径和宿主上下文决定。

## 6. 安全声明边界

- `classified_by=host` 不证明卡片真的是宿主创建的；同权限代码可篡改文件。
- 秘密扫描不是完备 DLP，未命中已知模式不能证明无秘密。
- `allowCloudContext=false` 约束记忆系统自己的注入路径，不控制用户手动粘贴、此前已见过内容的模型复述或其他插件的独立发送路径。用户可见说明必须明确表达此边界，不得暗示它能让模型忘记历史内容。
- 审计记录用来诊断和取证，不是预防控制。
