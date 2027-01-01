import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';

const source = readFileSync('.build/.source-revision', 'utf8').trim();
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (![revision, source].every((x) => /^[a-f0-9]{40}$/.test(x))) throw new Error('无法确认源码版本');
const local = existsSync('.build/.local-verification');
if (
  !local &&
  (readFileSync('.build/.overlay-revision', 'utf8').trim() !== revision ||
    readFileSync('source-revision', 'utf8').trim() !== source ||
    execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim())
)
  throw new Error('构建输入与锁定的提交不符');
const files = readdirSync('.build/packages/database')
  .filter((name) => name.endsWith('.sql'))
  .sort();
const manifest = files.map(
  (name) =>
    name +
    ':' +
    createHash('sha256')
      .update(readFileSync('.build/packages/database/' + name, 'utf8').replaceAll('\r\n', '\n'))
      .digest('hex')
);
const digest = createHash('sha256').update(manifest.join('\n')).digest('hex');
const dir = '.build/node';
mkdirSync(dir + '/scripts', { recursive: true });
for (const [sourceFile, target] of [
  ['worker/node', 'api'],
  ['pg-migrate', 'scripts/migrate'],
  ['worker/daily', 'scripts/daily'],
]) {
  await build({
    entryPoints: ['.build/scripts/' + sourceFile + '.mjs'],
    outfile: dir + '/' + target + '.mjs',
    platform: 'node',
    target: 'node24',
    format: 'esm',
    banner: {
      js: "import { createRequire as localRequire } from 'node:module'; const require = localRequire(import.meta.url);",
    },
    bundle: true,
    define: {
      __SOURCE__: JSON.stringify(source),
      __BUILD__: JSON.stringify(revision),
      __SCHEMA__: JSON.stringify({ count: files.length, digest }),
    },
  });
}
writeFileSync(dir + '/revision.json', JSON.stringify({ source, build: revision, local }) + '\n');
