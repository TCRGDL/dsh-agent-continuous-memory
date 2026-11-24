#!/usr/bin/env node
/**
 * 计算「tracked 源码树」的规范摘要，用于证明两个环境测试的是同一份代码。
 *
 * 为什么按 git blob 而不是工作区字节：
 *   Windows 的 core.autocrlf 会把检出的 LF 换成 CRLF，同一提交在两个平台的工作区字节
 *   不同。blob 内容是提交时归一化后的字节，两边一致，因此摘要必须建立在 blob 上。
 *
 * 算法（两端必须一致，改动即破坏可比性）：
 *   1. `git ls-files -s -z` 取 tracked 清单与每个文件的 blob sha
 *   2. 排除 docs/pnpm-verify.txt（它记录本摘要，自指会发散）
 *   3. `git cat-file --batch` 取每个 blob 的内容，算 sha256
 *   4. 拼成 "<sha256>  <path>"，按整行字节序排序，"\n" 连接（末尾不加换行）
 *   5. 对结果再算 sha256
 *
 * 输出 JSON：{ algorithm, files, excluded, source_sha256, commit, dirty }
 *   dirty 来自 `git status --porcelain`：非空表示工作区与 HEAD 不一致，
 *   此时摘要描述的是工作区状态，不应作为跨环境证据。
 *
 * 用法：
 *   node scripts/tree-hash.mjs [--root <dir>] [--exclude <path>]...
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';

const ALGORITHM =
  'sha256(tree of "<sha256 of git blob>  <path>" sorted, LF-joined)';
const DEFAULT_EXCLUDES = [
  'docs/pnpm-verify.txt',
  'docs/linux-ci.txt',
  'STAGE1B_02_DELIVERY.md',
  'STAGE1B_02_TEST_MATRIX.md',\n  'STAGE1B_03_DELIVERY.md',\n  'STAGE1B_03_TEST_MATRIX.md',
  '.github/workflows/stage1b2-linux.yml',
];

function parseArgs(argv) {
  const out = { root: process.cwd(), excludes: [...DEFAULT_EXCLUDES] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--root') out.root = resolve(argv[++i]);
    else if (arg === '--exclude') out.excludes.push(argv[++i]);
    else if (arg === '--help') {
      console.log('usage: node scripts/tree-hash.mjs [--root <dir>] [--exclude <path>]...');
      process.exit(0);
    } else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

function git(root, args, input) {
  const result = spawnSync('git', ['-C', root, ...args], {
    encoding: 'buffer',
    input,
    maxBuffer: 512 * 1024 * 1024,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${String(result.stderr ?? result.error)}`);
  }
  return result.stdout;
}

function listTracked(root) {
  const raw = git(root, ['ls-files', '-s', '-z']).toString('utf8');
  if (raw.length === 0) return [];
  return raw
    .split('\0')
    .filter(Boolean)
    .map((entry) => {
      const tab = entry.indexOf('\t');
      const [mode, sha, stage] = entry.slice(0, tab).split(' ');
      if (stage !== '0') throw new Error(`unmerged index entry: ${entry}`);
      return { mode, sha, path: entry.slice(tab + 1) };
    });
}

/** 一次 `git cat-file --batch` 取回全部 blob 内容，按输入顺序返回 Buffer。 */
function readBlobs(root, shas) {
  if (shas.length === 0) return [];
  const out = git(root, ['cat-file', '--batch'], Buffer.from(shas.join('\n') + '\n', 'utf8'));
  const blobs = [];
  let pos = 0;
  for (let i = 0; i < shas.length; i += 1) {
    const newline = out.indexOf(0x0a, pos);
    const header = out.subarray(pos, newline).toString('utf8');
    const parts = header.split(' ');
    if (parts[1] !== 'blob') throw new Error(`unexpected object: ${header}`);
    const size = Number(parts[2]);
    const start = newline + 1;
    blobs.push(out.subarray(start, start + size));
    pos = start + size + 1; // 记录尾部的 LF
  }
  return blobs;
}

function main() {
  const { root, excludes } = parseArgs(process.argv.slice(2));

  const tracked = listTracked(root);
  const kept = tracked
    .filter((entry) => !excludes.includes(entry.path))
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  const blobs = readBlobs(root, kept.map((entry) => entry.sha));
  const lines = kept.map((entry, index) => {
    const digest = createHash('sha256').update(blobs[index]).digest('hex');
    return `${digest}  ${entry.path}`;
  });
  lines.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const sourceSha256 = createHash('sha256').update(lines.join('\n')).digest('hex');

  const commit = git(root, ['rev-parse', 'HEAD']).toString('utf8').trim();
  const dirty = git(root, ['status', '--porcelain=v1']).toString('utf8').trim();

  console.log(
    JSON.stringify(
      {
        algorithm: ALGORITHM,
        files: kept.length,
        excluded: tracked.filter((entry) => excludes.includes(entry.path)).map((entry) => entry.path),
        commit,
        source_sha256: sourceSha256,
        dirty: dirty === '' ? null : dirty.split('\n').length + ' path(s) differ from HEAD',
      },
      null,
      2,
    ),
  );
}

main();
