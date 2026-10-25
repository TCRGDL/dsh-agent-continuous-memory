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

## 依赖

**运行时：零第三方依赖。** 只使用 Node 标准库（`node:fs` / `node:path` / `node:crypto` / `node:test`），
因此在没有 `node_modules` 的机器上也能直接跑测试与 CLI。

**开发期：需要两个工具依赖。** 仅用于静态类型检查，不进入运行时：

```bash
pnpm install --frozen-lockfile   # typescript 5.9.3 + @types/node 22.20.5
pnpm typecheck                   # tsc --noEmit
```

包管理器统一为 **pnpm 11.28.5**（`packageManager` 字段已固定），`pnpm-lock.yaml` 是唯一权威锁文件。

选 `@types/node@22` 是因为项目最低支持 Node 22.18；类型声明跟最低版本走，才不会被更高版本才有的 API 悄悄放进来。

Node 版本要求：`>= 22.18`（原生 TypeScript 类型擦除；Node 22.16 需加 `--experimental-strip-types`）。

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

存储层同样不信任文件系统：`agents/<id>`、`memories` 各级目录每次读写前都会被逐级核验，链接、junction、别名路径一律拒绝；记忆文件用 `O_EXCL` 创建；索引通过随机临时文件 + 原子替换写入；删除前先读回并校验归属。这样即使有人把 A 的目录替换成指向 B 的链接，A 也无法读、写或删 B 的记忆。

权限：POSIX 上新目录是 `0700`、新文件是 `0600`（umask 只能收紧、不能放宽），所以同一台多用户机器上的其他账户读不到记忆。**Windows 不做模拟**——新文件继承父目录 ACL，这是平台差异，不是缺陷；要限制访问请调整记忆根目录的 ACL。已存在的文件不会被静默 `chmod`。

本机当前布局：

```text
H:\workwork\agent_individual_continuous_memory_system\   # 代码、文档、审查包、测试产物
H:\workwork\AgentMemory\                                  # 记忆数据（AGENT_MEMORY_ROOT 指向这里）
```

## 用法

```bash
node src/cli.ts init    --agent agent_a
node src/cli.ts write   --agent agent_a --kind lesson --title "标题" --source conv-1 \
                        --content-class distilled --body "正文"
node src/cli.ts list    --agent agent_a
node src/cli.ts search  --agent agent_a --query 关键词
node src/cli.ts read    --agent agent_a --id mem-20261023-124121-f80a00
node src/cli.ts reindex --agent agent_a
node src/cli.ts policy  --set allowCloudContext=true
```

`--content-class` 是**必填**的：

- `distilled`：Agent 自己整理的摘要，受一般云端开关约束。
- `raw`：逐字对话，另需 `allowRawConversationEgress`。

不写、写错都会直接失败。核心 API `create()` 同样要求这个字段——默认值是这条路线上最危险的东西，所以没有默认值。

