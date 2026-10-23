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

## 五道检查

1. **白名单**：只有 `--include` 指定的路径进包，绝不做"先打包整个项目再删敏感文件"。
2. **记忆根隔离**：记忆根位于项目目录内 → 直接拒绝打包。
3. **排除规则**：`.env`、`*.pem/key`、`.git`、`node_modules`、`memories/`、`AgentMemory/`、`review_outbox/` 等命中即报错（显式指定也报错）。
4. **敏感扫描**：API key、GitHub token、AWS key、私钥块、`key = "..."`、Cookie 头。命中默认中止，不生成 ZIP。
5. **写入后复核**：重新打开 ZIP 读中央目录，逐条核对文件名与预期一致，并确认没有排除项漏进去。

`allowSensitive: true` 只用于"人工看过了，确实是测试夹具"的情况，包里会把该文件标记为 `flagged`。

## 上传前请你确认

- [ ] 不含 API Key、令牌、Cookie、密码
- [ ] 不含私人记忆原文、个人资料、生产数据
- [ ] 包内文件都与本次审查直接相关
- [ ] 看过 `MANIFEST.json` 与旁车里的 `zip_entries`，而不是只看目录
- [ ] 你明确同意外发本次审查包

扫描通过**不等于**"保证无隐私"：它只是几组正则，不能识别自然语言里的个人信息。
