# Workspace（自留地）

这个目录是 Agent 的自由文件区，不属于结构化记忆。

- 不进入 `index.json`；
- 不被 `memory_search` 返回；
- 可以放技能、长文、手册、随笔和旧记录；
- Backup 包含整个 `workspace/`，恢复时一起恢复；
- Export 不包含 `workspace/`。

```text
skills/    技术教训
notes/     随笔与旧记录
manuals/   操作手册
archive/   旧文件归档
```

项目状态和关键决定不要写这里，写 `entries/`。