旧版本写入的卡片没有这个字段，读取时**一律按 `raw` 处理**：无法证明它是摘要，就不能替它猜"安全"。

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
pnpm test                     # = node --test（自动发现 tests/*.test.ts）
node scripts/run-tests.ts     # 单进程兜底：某些受限环境下 --test 无法 spawn 子进程
pnpm typecheck                # 静态类型检查（需要先 pnpm install）
```

测试通过不等于类型正确，两者分开跑、分开记录。

当前 95 个测试（本机 92 通过、3 跳过），覆盖：写入/读取/删除、跨 Agent 隔离（目录与文件链接、伪造归属）、索引重建/损坏恢复/元数据篡改检测、**扫描遇 I/O 错误中止且不覆盖旧索引**、**完整性 issue 阻断重建并说明原因**、**写入前健康检查与失败回滚**、**隔离式删除与崩溃恢复**、授权闸门与撤销即时生效、策略目录链接、内容分类缺失拒绝、审查包白名单/链接拒绝/排他输出/敏感扫描/回读校验、整块写入与失败清理、POSIX 文件权限。

跳过项：Windows 文件符号链接（需管理员）、两项 POSIX 权限断言（Windows 无 mode 语义）。

扫描把问题分成两级：

| 级别 | 例子 | 处理 |
| --- | --- | --- |
| `data` | front matter 坏了、ID 与文件名不一致 | 记入 `issues`，其余照常索引 |
| `integrity` | 卡片是链接/硬链接、归属别的 Agent、读取中被替换 | 记入 `issues`，但**拒绝重建索引**，旧索引原样保留 |

其余任何文件系统错误（`EACCES`、`EIO`、`ELOOP`、`ENOTDIR`、`EINVAL`、`ESTALE`……）直接中止扫描。三种入口（`rebuildIndex`、`ensureIndex`、`indexIsFresh`）遵循同一规则；被拒绝时抛 `IntegrityError`，`details` 里逐条列出文件名与原因。

## 写入一致性

`create()` 在写完输入校验、真正落盘之前先扫描一遍库：有 `integrity` issue 就抛 `IntegrityError` 并且**一张卡都不写**；扫描遇到文件系统错误同样中止；只有 `data` 级问题不阻止写入。`remove()` 同样先检查，避免"卡删了、索引重建失败"。

写入之后如果读回或索引更新失败：

- 能确认是本次创建的文件 → 按 `dev+ino` 删掉它，保留旧索引，抛原始错误
- 无法确认（文件被替换、删除失败）→ 抛 `PartialCommitError`，带 `memoryId`，明确说明"卡可能仍在磁盘上，但索引未更新"

这不是事务，只是把失败状态说清楚；检查与写入之间的竞态没有被消除，也没有为了"看起来原子"再引入新的文件系统操作。

## 删除：隔离式删除

`remove()` 不再直接 `unlink`，而是三步：

1. **暂存**：把卡片 `rename` 到 `agents/<id>/quarantine/`，先把记录写进 `deletion-journal.json`（含 `dev+ino`），再移动；移动后核对身份，不符则尝试移回
2. **提交**：重建索引并原子替换 `index.json`；只有这一步成功，删除才算逻辑完成
3. **清理**：按身份删除隔离文件并移除日志记录

失败语义：

- 索引提交失败 → 尝试把卡移回原位并核对身份；成功则抛原始错误、旧索引不变；失败则保留隔离文件与日志，抛 `PartialCommitError`（带 `memoryId`）
- 索引已提交但清理失败 → 日志保留 `phase: "indexed"`，卡片不再出现在索引/搜索/上下文里，`pendingDeletions()` 能看到待清理项
- 进程中途退出 → 下次 `init()` 调 `recoverDeletions()`：`staged` 的尝试恢复（原路径被占用或身份不符则保留并报告），`indexed` 的继续清理

隔离目录 `quarantine/` 不参与扫描、索引、搜索、模型上下文，也被审查打包器排除。

**这不是原子删除**：检查、`rename`、清理之间仍有竞态，日志只保证"下次能判断该恢复还是继续清理"，不保证任何时刻崩溃都无中间态。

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
- **不防御拥有同等文件系统权限的任意代码**：这套隔离是路径与 API 层面的，不是操作系统沙箱。用户把 A 的内容粘进 B 的卡片，也不会被自动识别。
- 别名路径（NTFS 8.3 短名、`subst`、UNC、卷挂载点）没有逐一枚举；`realpath` 与链接计数是纵深防御，不是形式化证明。
- TOCTOU 窗口已用"打开句柄 + fstat 复核 + 从同一句柄读取"收紧，但仍不是在内核层面原子化。
- 明文 Markdown，无静态加密；OS 文件权限（`0600`）只挡别的本地账户，挡不住同账户下的恶意程序。
- Windows 不设置 mode 位：新文件继承父目录 ACL，需要限制请自行调整记忆根目录权限。
- 硬链接检查会误伤合法的多链接文件（构建产物、部分包管理器布局）。
- 记忆 ID 只接受 4 位（早期）或 6 位（当前）后缀，其它长度一律视为非法文件名。
- `--allow-flagged` 是逐文件白名单，必须同时给出理由，并写入包内清单；它不是"关闭扫描"。
- 检索是逐文件匹配正文（O(n)），个人规模够用，规模变大再换。
- 共享只有权限开关占位，尚未实现逐条分享、来源标记与转发规则。

## 当前边界

已实现：单 Agent Markdown 记忆、可重建索引、关键词检索、跨 Agent 隔离、四类授权开关、本地审查包。

未实现（不在本切片内）：自动整理与摘要、时间/未来记忆、跨 Agent 分享卡、向量检索、DSH 插件挂载、备份导出。
