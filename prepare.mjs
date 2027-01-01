import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';

const project = resolve(process.argv[2] ?? '../AcctHub');
const root = resolve('.build');
const inputs = [
  'apps',
  'packages',
  'scripts',
  'package.json',
  'pnpm-lock.yaml',
  'pnpm-workspace.yaml',
  'tsconfig.json',
  'vitest.config.ts',
  'vitest.pg.config.ts',
];
const git = (repo, ...args) =>
  execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim();
const source = git(project, 'rev-parse', 'HEAD');
const build = git('.', 'rev-parse', 'HEAD');
for (const sha of [source, build]) assert.match(sha, /^[a-f\d]{40}$/);
assert.equal(JSON.parse(git(project, 'show', source + ':package.json')).name, 'accthub');
assert.equal(source, readFileSync('source-revision', 'utf8').trim(), '请先取出锁定版本的自部署源码');
if (process.env.SOURCE_SHA) assert.equal(source, process.env.SOURCE_SHA);
assert.equal(git('.', 'status', '--porcelain', '--untracked-files=normal'), '', '正式装配需要已提交的演示仓');
assert.ok(!existsSync('extension.patch'), '禁止覆盖公开源码');

function tree(repo, revision, paths, strip = 0) {
  const entries = new Map();
  for (const line of git(repo, 'ls-tree', '-rz', revision, '--', ...paths)
    .split('\0')
    .filter(Boolean)) {
    const match = /^100(?:644|755) blob ([a-f\d]{40})\t(.+)$/.exec(line);
    assert.ok(match, '不支持链接或嵌套仓库');
    const name = match[2].slice(strip);
    assert.ok(name && resolve(root, name).startsWith(root + sep), '文件必须在装配目录');
    entries.set(name, match[1]);
  }
  assert.ok(entries.size > 0);
  return entries;
}
const main = tree(project, source, inputs);
const extra = tree('.', build, ['overlay'], 8);
for (const name of extra.keys()) assert.ok(!main.has(name), '演示扩展不允许替换主仓文件 ' + name);
const expected = new Map([...main, ...extra]);
const hash = (name) => {
  const bytes = readFileSync(join(root, name));
  return createHash('sha1')
    .update('blob ' + bytes.length + '\0')
    .update(bytes)
    .digest('hex');
};
function list(path, rel = '') {
  if (!existsSync(path)) return [];
  assert.ok(!lstatSync(path).isSymbolicLink(), '装配目录不能是链接');
  if (!lstatSync(path).isDirectory()) return [rel];
  return readdirSync(path).flatMap((part) => list(join(path, part), rel + '/' + part));
}
// 仅回收上一版登记过、且字节未变的装配输入。保留依赖、独立产物、现场记录。
const files = join(root, '.input-files');
if (existsSync(root)) {
  assert.ok(!lstatSync(root).isSymbolicLink());
  assert.match(readFileSync(join(root, '.source-revision'), 'utf8').trim(), /^[a-f\d]{40}$/);
  const old = existsSync(files) ? new Map(JSON.parse(readFileSync(files, 'utf8'))) : new Map();
  const stale = [];
  for (const dir of [...inputs, 'wrangler.jsonc']) {
    for (const name of list(join(root, dir), dir)) {
      if (/^(?:apps\/web\/dist|scripts\/worker\/dist)\//.test(name)) continue;
      const current = hash(name);
      if (expected.get(name) === current) continue;
      assert.equal(old.get(name), current, '存在未登记或已修改输入 ' + name);
      if (!expected.has(name)) stale.push(name);
    }
  }
  for (const name of stale) unlinkSync(join(root, name));
} else mkdirSync(root);
const local = join(root, '.local-verification');
writeFileSync(local, '装配校验未完成\n');
function extract(repo, sha, paths, strip = 0) {
  const input = execFileSync('git', ['-C', repo, 'archive', '--format=tar.gz', sha, '--', ...paths], {
    maxBuffer: 32 * 1024 * 1024,
  });
  execFileSync('tar', ['-xzf', '-', ...(strip ? ['--strip-components=1'] : [])], { cwd: root, input });
}
extract(project, source, inputs);
extract('.', build, ['overlay'], 1);
for (const [name, id] of expected) assert.equal(hash(name), id, '源码内容不一致 ' + name);
writeFileSync(files, JSON.stringify([...expected]));
writeFileSync(join(root, '.source-revision'), source + '\n');
writeFileSync(join(root, '.overlay-revision'), build + '\n');
unlinkSync(local);
console.log('已核对两仓版本及装配输入', source, build, expected.size);
