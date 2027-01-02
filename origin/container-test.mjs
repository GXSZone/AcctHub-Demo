import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmdirSync, readFileSync, readdirSync, writeFileSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { validate } from './manifest.mjs';
import worker from '../overlay/scripts/worker/private-origin.ts';

// 只接入随机创建的临时网络与数据卷。对照候选清单运行真实容器和实际 Worker 入口。
const root = resolve('.build/candidate');
const { source, build, local } = JSON.parse(readFileSync(root + '/revision.json', 'utf8'));
const sha = validate(root, source, build, local);
const token = () => randomBytes(32).toString('hex');
const id = 'accthub-check-' + token().slice(0, 12);
const previous = resolve('.build/' + id);
const env = {
  PREVIOUS_PUBLIC: previous,
  ...process.env,
  ORIGIN_NETWORK: id,
  ORIGIN_ALIAS: id,
  DB_ADMIN: token(),
  DB_RUNTIME: token(),
  EDGE_KEY: token(),
  COMPOSE_PROFILES: '',
};
const override = resolve('.build/' + id + '.yaml');
const invalid = resolve('.build/' + id + '.sql');
const args = ['compose', '-p', id, '-f', root + '/compose.yaml', '-f', override];
const run = (...command) =>
  execFileSync('docker', command, {
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 180000,
  }).trim();
