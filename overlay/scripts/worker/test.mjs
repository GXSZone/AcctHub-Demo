import { fork } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { install, rotate, dayName } from './daily.mjs';
import postgres from 'postgres';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { unstable_dev } from 'wrangler';
import { temporaryDatabase, waitForMemory } from './database.ts';
import { checkRuntime, checkIdle } from './runtime-check.mjs';
import { parity } from './parity.mjs';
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
    ++reads === 1 || final === 503 ? temporary() : new Response(null)
  );
  assert.equal(response.status, final);
  assert.equal(reads, 2);
}
const unavailable = new Response(null, { status: 503 });
assert.equal(await catalogRead(pricing, async () => unavailable), unavailable);
await assert.rejects(
  catalogRead(new Request(pricing, { method: 'POST' }), async () => temporary()),
  /非目录读取/
);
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
  const url = new URL(`postgres://postgres:${password}@127.0.0.1:${port}/accthub_demo`);
  await install(url, runtime);
  await rotate(url);
  const runtimeUrl = `postgres://accthub_runtime:${runtime}@127.0.0.1:${port}/accthub_demo`;
  const dayDb = new URL('/' + dayName(new Date()), url).href;
  if (!process.argv.includes('--parity-only')) {
    const admin = postgres(dayDb, { max: 1, onnotice: () => {} });
    try {
      await checkRuntime(admin, runtimeUrl);
    } finally {
      await admin.end();
    }
  }
  const revision = randomUUID();
  await waitForMemory('本地 Worker');
  const key = randomBytes(32).toString('hex');
  backend = fork('scripts/worker/test-api.mjs', {
    execArgv: ['--max-old-space-size=224'],
    env: {
      DEMO_DATABASE_URL: runtimeUrl,
      DEMO_EDGE_KEY: key,
      DEMO_REVISION: revision,
    },
  });
  const [apiPort] = await Promise.race([
    once(backend, 'message'),
    once(backend, 'exit').then(() => {
      throw new Error('独立 API 启动失败');
    }),
  ]);
  const api = 'http://127.0.0.1:' + apiPort;
  assert.equal((await fetch(api + '/api/site')).status, 403);
  async function ready() {
    for (let n = 0; n < 30; n++) {
      const r = await fetch(api + '/readyz');
      if (r.ok && (await r.json()).ready) return;
      await wait(400);
    }
    throw new Error('临时体验库未达到就绪状态');
  }
  assert.equal((await fetch(api + '/livez')).status, 200);
  await ready();
  const scoped = postgres(new URL('/' + dayName(new Date()), url).href, { max: 1, onnotice: () => {} });
  try {
    // 只干预当前测试独占的临时库。探针必须发现版本缺失、停用行级隔离、当日配额已满。
    const [{ name, digest }] = await scoped`select name,digest from schema_versions order by name limit 1`;
    await scoped`update schema_versions set digest='missing' where name=${name}`;
    assert.equal((await fetch(api + '/readyz')).status, 503);
    await scoped`update schema_versions set digest=${digest} where name=${name}`;
    await scoped`alter table jobs disable row level security`;
    assert.equal((await fetch(api + '/readyz')).status, 503);
    await scoped`alter table jobs enable row level security`;
    await ready();
    const context = randomBytes(32).toString('hex');
    const status = async () =>
      (
        await fetch(api + '/api/demo/status', {
          headers: { 'x-demo-origin': api, 'x-demo-key': key, 'x-store-context': context },
        })
      ).json();
    const quota = 'demo:' + new Date().toISOString().slice(0, 10);
    await scoped`insert into auth_limits(scope,attempts,expires_at) values(${quota},300,now()+interval '1 day')`;
    assert.deepEqual(await status(), { accepting: false });
    const denied = await fetch(api + '/api/demo/login', {
      method: 'POST',
      headers: {
        'x-demo-origin': api,
        'x-demo-key': key,
        'x-store-context': context,
        origin: api,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ role: 'member', seed: context }),
    });
    assert.equal(denied.status, 429);
    await scoped`delete from auth_limits where scope=${quota}`;
    assert.deepEqual(await status(), { accepting: true });
    console.log('独立 API 存活、迁移不符、隔离、容量与恢复验证通过');
  } finally {
    await scoped.end();
  }
  worker = await unstable_dev('scripts/worker/edge.ts', {
    config: 'wrangler.jsonc',
    ip: '127.0.0.1',
    port: 0,
    inspectorPort: 0,
    persist: false,
    logLevel: 'error',
    vars: {
      DEMO_REVISION: revision,
      DEMO_BUILD: 'test',
      LOCAL_API: api,
      DEMO_EDGE_KEY: key,
    },
    experimental: { disableExperimentalWarning: true },
  });
  const origin = `http://127.0.0.1:${worker.port}`;
  assert.equal((await fetch(`${origin}/`)).status, 200);
  const status = await (await fetch(origin + '/readyz')).json();
  assert.equal(status.pooled, true);
  if (!process.argv.includes('--parity-only'))
    await verify(origin, revision, async (orders) => {
      const admin = postgres(dayDb, { max: 1, onnotice: () => {} });
      try {
        await checkIdle(admin, orders);
      } finally {
        await admin.end();
      }
    });
  if (!process.argv.includes('--api-only')) {
    await waitForMemory('浏览器');
    await parity(origin, new URL('/' + dayName(new Date()), runtimeUrl).href);
    if (!process.argv.includes('--parity-only')) await classicBrowser(origin);
  }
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
    } finally {
      close();
    }
  }
}
