import { build } from 'esbuild';
await build({
  entryPoints: ['.build/scripts/worker/render.mjs'],
  outfile: '.build/api.mjs',
  platform: 'node',
  target: 'node24',
  format: 'esm',
  bundle: true,
  packages: 'external',
});