const compose = (...command) => run(...args, ...command);
const origin = 'https://accthub-demo-rc.gxszone.workers.dev';
const cache = new Map();
globalThis.caches = {
  default: {
    match: async (key) => cache.get(key.url)?.clone(),
    put: async (key, r) => cache.set(key.url, r),
  },
};
let created = false;
try {
  mkdirSync(previous);
  mkdirSync(previous + '/assets');
  writeFileSync(previous + '/assets/older-abcdefgh.js', '/* 旧分块 */');
  writeFileSync(previous + '/assets/older.js', '/* 无摘要 */');
  writeFileSync(override, 'services:\n  storefront:\n    ports: ["127.0.0.1::8080"]\n', { flag: 'wx' });
  writeFileSync(invalid, '-- 验证迁移摘要不符时拒绝启动\n', { flag: 'wx' });
  run('network', 'create', id);
  created = true;
  console.log('隔离部署候选', id, sha);
  // 一次性容器内模拟受限配置和上版资源，外部只读挂载当前候选。
  run(
    'run',
    '--rm',
    '--network',
    'none',
    '--memory',
    '128m',
    '-v',
    root + ':/candidate:ro',
    'node:24.19.0-bookworm-slim',
    'sh',
    '-ec',
    `
  project=accthub-${build.slice(0, 10)}
  mkdir -m700 /opt/accthub-config
  mkdir /opt/$project /opt/accthub-0000000000
  cd /opt/$project
  for f in /candidate/*; do ln -s "$f" .; done
  umask 077
  old=/opt/accthub-0000000000
  mkdir "$old/public"
  echo test > "$old/public/index.html"
  printf '{"local":false,"build":"%040d"}' 0 > "$old/revision.json"
  (cd "$old";sha256sum revision.json public/index.html > SHA256SUMS)
  prior=$(sha256sum "$old/SHA256SUMS"|cut -d' ' -f1)
  for name in "$project" accthub-0000000000; do
    file=/opt/accthub-config/$name.env
    printf 'DB_ADMIN=%064d\\nDB_RUNTIME=%064d\\nEDGE_KEY=%064d\\nORIGIN_ALIAS=accthub-shop-%s\\nORIGIN_NETWORK=accthub-demo_ingress\\nPREVIOUS_PUBLIC=%s/public\\n' 1 2 3 "\${name#accthub-}" "$old" > "$file"
    ln -s "$file" /opt/$name/.env
  done
  sh preflight.sh ${sha} "$prior" accthub-0000000000
  echo changed >> "$old/public/index.html"
  if sh preflight.sh ${sha} "$prior" accthub-0000000000; then exit 1; fi
  `
  );

  compose('up', '-d', '--wait', '--wait-timeout', '135');
  const published = compose('port', 'storefront', '8080');
  assert.match(published, /^127\.0\.0\.1:\d+$/);
  const target = 'http://' + published;
  let readiness = '';
  const binding = {
    DEMO_REVISION: source,
    DEMO_BUILD: build,
    DEMO_EDGE_KEY: env.EDGE_KEY,
    ORIGIN_ALIAS: id,
    ORIGIN: {
      fetch: async (req) => {
        const url = new URL(req.url);
        assert.equal(url.host, id + ':8080');
        const upstream = await fetch(new Request(target + url.pathname + url.search, req), {
          redirect: 'manual',
          signal: AbortSignal.timeout(8000),
        });
        if (url.pathname === '/readyz') {
          const data = await upstream
            .clone()
            .json()
            .catch(() => ({}));
          const state = [upstream.status, data.reason, data.ready].join(' ');
          if (state !== readiness) {
            readiness = state;
            console.log('回源就绪状态', state);
          }
        }
        return upstream;
      },
    },
  };
  const seed = token();
  const request = async (path, post, settings = binding, session) => {
    const body = post ? JSON.stringify(post) : undefined;
    const headers = { origin, 'x-store-context': seed };
    if (session) headers.authorization = 'Bearer ' + session;
    if (body)
      Object.assign(headers, {
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
      });
    const tasks = [];
    const r = await worker.fetch(
      new Request(origin + path, { headers, body, method: body ? 'POST' : 'GET' }),
      settings,
      { waitUntil: (p) => tasks.push(p) }
    );
    await Promise.all(tasks);
    return r;
  };
  async function ready() {
    for (let n = 0; n < 24; n++) {
      const r = await request('/readyz');
      if (r.status === 200 && (await r.json()).ready) return;
      await wait(1000);
    }
    throw new Error('候选未恢复就绪 ' + readiness);
  }
  await ready();
  assert.equal((await request('/readyz', undefined, { ...binding, DEMO_BUILD: 'wrong' })).status, 503);
  const home = await request('/');
  assert.equal(home.status, 200);
  assert.equal(home.headers.get('cache-control'), 'no-store');
  const html = await home.text();
  assert.equal(home.headers.get('x-accthub-cache'), 'MISS');
  const repeated = await request('/?shop=next');
  assert.equal(repeated.headers.get('x-accthub-cache'), 'HIT');
  assert.equal(repeated.headers.get('cache-control'), 'no-store');
  assert.equal(await repeated.text(), html);
  for (const route of ['/orders', '/admin', '/account/orders', '/item/one?shop=other']) {
    const shell = await request(route);
    assert.equal(shell.headers.get('x-accthub-cache'), 'HIT');
    assert.equal(shell.headers.get('cache-control'), 'no-store');
    assert.equal(await shell.text(), html);
  }
  const css = html.match(/href="(\/assets\/[\w.-]+\.css)"/)?.[1];
  assert.ok(css);
  const font = (await (await request(css)).text()).match(/\/assets\/notosanssc-home-[\w-]+\.woff2/)?.[0];
  assert.ok(font);
  for (const state of ['MISS', 'HIT']) {
    const response = await request(font);
    assert.equal(response.headers.get('x-accthub-cache'), state);
    assert.match(response.headers.get('content-type') ?? '', /^font\/woff2/);
    assert.match(response.headers.get('cache-control') ?? '', /immutable/);
    assert.equal(Buffer.from(await response.arrayBuffer()).toString('ascii', 0, 4), 'wOF2');
  }
  const js = html.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  assert.ok(js);
  for (const state of ['MISS', 'HIT']) {
    const res = await request(js);
    assert.equal(res.headers.get('x-accthub-cache'), state);
    assert.equal(res.status, 200);
    assert.ok((await res.arrayBuffer()).byteLength > 1024);
  }
  assert.equal(await (await request('/assets/older-abcdefgh.js')).text(), '/* 旧分块 */');
  assert.equal((await request('/assets/older.js')).status, 404);
  assert.equal((await request('/assets/not-found-abcdefgh.js')).status, 404);
  const login = await request('/api/demo/login', { seed, role: 'member' });
  assert.equal(login.status, 200);
  assert.equal(login.headers.get('cache-control'), 'no-store');
  const session = (await login.json()).token;
  assert.equal(typeof session, 'string');
  async function checkMember() {
    const response = await request('/api/store', undefined, binding, session);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const store = await response.json();
    assert.equal(store.balance, '5000');
    assert.equal(store.offers.length, 14);
  }
  await checkMember();
  const sql = readdirSync(root + '/packages/database').find((name) => name.startsWith('001-'));
  assert.ok(sql);
  const test = spawnSync(
    'docker',
    [
      ...args,
      'run',
      '--rm',
      '--no-deps',
      '--volume',
      invalid + ':/app/packages/database/' + sql + ':ro',
      'rotation',
    ],
    { env, timeout: 60000, encoding: 'utf8' }
  );
  assert.notEqual(test.status, 0);
  assert.match(test.stderr + test.stdout, /已执行迁移发生变更/);
  console.log('候选版本、资源、缓存、登录和迁移失败拦截通过');
  for (const service of ['api', 'demo-db']) {
    compose('stop', service);
    assert.equal((await request('/readyz')).status, 503, service);
    if (service === 'demo-db') {
      // 让连接池和任务循环都经历断连，不能只验证刚好落在重启间隙的一次探针。
      for (let n = 0; n < 4; n++) {
        await wait(1000);
        assert.equal((await request('/readyz')).status, 503);
      }
    }
    const started = Date.now();
    compose('start', service);
    await ready();
    await checkMember();
    console.log('服务中断与恢复通过', service, '原会话查询余额及商品耗时毫秒', Date.now() - started);
  }
  assert.equal(validate(root, source, build, local), sha);
} catch (err) {
  if (created) {
    try {
      const faults = compose('logs', '--tail=60', 'api').match(/后台任务本轮未完成 [\w-]+/g);
      if (faults) console.error([...new Set(faults)]);
      console.error(compose('ps', '-a', '--format', '{{.Service}} {{.State}} {{.Health}}'));
    } catch {}
  }
  if (err?.code || err?.stderr) {
    const safe = String(err.stderr ?? err.code)
      .replaceAll(env.DB_ADMIN, '***')
      .replaceAll(env.DB_RUNTIME, '***')
      .replaceAll(env.EDGE_KEY, '***');
    throw new Error('候选容器检查失败 ' + safe.slice(-600));
  }
  throw err;
} finally {
  if (created) {
    compose('down', '-v', '--remove-orphans');
    run('network', 'rm', id);
  }
  for (const file of [
    override,
    invalid,
    previous + '/assets/older-abcdefgh.js',
    previous + '/assets/older.js',
  ])
    try {
      unlinkSync(file);
    } catch (err) {
      if (err.code !== 'ENOENT') throw err;
    }
  rmdirSync(previous + '/assets');
  rmdirSync(previous);
}
