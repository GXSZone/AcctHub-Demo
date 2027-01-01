import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { temporaryDatabase } from './database.ts';
import { install, rotate, dayName } from './daily.mjs';

const cluster = await temporaryDatabase();
const url = new URL(`postgres://postgres:${cluster.password}@127.0.0.1:${cluster.port}/accthub_demo`);
const secret = randomBytes(32).toString('hex');
const root = postgres(new URL('/postgres', url).href, { max: 1, onnotice: () => {} });
const first = new Date('2027-01-01T12:00:00Z');
const next = new Date('2027-01-02T00:00:01Z');
const one = dayName(first),
  two = dayName(next);
const active = postgres(new URL('/' + one, url).href, { max: 1, onnotice: () => {} });
const exists = async (name) => (await root`select 1 from pg_database where datname=${name}`).length === 1;
try {
  await assert.rejects(install(new URL('/postgres', url), secret));
  await install(url, secret);
  await rotate(url, first);
  await active`insert into tenants(tenant,slug) values(gen_random_uuid(),'retained')`;
  // 只访问未建店的商品就离开，重复访问共用一条摘要，不消耗第二家商城配额。
  await active`insert into demo_views(tenant,visit,sku,source,hits) values(gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),'search',2)`;
  await rotate(url, first);
  assert.equal((await active`select slug from tenants`)[0].slug, 'retained');
  await root`create database accthub_demo_20261201`;
  // 只凭名字不能判定归属。未打标的数据和仍有连接的旧场景必须保留。
  const skipped = await rotate(url, next);
  assert.ok(skipped.busy > 0);
  assert.ok(await exists(two));
  assert.equal((await active`select slug from tenants`)[0].slug, 'retained');
  const second = postgres(new URL('/' + two, url).href, { max: 1 });
  try {
    assert.equal((await second`select count(*)::int as n from tenants`)[0].n, 0);
    assert.equal((await second`select day::text from demo_generation`)[0].day, '2027-01-02');
    assert.equal((await second`select count(*)::int as n from demo_views`)[0].n, 0);
    assert.equal((await active`select hits from demo_views`)[0].hits, 2);
    await second`insert into tenants(tenant,slug) values(gen_random_uuid(),'next-day')`;
  } finally {
    await second.end();
  }
  await active.end();
  await rotate(url, next);
  assert.equal(await exists(one), false);
  assert.ok(await exists('accthub_demo_20261201'));
  // 预创建中断留下的模板副本只能在核对归属后接续初始化。
  await root`create database accthub_demo_20270103 template accthub_demo`;
  await rotate(url, new Date('2027-01-02T23:59:00Z'));
  const resumed = postgres(new URL('/accthub_demo_20270103', url).href, { max: 1 });
  try {
    assert.equal((await resumed`select day::text from demo_generation`)[0].day, '2027-01-03');
  } finally {
    await resumed.end();
  }
  console.info('按日轮换、活跃连接保护、错误归属与中断恢复通过');
} finally {
  await active.end({ timeout: 1 });
  await root.end({ timeout: 1 });
  cluster.close();
}
