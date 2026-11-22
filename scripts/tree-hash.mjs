#!/usr/bin/env node
/**
 * 计算「tracked 源码树」的规范摘要，用于证明两个环境测试的是同一份代码。
 *
 * 算法（必须两端一致，改动即破坏可比性）：
 *   1. 取 tracked 文件清单（git ls-files；无 git 时解析 .git/index，二者等价）
 *   2. 排除 docs/pnpm-verify.txt（它记录本摘要，自指会发散）
 *   3. 每个文件算 sha256，拼成 "<sha256>  <path>"（两个空格，LF）
 *   4. 按整行字节序排序，用 "\n" 连接（末尾不加换行），对结果再算 sha256
 *
 * 输出 JSON：
 *   { algorithm, files, excluded, source_sha256, dirty }
 *   dirty 仅在解析 .git/index 时给出：工作区与索引记录（mtime/size）不一致的文件数，
 *   非 0 表示“工作区不是从头干净导出的”，此时摘要不可用于跨环境比对。
 *
 * 用法：
 *   node scripts/tree-hash.mjs [--root <dir>] [--exclude <path>]...

 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';

const ALGORITHM = 'sha256(tree of "<sha256>  <path>" sorted, LF-joined)';
const DEFAULT_EXCLUDES = ['docs/pnpm-verify.txt'];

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

function fromGit(root) {
  const result = spawnSync('git', ['-C', root, 'ls-files', '-z'], { encoding: 'buffer' });
  if (result.error || result.status !== 0) return null;
  const text = result.stdout.toString('utf8');
  if (text.length === 0) return [];
  return text.split('\0').filter(Boolean);
}

/**
 * 解析 .git/index（版本 2/3）。仅在缺少 git 二进制时使用。
 * 返回 { paths, dirty }。
 */
function fromIndex(root) {
  const index = readFileSync(join(root, '.git', 'index'));
  if (index.subarray(0, 4).toString('latin1') !== 'DIRC') throw new Error('not a git index');
  const version = index.readUInt32BE(4);
  const count = index.readUInt32BE(8);
  if (version !== 2 && version !== 3) throw new Error(`unsupported git index version ${version}`);
  const paths = [];
  let dirty = 0;
  let pos = 12;
  for (let i = 0; i < count; i += 1) {
    const mtimeSec = index.readUInt32BE(pos + 8);
    const size = index.readUInt32BE(pos + 36);
    const flags = index.readUInt16BE(pos + 60);
    const header = 62 + (flags & 0x4000 ? 2 : 0);
    const start = pos + header;
    const end = index.indexOf(0, start);
    const path = index.subarray(start, end).toString('utf8');
    paths.push(path);
    try {
      const st = statSync(join(root, path.replaceAll('/', sepOf(root))));
      if (Math.floor(st.mtimeMs / 1000) !== mtimeSec || st.size !== size) dirty += 1;
    } catch {
      dirty += 1; // 索引里有、工作区没有
    }
    const total = end - pos + 1;
    pos = pos + total + ((8 - (total % 8)) % 8);
  }
  return { paths, dirty };
}

function sepOf(root) {
  return root.includes('\\') ? '\\' : '/';
}

function main() {
  const { root, excludes } = parseArgs(process.argv.slice(2));
  let paths;
  let dirty;
  const gitPaths = fromGit(root);
  if (gitPaths) {
    paths = gitPaths;
    dirty = null;
  } else {
    const parsed = fromIndex(root);
    paths = parsed.paths;
    dirty = parsed.dirty;
  }

  const excluded = paths.filter((p) => excludes.includes(p));
  const kept = paths.filter((p) => !excludes.includes(p)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const lines = kept.map((p) => {
    const bytes = readFileSync(join(root, p.replaceAll('/', sepOf(root))));
    return `${createHash('sha256').update(bytes).digest('hex')}  ${p}`;
  });
  lines.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const digest = createHash('sha256').update(lines.join('\n')).digest('hex');

  console.log(
    JSON.stringify(
      {
        algorithm: ALGORITHM,
        root,
        files: kept.length,
        excluded,
        source_sha256: digest,
        dirty,
      },
      null,
      2,
    ),
  );
}

main();
