import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const source = readFileSync('.build/.source-revision', 'utf8').trim();
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
if (![revision, source].every(x => /^[0-9a-f]{40}$/.test(x))) throw new Error('无法确认源码版本');
mkdirSync('.build/railway', { recursive: true });
await build({
  entryPoints: ['.build/scripts/worker/railway.mjs'],
  outfile: '.build/railway/api.mjs',
  platform: 'node',
  target: 'node24',
  format: 'esm',
  banner: { js: "import { createRequire as localRequire } from 'node:module'; const require = localRequire(import.meta.url);" },
  bundle: true,
  define: { __SOURCE__: JSON.stringify(source), __BUILD__: JSON.stringify(revision) },
});
writeFileSync('.build/railway/Dockerfile', [
  'FROM node:24.19.0-alpine',
  'WORKDIR /app',
  'COPY api.mjs .',
  'USER node',
  'CMD ["node","--max-old-space-size=224","api.mjs"]',
  '',
].join('\n'));
