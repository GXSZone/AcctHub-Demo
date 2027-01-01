import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { seal, validate } from './manifest.mjs';

const out = resolve('.build/candidate');
const meta = JSON.parse(readFileSync('.build/node/revision.json', 'utf8'));
if (existsSync(out)) {
  // 只替换此前生成且未被改写的候选目录。未知目录、混入私密文件或损坏的交付物均保留。
  const old = JSON.parse(readFileSync(out + '/revision.json', 'utf8'));
  validate(out, old.source, old.build, old.local);
  rmSync(out, { recursive: true });
}
mkdirSync(out + '/packages/database', { recursive: true });
for (const f of ['nginx.conf', 'compose.yaml']) copyFileSync('origin/' + f, out + '/' + f);
for (const f of ['api.mjs', 'revision.json']) copyFileSync('.build/node/' + f, out + '/' + f);
cpSync('.build/node/scripts', out + '/scripts', { recursive: true });
cpSync('.build/scripts/worker/dist', out + '/public', { recursive: true });
for (const name of readdirSync('.build/packages/database').filter((n) => /^\d{3}-[a-z-]+\.sql$/.test(n)))
  copyFileSync('.build/packages/database/' + name, out + '/packages/database/' + name);
seal(out);
console.log(
  '候选版本',
  meta.source,
  meta.build,
  '清单摘要',
  validate(out, meta.source, meta.build, meta.local)
);
