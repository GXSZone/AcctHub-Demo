import { createHash } from 'node:crypto';
import { pageHeaders } from '../overlay/scripts/worker/private-origin.ts';
import {
  writeFileSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
} from 'node:fs';
import { resolve } from 'node:path';
import { seal, validate } from './manifest.mjs';

const web = '.build/scripts/worker/dist';
const document = readFileSync(web + '/index.html', 'utf8');
const scripts = [...document.matchAll(/<script>([\s\S]*?)<\/script>/g)];
if (scripts.length !== 1 || /fonts\.(?:googleapis|gstatic)\.com/i.test(document))
  throw new Error('入口脚本或字体来源不符');
const digest = createHash('sha256').update(scripts[0][1]).digest('base64');
if (!pageHeaders['Content-Security-Policy'].includes("'sha256-" + digest + "'"))
  throw new Error('主题脚本摘要未在内容安全策略中登记');
writeFileSync(
  web + '/_headers',
  '/*\n' +
    Object.entries(pageHeaders)
      .map(([k, v]) => '  ' + k + ': ' + v)
      .join('\n') +
    '\n'
);
const out = resolve('.build/candidate');
const meta = JSON.parse(readFileSync('.build/node/revision.json', 'utf8'));
if (existsSync(out)) {
  // 只替换此前生成且未被改写的候选目录。未知目录、混入私密文件或损坏的交付物均保留。
  const old = JSON.parse(readFileSync(out + '/revision.json', 'utf8'));
  validate(out, old.source, old.build, old.local);
  rmSync(out, { recursive: true });
}
mkdirSync(out + '/packages/database', { recursive: true });
for (const f of ['nginx.conf', 'compose.yaml', 'preflight.sh']) copyFileSync('origin/' + f, out + '/' + f);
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
