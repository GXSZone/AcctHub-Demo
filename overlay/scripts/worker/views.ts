import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { products } from './products.ts';

const visit = z.uuidv4();
const sources = z.enum(['direct', 'campaign', 'referral', 'social', 'search']).catch('direct');

// 建店和首访在同一场景锁后判断，防止第一次登录恰好与浏览交错。未建店时不保存身份或原始网址。
export async function stageView(root: Db, tenant: string, request: Request, body: unknown) {
  const item = z.strictObject({ slug: z.string(), sku: z.uuid() }).safeParse(body);
  const visitor = visit.safeParse(request.headers.get('x-visit'));
  if (!item.success || !visitor.success || !products.some((p) => p.sku === item.data.sku)) return false;
  const source = sources.parse(request.headers.get('x-visit-source'));
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${tenant},0))`);
      if ((await tx.execute(sql`select 1 from tenants where tenant=${tenant}`)).length) return false;
      const [allowed] = await tx.execute(sql`insert into auth_limits(scope,attempts,expires_at)
    values('demo-previews',1,clock_timestamp()+interval '1 day')
    on conflict(scope) do update set attempts=auth_limits.attempts+1 where auth_limits.attempts<20000 returning attempts`);
      if (allowed)
        await tx.execute(sql`insert into demo_views(tenant,visit,sku,source)
    values(${tenant},${visitor.data},${item.data.sku},${source})
    on conflict(tenant,visit,sku)do update set hits=demo_views.hits+1`);
      return true;
    })
  );
}
export async function importViews(tx: Db, tenant: string) {
  await tx.execute(sql`with original as (
   delete from demo_views where tenant=${tenant} returning *
 ), active as (
   select v.* from original v join offers o using(tenant,sku)
   where first_seen>=clock_timestamp()-interval '30 minutes' and o.published and not o.restricted
 ), visits as (
   insert into product_visits(tenant,visit,sku,first_seen,source)
    select tenant,visit,sku,first_seen,source from active on conflict do nothing
 )
 insert into product_views(tenant,sku,day,hits)
 select tenant,sku,(first_seen at time zone 'UTC')::date,sum(hits) from active group by 1,2,3
 on conflict(tenant,day,sku) do update set hits=product_views.hits+excluded.hits`);
}
