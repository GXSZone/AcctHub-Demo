import { build } from 'esbuild';
import { copyFileSync, cpSync, mkdirSync } from 'node:fs';

const out = '.build/origin';
mkdirSync(out + '/scripts', { recursive: true });
for (const file of ['nginx.conf','compose.yaml']) copyFileSync('origin/' + file, out + '/' + file);
copyFileSync('.build/railway/api.mjs', out + '/api.mjs');
cpSync('.build/scripts/worker/dist', out + '/public', {recursive:true});
cpSync('.build/packages/database', out + '/packages/database', {
  recursive:true, filter: path => !path.includes('.') || path.endsWith('database') || path.endsWith('.sql')
});
await build({
  entryPoints: ['.build/scripts/pg-migrate.mjs'], outfile: out + '/scripts/migrate.mjs',
  bundle: true, platform: 'node', target: 'node24', format: 'esm',
  banner: {js:"import { createRequire as localRequire } from 'node:module'; const require = localRequire(import.meta.url);"}
});
