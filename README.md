# Agent 个体连续性记忆系统（原型）

让每个 Agent 保有自己的经历与关系历史：记忆默认留在**用户自己的磁盘**上，Agent 自己整理、按需回忆，分享与否由用户在边界内决定。

本仓库对应分阶段计划书的**阶段 0 + 阶段 1 的最小切片**，还不是完整系统。计划书见 `Agent_个体连续性记忆系统_分阶段计划书_v0.3.md`。

## 不是什么

- 不是云服务：没有任何网络代码，不会自动上传。
- 不是知识图谱：只有 Markdown 记忆卡 + 可重建的 JSON 索引。
- 不绑定 DSH：`src/index.ts` 是唯一适配入口，`core/` 不知道自己运行在哪个宿主里。

## 第一版范围（五项）

| # | 能力 | 实现位置 | 覆盖测试 |
| --- | --- | --- | --- |
| 1 | 保存记忆 | `core/memory-service.ts` + `storage/local-store.ts` | `memory.test.ts` |
| 2 | 查找记忆（先元数据，再正文；返回摘要片段） | `indexing/indexer.ts: searchStore` | `indexer.test.ts` |
| 3 | 隔离不同 Agent（含路径穿越与伪造归属） | `core/access-policy.ts` + `core/paths.ts` | `isolation.test.ts` |
| 4 | 重建索引（删了能重生成，篡改能识别） | `indexing/indexer.ts` | `indexer.test.ts` |
| 5 | 生成审查包（白名单 + 排除 + 扫描 + 回读校验） | `review/review-pack.ts` | `review-pack.test.ts` |

检索实现是"先索引元数据、再逐文件匹配正文"，没有引入倒排索引或向量库：个人记忆规模（数百张卡）下够用，等真的慢了再换，避免第一版背复杂度。

## 目标环境（已核实）

| 项 | 值 |
| --- | --- |
| DSH 桌面运行时 | `0.2.1-rc.2` |
| Cordis | `4.0.5`（loader `1.0.6`） |
| Node | `24.21.0`（DSH 自带运行时） |

DSH 仍处于开发预览，插件接口不保证稳定。因此本仓库**尚未挂载为插件**：`src/index.ts` 目前只是库入口，真正的适配与启动验证放在下一阶段，届时以实际安装版本为准重新确认接口。

## 目录

```text
agent_individual_continuous_memory_system/
├── src/
│   ├── index.ts                 # 对外入口（唯一可以知道宿主存在的地方）
│   ├── cli.ts                   # 命令行入口
│   ├── core/
│   │   ├── memory-service.ts    # 记忆增删查改 + 对外发闸门
│   │   ├── memory-types.ts      # 数据类型
│   │   ├── access-policy.ts     # agent 身份校验、路径包含、授权开关
│   │   ├── paths.ts             # 记忆根与各目录的唯一定义处
│   │   ├── hash.ts
│   │   └── errors.ts
│   ├── storage/
│   │   ├── local-store.ts       # 单 agent 的本地文件读写
│   │   └── frontmatter.ts       # front matter 序列化/解析
│   ├── indexing/
│   │   └── indexer.ts           # 可重建索引 + 关键词检索
│   └── review/
│       ├── review-pack.ts       # 本地审查包生成器
│       └── zip.ts               # 无依赖 ZIP 写入/回读
├── tests/                       # node:test
├── scripts/run-tests.ts         # 单进程测试入口（受限环境兜底）
└── docs/
```

依赖：Node ≥ 24（原生 TypeScript 类型擦除），**零第三方运行时依赖**。

## 记忆放在哪里

默认 `~/AgentMemory`，可用环境变量 `AGENT_MEMORY_ROOT` 覆盖：

```text
<root>/
├── policy/policy.json            # 用户授权开关
└── agents/<agent_id>/
    ├── memories/mem-YYYYMMDD-HHMMSS-xxxx.md
    └── index.json                # 派生物，删掉会自动重建
```

规则：**记忆根必须在代码目录之外**。打包器会拒绝"记忆根位于项目内部"的情况，因为一次 `git clean` 或重装插件不该带走多年的记忆。

