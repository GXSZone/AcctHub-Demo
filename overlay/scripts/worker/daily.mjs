import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import postgres from 'postgres';

// 迁移进程独占空模板。业务进程只有受限运行权限，不允许执行生命周期操作。
const connect = (url) => postgres(url.href, { max: 1, connect_timeout: 5, onnotice: () => {} });
const iso = (clock) => clock.toISOString().slice(0, 10);
export const dayName = (clock) => 'accthub_demo_' + iso(clock).replaceAll('-', '');
function check(url) {
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.username !== 'postgres' ||
    !url.password ||
    !['127.0.0.1', 'demo-db'].includes(url.hostname) ||
    url.pathname !== '/accthub_demo' ||
    url.search ||
    url.hash
  )
    throw new Error('仅允许本项目专用演示模板库');
}

export async function install(url, runtime) {
  check(url);
  if (!/^[a-f0-9]{48,128}$/.test(runtime)) throw new Error('缺少演示运行配置');
  const migration = import.meta.main
    ? new URL('./migrate.mjs', import.meta.url)
    : new URL('../pg-migrate.mjs', import.meta.url);
  const template = connect(url);
  try {
    const [base] =
      await template`select to_regclass('tenants') is not null initialized,to_regclass('demo_generation') is not null managed`;
    if (base.initialized && !base.managed) throw new Error('拒绝接管现有商城');
    if (base.initialized && (await template`select 1 from tenants limit 1`).length)
      throw new Error('模板含有经营数据');
    await template`create table if not exists demo_generation(
   singleton boolean primary key default true check(singleton),
   family uuid not null default gen_random_uuid(),day date)`;
    await template`insert into demo_generation(singleton) values(true) on conflict do nothing`;
  } finally {
    await template.end();
  }
  execFileSync(process.execPath, [fileURLToPath(migration)], {
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: url.href, STORE_RUNTIME_PASSWORD: runtime },
  });
  const bootstrap = connect(url);
  try {
    await bootstrap.begin(async (sql) => {
      await sql`create table if not exists demo_views(
    tenant uuid not null,visit uuid not null,sku uuid not null,
    source text not null check(source in ('campaign','search','social','direct','referral')),
    hits integer not null default 1,first_seen timestamptz not null default clock_timestamp(),
    primary key(tenant,visit,sku))`;
      await sql`create index if not exists demo_views_age on demo_views(first_seen)`;
      await sql`alter table demo_views enable row level security`;
      await sql`drop policy if exists scenario on demo_views`;
      await sql`create policy scenario on demo_views to accthub_runtime
     using(current_setting('accthub.tenant',true) in ('system',tenant::text))`;
      await sql`grant select,insert,delete,update(hits) on demo_views to accthub_runtime`;
      await sql`create table if not exists demo_receipts(tenant uuid not null references tenants(tenant),
     request text not null,topup uuid not null,cents bigint not null check(cents>0),primary key(tenant,request))`;
      await sql`alter table demo_receipts enable row level security`;
      await sql`drop policy if exists scenario on demo_receipts`;
      await sql`create policy scenario on demo_receipts to accthub_runtime using(current_setting('accthub.tenant',true)=tenant::text)`;
      await sql`grant select,insert on demo_receipts to accthub_runtime`;
      await sql`revoke all on demo_generation from accthub_runtime`;
      await sql`grant select(day) on demo_generation to accthub_runtime`;
    });
  } finally {
    await bootstrap.end();
  }
}

export async function rotate(url, clock = new Date()) {
  check(url);
  const template = connect(url);
  let family;
  try {
    const [row] = await template`select family from demo_generation where singleton and day is null`;
    if (!row) throw new Error('缺少空模板标识');
    family = row.family;
  } finally {
    await template.end();
  }
  const admin = connect(new URL('/postgres', url));
  const name = dayName(clock);
  const stats = { busy: 0, created: 0, expired: 0 };
  try {
    const [lock] = await admin`select pg_try_advisory_lock(12080407) as acquired`;
    if (!lock.acquired) throw new Error('已有轮换任务');
    const days = [clock];
    // 提前一小时准备下一日，切换失败可以重入。模板始终为空，无需逐表删除账本。
    if (clock.getUTCHours() === 23) days.push(new Date(clock.getTime() + 86400000));
    for (const day of days) {
      const dbName = dayName(day);
      const [prior] = await admin`select 1 from pg_database where datname=${dbName}`;
      if (!prior) {
        await admin`create database ${admin(dbName)} template accthub_demo`;
        stats.created++;
      }
      const child = connect(new URL('/' + dbName, url));
      try {
        const [marker] = await child`select family,day::text as day from demo_generation where singleton`;
        if (marker?.family !== family || (marker.day && marker.day !== iso(day)))
          throw new Error('场景标识不匹配');
        if (!marker.day)
          await child`update demo_generation set day=${iso(day)} where family=${family} and day is null`;
      } finally {
        await child.end();
      }
    }
    const prior = await admin`select datname from pg_database where datname ~ '^accthub_demo_[0-9]{8}$'
    and datname<${name} and not datistemplate order by datname`;
    for (const { datname } of prior) {
      if (!/^accthub_demo_[0-9]{8}$/.test(datname)) continue;
      const [live] = await admin`select 1 from pg_stat_activity where datname=${datname} limit 1`;
      if (live) {
        stats.busy++;
        continue;
      }
      const old = connect(new URL('/' + datname, url));
      let owned = false;
      try {
        const [meta] = await old`select to_regclass('demo_generation') as marker`;
        if (meta.marker) {
          const [valid] = await old`select 1 from demo_generation where family=${family} and day<${iso(clock)}
          and to_char(day,'YYYYMMDD')=${datname.slice(-8)}`;
          owned = !!valid;
        }
      } finally {
        await old.end();
      }
      // 不使用强制断连。若核对后有连接进入，PostgreSQL 拒绝删除，留待下轮。
      if (owned) {
        try {
          await admin`drop database ${admin(datname)}`;
          stats.expired++;
        } catch (error) {
          if (error.code !== '55006') throw error;
          stats.busy++;
        }
      }
    }
    return stats;
  } finally {
    await admin.end();
  }
}

if (import.meta.main) {
  const url = new URL(process.env.DATABASE_URL);
  await install(url, process.env.STORE_RUNTIME_PASSWORD);
  await rotate(url);
  writeFileSync('/tmp/day-ready', iso(new Date()));
  console.log('今日体验库就绪');
  if (process.argv.includes('--watch')) {
    for (;;) {
      await wait(60000);
      try {
        const result = await rotate(url);
        writeFileSync('/tmp/day-ready', iso(new Date()));
        if (result.expired || result.created || result.busy) console.log('体验库轮换', result);
      } catch {
        console.error('体验库轮换失败，保留原库并将在下一轮重试');
      }
    }
  }
}
