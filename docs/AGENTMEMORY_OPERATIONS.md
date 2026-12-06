# AgentMemory 操作手册

> 适用：Feiyu 当前真实仓库与 DSH 插件。  
> 原则：日常只写 Entry；备份由插件负责；恢复是低频操作，必须按步骤走。

## 1. 路径与职责

| 路径 | 用途 |
|---|---|
| `C:\Users\13537\AgentMemory\feiyu` | 真实记忆仓库，唯一权威副本 |
| `C:\Users\13537\AppData\Roaming\AgentMemory\host` | Host 的 preset / session 绑定 |
| `H:\AgentMemoryBackups\feiyu` | 插件自动备份目录 |
| `F:\AgentMemoryBackups\feiyu` | U 盘离线副本 |
| `H:\workwork\.agentmemory-lab\test_feiyu` | 实验 Agent，不写入真实记忆 |

不要直接编辑 `index.json`、`contracts/` 或 `tombstones/`。  
不要手工删除墓碑。

## 2. 日常备份

插件设置：

```text
设置 -> AgentMemory
```

当前配置：

```text
启用自动备份：开
备份目录：H:\AgentMemoryBackups\feiyu
保留份数：0（全部保留）
启动检查间隔：24 小时
每日时间：03:00
```

行为：

- Host 会遍历所有已绑定仓库，每个仓库各写一份备份；
- DSH 启动时检查每个仓库最近备份是否超过 24 小时；
- 超过则立即补备份；
- 每天 03:00 尝试备份全部仓库；
- 新包必须 verify 通过，才更新对应仓库的 `latest-<agent_id>.json`；
- 备份失败不会动旧包。

## 3. 手动备份

### 3.1 设置页按钮

打开：

```text
设置 -> AgentMemory -> 备份
```

切到 `备份` 选项卡，在备份配置下方单独一行点：

```text
立即进行一次手动备份
```

条件：

- `启用自动备份` 必须打开；
- 备份目录必须在 H 盘在线时可写；
- 点击会先保存当前表单，再发送一次性 `backup.request` 标记；
- Host 在一秒内检测，并对**所有已绑定仓库**执行强制备份；
- 请求被接受后按钮旁显示 `备份已完成`；这是操作提示，不是对 ZIP 的二次校验；
- 以 H 目录里每个仓库新出现的 ZIP 和对应的 `latest-<agent_id>.json` 为最终结果；
- 需要严格确认时，运行下方 `repo verify`。

它不会绕过 `verify`，也不会删除旧包；备份失败时不会更新对应仓库的 `latest-<agent_id>.json`。

### 3.2 CLI 备用

立即做一份 H 盘备份：

```powershell
cd H:\workwork\agent_individual_continuous_memory_system
node scripts/backup-repo.ts `
  --repo C:\Users\13537\AgentMemory\feiyu `
  --out H:\AgentMemoryBackups\feiyu `
  --keep 0
```

验证：

```powershell
node src/cli.ts repo verify --file H:\AgentMemoryBackups\feiyu\<最新 zip>
```

做 U 盘离线副本：

```powershell
node scripts/backup-repo.ts `
  --repo C:\Users\13537\AgentMemory\feiyu `
  --out F:\AgentMemoryBackups\feiyu `
  --keep 0
```

只备份、不恢复。

## 4. 恢复

恢复是低频操作。先确认：

- DSH 已关闭，或至少没有会话在写记忆；
- 备份包来自 `<repo>` 或可信副本；
- 恢复目标是一个**新目录**，不要覆盖当前仓库。

### 4.1 选择并验证备份

```powershell
cd H:\workwork\agent_individual_continuous_memory_system
node src/cli.ts repo verify --file <backup.zip>
```

必须看到：

```text
valid: true
```

验证失败就换一份，不要强行恢复。

### 4.2 恢复到新目录

```powershell
node src/cli.ts repo restore `
  --file <backup.zip> `
  --repo C:\Users\13537\AgentMemory\feiyu-restore-YYYYMMDD `
  --current C:\Users\13537\AgentMemory\feiyu
```

要点：

- `--repo` 必须是尚不存在的新目录；
- `--current` 提供当前仓库的墓碑，防止旧备份把已删除 Entry 复活；
- 不带 `--current` 时，CLI 会警告，旧备份可能复活已删除项。

### 4.3 校验恢复结果

```powershell
node src/cli.ts repo check --repo C:\Users\13537\AgentMemory\feiyu-restore-YYYYMMDD
```

确认：

```text
valid: true
entries: <预期条数>
tombstones: <预期条数>
```

再抽查：

```powershell
node src/cli.ts repo show --repo C:\Users\13537\AgentMemory\feiyu-restore-YYYYMMDD
```

P0/P1 文件必须是恢复后的版本。

### 4.4 切换到恢复仓库

推荐整目录替换，保持 preset 路径不变：

```powershell
# 1. 关闭 DSH

# 2. 保留旧仓库作回滚
Rename-Item `
  -LiteralPath C:\Users\13537\AgentMemory\feiyu `
  -NewName feiyu-old-YYYYMMDD

# 3. 恢复仓库改为正式路径
Rename-Item `
  -LiteralPath C:\Users\13537\AgentMemory\feiyu-restore-YYYYMMDD `
  -NewName feiyu
```

启动 DSH 后确认：

```text
设置 -> AgentMemory
memory_context 能返回 P0/P1
memory_search 能看到预期条目
```

如果恢复失败，反向改名：

```powershell
Rename-Item -LiteralPath C:\Users\13537\AgentMemory\feiyu -NewName feiyu-failed-YYYYMMDD
Rename-Item -LiteralPath C:\Users\13537\AgentMemory\feiyu-old-YYYYMMDD -NewName feiyu
```

### 4.5 不要做的事

- 不要把恢复包直接解压覆盖当前 `feiyu`；
- 不要跳过 `repo check`；
- 不要删除旧仓库，先保留至少一次成功启动；
- 不要用没有 `--current` 的旧备份去恢复；
- 不要手工改 `index.json` 或墓碑来“修”一致性问题。

## 5. 常见问题

### 备份目录被拔掉

插件备份会失败并记日志；真实仓库不受影响。插回后下次启动检查或每日定时会补跑。

### `repo check` 报墓碑与 Entry 共存

说明上次删除在写墓碑后、删 Entry 前中断。运行：

```powershell
node src/cli.ts repo gc --repo C:\Users\13537\AgentMemory\feiyu
```

`gc` 只删除与墓碑 hash 一致的隐藏 Entry；hash 不一致会拒绝删除。

### verify 失败

不要恢复。换一份更早的备份，或从 F 盘离线副本重试。

### DSH 启动时备份失败

检查：

- `H:\AgentMemoryBackups\feiyu` 是否存在且可写；
- H 盘是否在线；
- 插件设置中的备份目录是否仍然是该路径。