本机当前布局：

```text
H:\workwork\agent_individual_continuous_memory_system\   # 代码、文档、审查包、测试产物
H:\workwork\AgentMemory\                                  # 记忆数据（AGENT_MEMORY_ROOT 指向这里）
```

## 用法

```bash
node src/cli.ts init    --agent agent_a
node src/cli.ts write   --agent agent_a --kind lesson --title "标题" --source conv-1 --body "正文"
node src/cli.ts list    --agent agent_a
node src/cli.ts search  --agent agent_a --query 关键词
node src/cli.ts read    --agent agent_a --id mem-20261023-124121-f80a
node src/cli.ts reindex --agent agent_a
node src/cli.ts policy  --set allowCloudContext=true
```

## 权限开关

`policy/policy.json`，四个开关**默认全为 false**：

| 开关 | 含义 |
| --- | --- |
| `allowCloudContext` | 允许把记忆正文放进远程模型上下文 |
| `allowCrossAgentShare` | 允许把经验卡分享给其他 Agent |
| `allowRawConversationEgress` | 允许逐字对话外发 |
| `allowForwardShared` | 允许接收方转发共享卡 |

每次外发判断都**重新读盘**，不缓存：撤销权限后，下一次调用立即拒绝，不需要重启进程。

`contextForModel()` 有两道闸门：一般云端开关，以及针对 `containsRawConversation: true` 记忆卡的原始对话开关。已整理的记忆卡开一个开关就能用，逐字对话必须单独再开一个。

## 测试

```bash
node --test tests/            # 常规
node scripts/run-tests.ts     # 单进程兜底：某些受限环境下 --test 无法 spawn 子进程
```

当前 45 个测试（本机 44 通过、1 跳过），覆盖：写入/读取/删除、跨 Agent 隔离（含路径穿越与伪造归属）、索引重建与损坏恢复、授权闸门与撤销即时生效、审查包白名单/符号链接拒绝/敏感扫描/回读校验。

跳过项是"文件符号链接"用例：Windows 下创建文件符号链接需要管理员权限，目录联接（junction）不需要，所以目录穿越的回归测试是实跑的。Linux 上该项会正常执行。

## 审查包

```bash
node src/cli.ts pack --project . --out review_outbox \
  --include src,tests,package.json --review docs/REVIEW_TEMPLATE.md \
  --test-results .artifacts/test-output.txt
```

生成 `review_package_YYYYMMDD_NNN.zip` + 旁车 `.manifest.json`。打包器只写本地文件，**不联网**。

几条硬规则：

- 拒绝跟随符号链接与目录联接，并对真实路径做包含检查；也拒绝 `nlink > 1` 的硬链接文件（硬链接不报 isSymbolicLink、realpath 不变，只能靠链接计数识别）。
- `REVIEW.md`、`test_results.txt` 与源码一起过敏感扫描，任一处命中就中止，不写出 ZIP。
- 单个文件 2 MB、包总计 20 MB、审查说明 64 KB、测试日志 256 KB 上限。
- 清单里不写本机绝对路径，只写"已排除记忆根"这种状态。
- 扫描是正则，不能保证发现自然语言里的隐私；外发前仍需人工看清单。

详见 `docs/REVIEW_PACKAGE.md`。

## 已知限制

- 记忆是**明文 Markdown**，没有静态加密。依赖设备账号与磁盘保护，以及你自己的备份。
- 敏感扫描是正则，只能发现"长得像密钥"的东西。自然语言里的隐私它看不见，外发前必须人工看清单。
- 检索是逐文件匹配正文（O(n)），个人规模够用，规模变大再换。
- 共享只有权限开关占位，尚未实现逐条分享、来源标记与转发规则。

## 当前边界

已实现：单 Agent Markdown 记忆、可重建索引、关键词检索、跨 Agent 隔离、四类授权开关、本地审查包。

未实现（不在本切片内）：自动整理与摘要、时间/未来记忆、跨 Agent 分享卡、向量检索、DSH 插件挂载、备份导出。
