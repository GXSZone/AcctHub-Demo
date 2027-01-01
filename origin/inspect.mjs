import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { validate } from './manifest.mjs';
import { verify } from '../.build/scripts/worker/verify.mjs';
import { classicBrowser } from '../.build/scripts/worker/classic-browser.mjs';

const target = { preview: 'accthub-demo-rc', public: 'accthub-demo' }[process.argv[2]];
assert.equal(typeof target, 'string', '只允许 preview 或 public');
const origin = 'https://' + target + '.gxszone.workers.dev';
const source = readFileSync('source-revision', 'utf8').trim();
const build = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
assert.equal(readFileSync('.build/.source-revision', 'utf8').trim(), source);
assert.equal(readFileSync('.build/.overlay-revision', 'utf8').trim(), build);
const candidate = '.build/candidate';
const local = existsSync(candidate);
if (local) console.log('待核对清单', validate(candidate, source, build));
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function get(path, cache) {
  const started = performance.now();
  const r = await fetch(origin + path, { redirect: 'manual', signal: AbortSignal.timeout(24000) });
  assert.equal(r.status, 200, path);
  assert.match(r.headers.get('cache-control') ?? '', cache);
  assert.equal(r.headers.has('set-cookie'), false);
  const body = Buffer.from(await r.arrayBuffer());
  if (local && path !== '/readyz') {
    const original = readFileSync(candidate + '/public' + (path === '/' ? '/index.html' : path));
    assert.equal(hash(body), hash(original), '线上资源与候选不符 ' + path);
  }
  const text = body.toString('utf8');
  console.log(
    target,
    path,
    r.status,
    r.headers.get('x-accthub-cache') ?? '动态',
    Math.round(performance.now() - started),
    '毫秒'
  );
  return { text, hit: r.headers.get('x-accthub-cache') === 'HIT' };
}
async function ready() {
  const status = JSON.parse((await get('/readyz', /no-store/)).text);
  assert.ok(status.ready && status.configured && status.pooled);
  assert.equal(status.revision, source);
  assert.equal(status.build, build);
}
await ready();
const { text } = await get('/', /no-store/);
const assets = new Set(
  [...text.matchAll(/(?:src|href)="(\/assets\/[\w.-]+\.(?:js|css))"/g)].map((entry) => entry[1])
);
assert.ok([...assets].some((path) => path.endsWith('.js')));
assert.ok([...assets].some((path) => path.endsWith('.css')));
for (const asset of assets) {
  let cached = false;
  for (let n = 0; n < 4 && !cached; n++) cached = (await get(asset, /immutable/)).hit;
  assert.ok(cached, '未观察到边缘缓存命中 ' + asset);
}
await verify(origin, source);
await classicBrowser(origin);
await ready();
console.log('体验站两仓版本、动态请求、缓存和角色交易核对通过', source, build);
