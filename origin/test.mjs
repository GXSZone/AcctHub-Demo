import assert from 'node:assert/strict';
import edge from '../overlay/scripts/worker/private-origin.ts';

const saved = new Map();
globalThis.caches = {
  default: {
    match: async (key) => saved.get(key.url)?.clone(),
    put: async (key, response) => saved.set(key.url, response),
  },
};
const tasks = [];
let reads = 0;
let personalized = true;
let ready = { ready: true, revision: 'core', build: 'site' };
const env = {
  ORIGIN_ALIAS: 'accthub-preview',
  DEMO_BUILD: 'site',
  DEMO_REVISION: 'core',
  DEMO_EDGE_KEY: 'a'.repeat(64),
  ORIGIN: {
    async fetch(request) {
      reads++;
      const url = new URL(request.url);
      assert.equal(url.origin, 'http://accthub-preview:8080');
      assert.equal(request.headers.has('cookie'), false);
      if (url.pathname === '/readyz') return Response.json(ready);
      if (url.pathname.startsWith('/assets/unavailable-')) throw new Error('受控上游停机');
      if (url.pathname.startsWith('/api/')) {
        assert.equal(request.headers.get('x-demo-key'), env.DEMO_EDGE_KEY);
        assert.equal(request.headers.get('x-store-context'), 'scenario');
        return Response.json({ reads });
      }
      assert.equal(request.headers.has('authorization'), false);
      assert.equal(url.search, '');
      return new Response('content', {
        headers: {
          'content-type': url.pathname.endsWith('.js')
            ? 'application/javascript'
            : url.pathname.endsWith('.woff2') && !url.pathname.startsWith('/assets/bad-')
              ? 'font/woff2'
              : 'text/html',
          ...(personalized && url.pathname === '/' ? { 'set-cookie': 'ignored=1' } : {}),
        },
      });
    },
  },
};
const load = async (path) => {
  const result = await edge.fetch(
    new Request('https://accthub-demo-rc.gxszone.workers.dev' + path, {
      headers: { cookie: 'ignored=1', authorization: 'ignored', 'x-store-context': 'scenario' },
    }),
    env,
    { waitUntil: (task) => tasks.push(task) }
  );
  await Promise.all(tasks);
  assert.equal(result.headers.has('set-cookie'), false);
  return result;
};
for (const path of ['/', '/api/site', '/theme-preload.js', '/assets/missing-abcdef12.css']) {
  for (let i = 0; i < 2; i++) assert.equal((await load(path)).headers.get('cache-control'), 'no-store');
}
assert.equal(saved.size, 0);
assert.equal((await load('/assets/index-abcdef12.js?v=1')).headers.get('X-AcctHub-Cache'), 'MISS');
assert.equal((await load('/assets/index-abcdef12.js?v=2')).headers.get('X-AcctHub-Cache'), 'HIT');
assert.equal(saved.size, 1);
assert.equal(reads, 9);
for (const state of ['MISS', 'HIT']) {
  const font = await load('/assets/inter-abcdef12.woff2');
  assert.equal(font.headers.get('X-AcctHub-Cache'), state);
  assert.match(font.headers.get('cache-control'), /immutable/);
}
for (const path of ['/assets/bad-abcdef12.woff2', '/assets/plain.woff2', '/assets/inter-ab.woff2'])
  assert.equal((await load(path)).headers.get('cache-control'), 'no-store');
personalized = false;
for (const state of ['MISS', 'HIT']) {
  const home = await load('/?shop=first');
  assert.equal(home.headers.get('cache-control'), 'no-store');
  assert.equal(home.headers.get('X-AcctHub-Cache'), state);
  assert.doesNotMatch(home.headers.get('content-security-policy'), /googleapis|gstatic/);
}
assert.equal((await load('/?shop=other')).headers.get('X-AcctHub-Cache'), 'HIT');
const before = reads;
for (const path of [
  '/cart',
  '/item/sku?shop=other',
  '/2fa',
  '/help',
  '/legal/terms',
  '/docs',
  '/orders',
  '/admin',
  '/agent',
  '/account',
  '/account/orders',
  '/oauth/callback',
  '/sso/callback',
  '/setup',
]) {
  const hit = await load(path);
  assert.equal(hit.headers.get('x-accthub-cache'), 'HIT');
  assert.equal(hit.headers.get('cache-control'), 'no-store');
}
assert.equal(reads, before);
for (const path of ['/admin.js', '/unknown', '/orders/extra', '/api/orders'])
  assert.equal((await load(path)).headers.get('x-accthub-cache'), null);
env.DEMO_BUILD = 'next';
assert.equal((await load('/')).headers.get('X-AcctHub-Cache'), 'MISS');
env.DEMO_BUILD = 'site';
assert.equal((await load('/api/storefront?shop=other')).headers.get('cache-control'), 'no-store');
assert.equal(saved.size, 4);
assert.equal((await load('/readyz')).status, 200);
ready.ready = false;
assert.equal((await load('/readyz')).status, 503);
ready = { ready: true, revision: 'old', build: 'site' };
assert.equal((await load('/readyz')).status, 503);
assert.equal((await load('/assets/missing-abcdef12.css')).headers.get('cache-control'), 'no-store');
const offline = await load('/assets/unavailable-abcdef12.js');
assert.equal(offline.status, 503);
assert.equal(offline.headers.get('cache-control'), 'no-store');
assert.equal(saved.size, 4);
console.log('静态缓存、动态请求、来源版本与就绪检查通过');
