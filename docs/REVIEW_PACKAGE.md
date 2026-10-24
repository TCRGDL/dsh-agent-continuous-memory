# 本地审查包流程

计划书 v0.3 取消了"GitHub 作为必经中转站"。代码审查改由本地打包 + 用户手动上传完成。

## 流程

```text
本地开发 → 本地测试 → 生成审查包 → 你检查清单 → 上传给审查方
        → 审查意见 → 本地修复 → 重测 → （必要时）下一版审查包
```

打包器**只写本地文件**，没有任何上传代码。真正的外发动作由你做。

## 生成

```bash
node src/cli.ts pack \
  --project . \
  --out review_outbox \
  --include src,tests,package.json \
  --review docs/REVIEW_TEMPLATE.md \
  --test-results .artifacts/test-output.txt
```

输出：

- `review_package_YYYYMMDD_NNN.zip`
- `review_package_YYYYMMDD_NNN.manifest.json`（旁车：包含 ZIP 实际条目清单）

包内结构：

```text
REVIEW.md            # 本次目标与审查重点
changed_files/...    # 只含明确选中的文件
test_results.txt     # 实际测试输出（原样）
MANIFEST.json        # 每个文件的字节数、sha256、扫描状态
```

## 七道检查

1. **白名单**：只有 `--include` 指定的路径进包，绝不做"先打包整个项目再删敏感文件"。
2. **拒绝链接**：符号链接与目录联接一律拒绝，并对项目根、记忆根、输出目录、每个文件解析真实路径后再判包含关系；读取前再验证一次。硬链接（`nlink > 1`）同样拒绝——`lstat` 不会把它报成符号链接，`realpath` 也不变，只能靠链接计数识别。项目里一个指向记忆目录的 junction 或硬链接不能变成后门。
3. **记忆根隔离**：记忆根位于项目目录内 → 直接拒绝打包。
4. **排除规则**：`.env`、`*.pem/key`、`.git`、`node_modules`、`memories/`、`AgentMemory/`、`review_outbox/`、`.artifacts/` 等命中即报错（显式指定也报错，不能靠 `allowSensitive` 绕过）。
5. **敏感扫描**：API key、GitHub token、AWS key、私钥块、`key = "..."`、Cookie 头。**`REVIEW.md` 与 `test_results.txt` 一起扫**，任一处命中默认中止，不生成 ZIP。
6. **体积上限**：单文件 2 MB、总计 20 MB、审查说明 64 KB、测试日志 256 KB。
7. **输出安全**：创建输出目录前先解析最近的已存在祖先，拒绝经过链接或别名的路径；ZIP 与旁车清单都用排他创建（`O_EXCL`），已存在就换下一个序号，绝不覆盖；旁车写不出来时删除刚生成的 ZIP，不留半成品。
8. **写入后复核**：重新打开 ZIP 读中央目录，逐条核对文件名与预期一致，并确认没有排除项漏进去。

清单里不写本机绝对路径：只有 `memory_root_excluded: true` 这类状态，避免把用户名和目录布局随包外发。

`--allow-flagged <paths> --allow-reason <text>` 是逐文件白名单：只放行你点名的那些命中，理由写进包内 `MANIFEST.json`，CLI 也会打印警告。它不能一次性关掉扫描。

## 上传前请你确认

- [ ] 不含 API Key、令牌、Cookie、密码
- [ ] 不含私人记忆原文、个人资料、生产数据
- [ ] 包内文件都与本次审查直接相关
- [ ] 看过 `MANIFEST.json` 与旁车里的 `zip_entries`，而不是只看目录
- [ ] 你明确同意外发本次审查包

扫描通过**不等于**"保证无隐私"：它只是几组正则，不能识别自然语言里的个人信息。
