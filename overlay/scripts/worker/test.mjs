import { fork } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { unstable_dev } from 'wrangler';
import { temporaryDatabase, waitForMemory } from './database.ts';
import { classicBrowser } from './classic-browser.mjs';
import { actorFor, catalogRead, database } from './index.ts';
import { verify } from './verify.mjs';

if (
  process.env.LOCALAPPDATA &&
  process.env.PLAYWRIGHT_BROWSERS_PATH &&
  !existsSync(process.env.PLAYWRIGHT_BROWSERS_PATH) &&
  existsSync(`${process.env.LOCALAPPDATA}/ms-playwright`)
)
  process.env.PLAYWRIGHT_BROWSERS_PATH = `${process.env.LOCALAPPDATA}/ms-playwright`;
const pricing = new Request('https://example.invalid/api/pricing');
const temporary = () => new Response(null, { status: 503, headers: { 'retry-after': '2' } });
for (const final of [200, 503]) {
  let reads = 0;
  const response = await catalogRead(pricing, async () =>
    ++reads === 1 || final === 503 ? temporary() : new Response(null));
  assert.equal(response.status, final);
  assert.equal(reads, 2);
}
const unavailable = new Response(null, { status: 503 });
assert.equal(await catalogRead(pricing, async () => unavailable), unavailable);
await assert.rejects(catalogRead(new Request(pricing, { method: 'POST' }), async () => temporary()), /非目录读取/);
console.log('临时断连恢复、持续故障上限及禁止交易重放通过');
const release = 'apps/web/dist/assets';
if (existsSync(release))
  for (const file of readdirSync(release).filter((f) => f.endsWith('.js'))) {
    assert.doesNotMatch(
      readFileSync(`${release}/${file}`, 'utf8'),
      /admin@accthub\.dev|member@accthub\.dev|demo@accthub\.dev|mock_sandbox|demo_instant|alipay_demo|wechat_demo|模拟支付|demo-member|demo-reset|demo-cashier|demo-voucher|demo\/cashier|demo\/login|accthub\.demo\.seed|模拟账号登录/
    );
  }
const seed = randomBytes(32).toString('hex');
assert.equal(actorFor(seed, '2026-12-27'), actorFor(seed, '2026-12-27'));
assert.notEqual(actorFor(seed, '2026-12-27'), actorFor(seed, '2026-12-28'));
assert.throws(() => database('postgres://postgres:invalid@127.0.0.1/accthub_demo'));
assert.throws(() => database('postgres://accthub_runtime:invalid@127.0.0.1/accthub'));
const { port, password, close } = await temporaryDatabase();
let worker, backend;
try {
  const runtime = randomBytes(32).toString('hex');
  execFileSync(process.execPath, ['scripts/pg-migrate.mjs'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      DATABASE_URL: `postgres://postgres:${password}@127.0.0.1:${port}/accthub_demo`,
      STORE_RUNTIME_PASSWORD: runtime,
    },
  });
  const revision = randomUUID();
  await waitForMemory('本地 Worker');
  const key = randomBytes(32).toString('hex');
  backend = fork('scripts/worker/test-api.mjs', {
    execArgv: ['--max-old-space-size=224'],
    env: {
      DEMO_DATABASE_URL: `postgres://accthub_runtime:${runtime}@127.0.0.1:${port}/accthub_demo`,
      DEMO_EDGE_KEY: key, DEMO_REVISION: revision,
    },
  });
  const [apiPort] = await Promise.race([
    once(backend, 'message'),
    once(backend, 'exit').then(() => { throw new Error('独立 API 启动失败'); }),
  ]);
  const api = 'http://127.0.0.1:' + apiPort;
  assert.equal((await fetch(api + '/api/site')).status, 403);
  worker = await unstable_dev('scripts/worker/edge.ts', {
    config: 'wrangler.jsonc',
    ip: '127.0.0.1',
    port: 0,
    inspectorPort: 0,
    persist: false,
    logLevel: 'error',
    vars: {
      DEMO_REVISION: revision, DEMO_BUILD: 'test', DEMO_API: api, DEMO_EDGE_KEY: key,
    },
    experimental: { disableExperimentalWarning: true },
  });
  const origin = `http://127.0.0.1:${worker.port}`;
  assert.equal((await fetch(`${origin}/`)).status, 200);
  const status = await (await fetch(origin + '/readyz')).json();
  assert.equal(status.pooled, true);
  await verify(origin, revision);
  await waitForMemory('浏览器');
  await classicBrowser(origin);
} finally {

  try {
    await worker?.stop();
  } finally {
    try {
      if (backend?.connected) {
        const done = once(backend, 'exit');
        backend.disconnect();
        assert.equal((await done)[0], 0);
      }
    } finally { close(); }
  }
}
