import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, lstatSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function files(root, rel = '') {
  const records = [];
  for (const entry of readdirSync(join(root, rel), { withFileTypes: true })) {
    const name = rel + entry.name;
    if (name === 'SHA256SUMS') continue;
    if (!/^[\w./-]+$/.test(name) || entry.isSymbolicLink()) throw new Error('候选目录包含不允许的路径');
    if (entry.isDirectory()) {
      records.push(...files(root, name + '/'));
      continue;
    }
    if (
      !entry.isFile() ||
      !/^(?:public\/(?!\.)[\w./-]+|api\.mjs|revision\.json|compose\.yaml|nginx\.conf|preflight\.sh|scripts\/(?:daily|migrate)\.mjs|packages\/database\/\d{3}-[a-z-]+\.sql)$/.test(
        name
      )
    )
      throw new Error('候选目录包含未登记文件');
    const hash = createHash('sha256')
      .update(readFileSync(join(root, name)))
      .digest('hex');
    records.push(hash + '  ' + name);
  }
  return records;
}
export function seal(root) {
  for (const f of [
    'api.mjs',
    'scripts/migrate.mjs',
    'scripts/daily.mjs',
    'revision.json',
    'compose.yaml',
    'nginx.conf',
    'preflight.sh',
    'public/index.html',
  ]) {
    if (!lstatSync(join(root, f)).isFile()) throw new Error('缺少发布文件 ' + f);
  }
  const html = readFileSync(join(root, 'public/index.html'), 'utf8');
  const assets = [...html.matchAll(/(?:src|href)="\/(assets\/[\w.-]+\.(?:css|js))"/g)];
  if (!assets.length) throw new Error('没有页面入口资源');
  for (const [, asset] of assets)
    if (!lstatSync(join(root, 'public', asset)).isFile()) throw new Error('入口资源缺失');
  const list = files(root).sort();
  if (!list.some((line) => line.includes('  packages/database/'))) throw new Error('没有迁移清单');
  writeFileSync(join(root, 'SHA256SUMS'), list.join('\n') + '\n', { flag: 'wx' });
}
export function validate(root, source, build, local = false) {
  const rev = JSON.parse(readFileSync(join(root, 'revision.json'), 'utf8'));
  if (rev.source !== source || rev.build !== build || rev.local !== local)
    throw new Error('源码、演示版本或装配模式不一致');
  const list = readFileSync(join(root, 'SHA256SUMS'), 'utf8');
  if (files(root).sort().join('\n') + '\n' !== list) throw new Error('发布资源不完整');
  return createHash('sha256').update(list).digest('hex');
}
