import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, unlinkSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { seal, validate } from './manifest.mjs';

const root = mkdtempSync(join(tmpdir(), 'accthub-demo-artifact-'));
const source = '1'.repeat(40),
  build = '2'.repeat(40);
const asset = join(root, 'public/assets/site-12345678.js');
try {
  for (const folder of ['scripts', 'public/assets', 'packages/database'])
    mkdirSync(join(root, folder), { recursive: true });
  for (const file of [
    'api.mjs',
    'compose.yaml',
    'nginx.conf',
    'preflight.sh',
    'scripts/migrate.mjs',
    'scripts/daily.mjs',
    'packages/database/001-first.sql',
  ])
    writeFileSync(join(root, file), 'fixture');
  writeFileSync(join(root, 'revision.json'), JSON.stringify({ source, build, local: false }));
  writeFileSync(join(root, 'public/index.html'), '<script src="/assets/site-12345678.js"></script>');
  assert.throws(() => seal(root));
  writeFileSync(asset, 'asset');
  seal(root);
  assert.equal(validate(root, source, build).length, 64);
  assert.throws(() => validate(root, source, 'f'.repeat(40)));
  assert.throws(() => validate(root, source, build, true));
  writeFileSync(asset, 'changed');
  assert.throws(() => validate(root, source, build));
  unlinkSync(asset);
  assert.throws(() => validate(root, source, build));
  writeFileSync(asset, 'asset');
  writeFileSync(join(root, 'public/old.js'), 'stale');
  assert.throws(() => validate(root, source, build));
  console.log('资源缺失、版本不符、文件被替换和旧资源残留均会阻断切换');
} finally {
  rmSync(root, { recursive: true, force: true });
}
