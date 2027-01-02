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
    const original = readFileSync(
      candidate +
        '/public' +
        (path.startsWith('/assets/') || path === '/fonts-OFL.txt' ? path : '/index.html')
    );
    assert.equal(hash(body), hash(original), '线上资源与候选不符 ' + path);
  }
  if (path.endsWith('.woff2')) {
    assert.match(r.headers.get('content-type') ?? '', /^font\/woff2/i);
    assert.equal(body.toString('ascii', 0, 4), 'wOF2');
  }
  if (path === '/') {
    const csp = r.headers.get('content-security-policy') ?? '';
    assert.match(csp, /font-src 'self';/);
    assert.doesNotMatch(csp, /googleapis|gstatic/);
    const theme = body.toString('utf8').match(/<script>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(theme && csp.includes("'sha256-" + createHash('sha256').update(theme).digest('base64') + "'"));
  }
  const text = path.endsWith('.woff2') ? '' : body.toString('utf8');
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
async function cached(path, policy) {
  let result;
  for (let n = 0; n < 4; n++) {
    result = await get(path, policy);
    if (result.hit) return result.text;
  }
  throw new Error('未观察到边缘缓存命中 ' + path);
}
const text = await cached('/', /no-store/);
assert.doesNotMatch(text, /googleapis|gstatic|theme-preload\.js/);
for (const route of ['/orders', '/account/orders', '/admin', '/agent'])
  assert.equal(await cached(route, /no-store/), text, '页面外壳与首页版本不一致');
const assets = new Set(
  [...text.matchAll(/(?:src|href)="(\/assets\/[\w.-]+\.(?:js|css))"/g)].map((entry) => entry[1])
);
assert.ok([...assets].some((path) => path.endsWith('.js')));
assert.ok([...assets].some((path) => path.endsWith('.css')));
const fonts = new Set();
for (const asset of assets) {
  const body = await cached(asset, /immutable/);
  if (asset.endsWith('.css')) {
    assert.doesNotMatch(body, /fonts\.(googleapis|gstatic)\.com/);
    for (const [font] of body.matchAll(
      /\/assets\/(?:(?:inter|newsreader|jetbrainsmono)-latin|noto(?:sans|serif)sc-home)-[\w-]{8,}\.woff2/g
    ))
      fonts.add(font);
  }
}
assert.equal(fonts.size, 5, '缺少首屏字体');
for (const font of fonts) await cached(font, /immutable/);
assert.match((await get('/fonts-OFL.txt', /no-store/)).text, /SIL OPEN FONT LICENSE/);
await verify(origin, source);
await classicBrowser(origin);
await ready();
console.log('体验站两仓版本、动态请求、缓存和角色交易核对通过', source, build);
