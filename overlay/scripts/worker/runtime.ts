import { setTimeout as wait } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { commerceTasks, drainTimeline } from '../../apps/jobs/commerce.ts';
import { platformDatabase, tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { runSentinel } from '../../packages/finance/sentinel.ts';
import { processNext } from '../../packages/jobs/timeline.ts';
import { database } from './index.ts';
import { recoverSandboxRefunds } from './payments.ts';

export type Schema = { count: number; digest: string };
export const today = () => new Date().toISOString().slice(0, 10);
const dayUrl = (url: string, day: string) => {
  const db = new URL(url);
  if (db.pathname !== '/accthub_demo' || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('缺少专用演示库');
  db.pathname += '_' + day.replaceAll('-', '');
  return db.href;
};

// 除来源版本外，确认当前连接实际可用、库名与日期正确、受限身份生效、迁移与工作循环均已就绪。
export function runtime(url: string, day: string, schema: Schema) {
  const pool = database(dayUrl(url, day));
  const root = drizzle(pool),
    db = platformDatabase(root),
    scoped = tenantDatabase(root);
  const controller = new AbortController(),
    { signal } = controller;
  const tasks = [
    ...commerceTasks(db),
    { name: 'refunds', interval: 4000, run: () => recoverSandboxRefunds(root) },
    {
      name: 'staged-views',
      interval: 60000,
      run: () => db.execute(sql`delete from demo_views where first_seen<now()-interval '30 minutes'`),
    },
    {
      name: 'finance',
      interval: 30000,
      run: async () => {
        const shops = await db.execute<{
          tenant: string;
        }>(sql`select t.tenant from tenants t left join finance_status f using(tenant)
     where f.checked_at is null or f.checked_at<now()-interval '15 minutes' order by f.checked_at nulls first,t.tenant limit 2`);
        for (const shop of shops) await runSentinel(db, shop.tenant);
      },
    },
  ].map((task) => ({ ...task, due: 0 }));
  let pulse = 0;
  const failed = new Set<string>();
  const next = (tenant: string) => withTenant(tenant, () => processNext(scoped, tenant));
  let verifying: Promise<boolean> | undefined;
  async function verify() {
    const [r] =
      await pool`select current_user='accthub_runtime' and current_database()=${'accthub_demo_' + day.replaceAll('-', '')}
    and current_setting('transaction_read_only')='off' and not pg_is_in_recovery()
    and row_security_active('purchases') and row_security_active('ledger_entries') and row_security_active('jobs')
    and has_table_privilege('offers','SELECT') and not has_table_privilege('ledger_balances','UPDATE')
    and exists(select from demo_generation where day=${day}::date and day=(now() at time zone 'UTC')::date)
    and (select count(*)=${schema.count} and encode(sha256(convert_to(string_agg(name||':'||digest,chr(10) order by name),'UTF8')),'hex')=${schema.digest}
         from schema_versions) as ok`;
    return r?.ok === true;
  }
  async function check() {
    if (!verifying)
      verifying = verify()
        .catch(() => false)
        .finally(() => {
          verifying = undefined;
        });
    const timer = new AbortController();
    try {
      return await Promise.race([verifying, wait(2200, false, { signal: timer.signal })]);
    } finally {
      timer.abort();
    }
  }
  const loop = (async () => {
    let trusted = false;
    while (!signal.aborted && today() === day) {
      if (!trusted) {
        trusted = await check();
        if (!trusted) {
          await wait(1500);
          continue;
        }
      }
      try {
        const handled = await drainTimeline(db, signal, next, 12);
        failed.delete('timeline');
        for (const task of tasks) {
          if (task.due > Date.now() || signal.aborted) continue;
          try {
            await task.run();
            failed.delete(task.name);
            task.due = Date.now() + task.interval;
          } catch {
            if (!failed.has(task.name)) console.error('后台任务本轮未完成', task.name);
            failed.add(task.name);
            task.due = Date.now() + 5000;
          }
        }
        pulse = Date.now();
        if (!handled) await wait(1000);
      } catch {
        failed.add('timeline');
        trusted = false;
        await wait(1500);
      }
    }
  })();
  async function ready() {
    if (signal.aborted || today() !== day || !(await check())) return { ready: false, reason: 'database' };
    if (!pulse) return { ready: false, reason: 'starting' };
    if (Date.now() - pulse > 30000 || failed.size) return { ready: false, reason: 'jobs' };
    return { ready: true };
  }
  // 这里只显示体验名额。容量按当天数据库短暂合并读取，开店事务仍实时检查配额和空间。
  let capacity: { until: number; room: Promise<boolean> } | undefined;
  function hasRoom() {
    if (!capacity || capacity.until <= Date.now()) {
      const room = db
        .execute<{ room: boolean }>(sql`select pg_database_size(current_database())<400000000 as room`)
        .then((rows) => rows[0].room)
        .catch((error) => {
          if (capacity?.room === room) capacity = undefined;
          throw error;
        });
      capacity = { until: Date.now() + 10000, room };
    }
    return capacity.room;
  }
  async function availability(tenant?: string) {
    const [row] = await db.execute<{ existing: boolean; withinQuota: boolean }>(sql`select
      exists(select from tenants where tenant=${tenant ?? null}::uuid) as existing,
      coalesce((select attempts from auth_limits where scope=${'demo:' + day}),0)<300 as "withinQuota"`);
    return { accepting: row.existing || (row.withinQuota && (await hasRoom())) };
  }
  return {
    pool,
    day,
    ready,
    availability,
    async close() {
      controller.abort();
      await loop;
      await pool.end({ timeout: 12 });
    },
  };
}
