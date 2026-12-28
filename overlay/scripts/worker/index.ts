import { channelReturn, checkChannel } from '../../packages/returns/channels.ts';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import { createApp } from '../../apps/api/app.ts';
import { configure as configureAssets } from '../../packages/assets/index.ts';
import { createBundle } from '../../packages/bundles/index.ts';
import {
  bindAgentTenant,
  platformDatabase,
  tenantDatabase,
  withTenant,
} from '../../packages/database/scope.ts';
import { createGroup } from '../../packages/group/index.ts';
import { issueSession, type SignedIn, session } from '../../packages/identity/index.ts';
import { processNext } from '../../packages/jobs/timeline.ts';
import { post } from '../../packages/ledger/index.ts';
import { configure } from '../../packages/pricing/index.ts';
import { Conflict } from '../../packages/store/index.ts';
import { openCheckout } from '../../packages/store/checkout.ts';
import { authorizeSupply } from '../../packages/store/consignment.ts';
import { approve, configureLimit } from '../../packages/store/fulfillment.ts';
import { preparePayment, receive } from '../../packages/store/tenders.ts';
import {
  type Guest,
  guestAlias,
  guestShop,
  guestProof,
  guestCheckout,
  guestQuote,
  trialCoupons,
  guestReceipt,
  guestRoute,
  recoverGuest,
  start,
} from './guest.ts';
import { products } from './products.ts';

type Env = { DEMO_DATABASE_URL: string; DEMO_REVISION?: string };
const login = z.strictObject({
  seed: z.string().regex(/^[a-f0-9]{64}$/),
  role: z.enum(['member', 'admin', 'agent']),
});
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export function actorFor(seed: string, day: string) {
  const hex = digest(`market5|${day}|${seed}`);
  return hex.slice(0, 32).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5');
}
export function database(raw: string) {
  const url = new URL(raw);
  const local = url.hostname === '127.0.0.1';
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.username !== 'accthub_runtime' ||
    !url.password ||
    url.pathname !== '/accthub_demo' ||
    (!local && !url.hostname.endsWith('.neon.tech')) ||
    url.search ||
    url.hash
  )
    throw new Error('需要独立的演示库运行账号');
  return postgres(raw, {
    ssl: !local,
    max: 1,
    connect_timeout: 8,
    prepare: false,
    onnotice: () => undefined,
  });
}

const provider = z.enum(['Stripe', 'Alipay', 'Epay', 'USDT']);
const voucher = (tenant: string) => digest(`voucher:${tenant}`).slice(0, 36).toUpperCase();

async function cashier(root: PostgresJsDatabase, actor: SignedIn, request: Request) {
  const { tenant, buyer } = actor;
  const input =
    request.method === 'POST'
      ? z.strictObject({ provider }).safeParse(await request.json().catch(() => null))
      : null;
  if (input && !input.success) return reply({ code: 'INVALID' }, 400);
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      const prefix = `demo:${buyer}:`;
      // 各渠道各一笔固定测试入账。锁后读取已有凭证，重试不会重复增加余额。
      if (input) await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${prefix},0))`);
      const paid = (
        await tx.execute<{ event: string }>(
          sql`select event from ledger_entries where tenant=${tenant} and event like ${`${prefix}%`}`
        )
      ).map((x) => x.event.slice(prefix.length));
      if (input && !paid.includes(input.data.provider)) {
        await post(tx, tenant, prefix + input.data.provider, 'cash', `wallet:${buyer}`, 2000n);
        paid.push(input.data.provider);
      }
      const [unused] = await tx.execute(
        sql`select 1 from vouchers where tenant=${tenant} and digest=${digest(voucher(tenant))} and redeemed_by is null`
      );
      return reply({ paid, code: unused ? voucher(tenant) : null });
    })
  );
}

async function openShop(root: PostgresJsDatabase, input: z.infer<typeof login>, guest?: Guest) {
  const day = new Date().toISOString().slice(0, 10);
  const tenant = actorFor(input.seed, day);
  const proof = guest ? await guestProof(tenant, guest) : null;
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      // 同一随机种子按日独立建店。禁止使用正式库、管理账号或关闭行级隔离的环境。
      const [gate] = await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${tenant},0))
   where current_database()='accthub_demo' and current_user='accthub_runtime' and row_security_active('purchases')
   and (now() at time zone 'UTC')::date=${day}::date`);
      if (!gate) throw new Error('演示环境未就绪');
      const [store] = await tx.execute(sql`select 1 from tenants where tenant=${tenant}`);
      if (!store) {
        const quota = await tx.execute(sql`insert into auth_limits(scope,attempts,expires_at)
     select ${`demo:${day}`},1,now()+interval '2 days' where pg_database_size(current_database())<400000000
     on conflict(scope) do update set attempts=auth_limits.attempts+1 where auth_limits.attempts<300 returning attempts`);
        if (!quota.length) return reply({ code: 'RATE_LIMITED' }, 429);
        await tx.execute(
          sql`insert into tenants(tenant,slug) values (${tenant},${guest ? guestShop(day, tenant) : `demo-${tenant}`})`
        );
        const accounts = await tx.execute<{
          buyer: string;
          role: string;
        }>(sql`insert into accounts(tenant,email,password_hash,role)
      select ${tenant},name||'@example.invalid','-',name from unnest(array['member','admin','agent']) name returning buyer,role`);
        const owner = accounts.find((a) => a.role === 'admin');
        if (!owner) throw new Error('缺少演示商家');
        const admin = { tenant, buyer: owner.buyer, role: 'admin' as const };
        const studio = products.find((p) => p.title === 'Studio')?.sku;
        const notes = products.find((p) => p.title === 'Notes')?.sku;
        if (!studio || !notes) throw new Error('演示商品不完整');
        await tx.execute(sql`insert into coupons(tenant,issued_by,code,cents,expires_at,quota,remaining)
 values ${sql.join(
   Array.from(
     trialCoupons,
     ([code, cents]) => sql`(${tenant},${admin.buyer},${code},${cents},now()+interval '1 day',10,10)`
   ),
   sql`,`
 )}`);
        if (guest) {
          const item = products.find((p) => p.sku === guest.sku);
          const member = accounts.find((a) => a.role === 'member');
          if (!item?.available || !member) throw new Error('缺少游客商品');
          // 每份凭证只创建一件库存。仅模拟渠道确认后入账。
          await tx.execute(
            sql`update accounts set email=${guestAlias(guest)},password_hash=${proof} where tenant=${tenant} and buyer=${member.buyer}`
          );
          await tx.execute(
            sql`insert into offers(tenant,sku,title,price,cost,available) values (${tenant},${item.sku},${item.title},${item.price},200,1)`
          );
          await post(tx, tenant, 'opening', 'inventory', 'equity', 200n);

          await configureAssets(tx, admin, {
            sku: item.sku,
            revision: 0,
            days: 1,
            devices: 1,
            guide: '仅用于演示的数字许可',
            filename: null,
            digest: null,
            downloads: 0,
            downloadDays: 0,
            updates: false,
          });
        } else {
          const flash = crypto.randomUUID();
          const rows = products.map(
            (p) =>
              sql`(${tenant},${p.sku},${p.title},${p.price},200,${p.available},${p.category},${p.description},${p.featured},${p.priority},${JSON.stringify(p.tags)}::jsonb,${JSON.stringify(p.translations)}::jsonb)`
          );
          await tx.execute(
            sql`insert into offers(tenant,sku,title,price,cost,available,category,description,featured,priority,tags,translations) values ${sql.join(rows, sql`,`)}`
          );
          await tx.execute(
            sql`insert into offers(tenant,sku,title,price,cost,available) values (${tenant},${flash},'Canvas',990,200,3)`
          );
          await post(
            tx,
            tenant,
            'opening',
            'inventory',
            'equity',
            BigInt(products.reduce((sum, p) => sum + p.available, 3)) * 200n
          );
          await tx.execute(
            sql`insert into vouchers(tenant,digest,cents,issued_by) values(${tenant},${digest(voucher(tenant))},1000,${owner.buyer})`
          );
          await configureAssets(tx, admin, {
            sku: studio,
            revision: 0,
            days: 30,
            devices: 1,
            guide: '演示授权，支持续费',
            filename: null,
            digest: null,
            downloads: 0,
            downloadDays: 0,
            updates: false,
          });
          const end = new Date(Date.now() + 86400000).toISOString();
          await createGroup(tx, admin, { sku: notes, price: '590', goal: 2, deadline: end });
          const family = products.find((p) => p.title.startsWith('Netflix 4K 家庭组'));
          if (!family) throw new Error('缺少拼团演示商品');
          await createGroup(tx, admin, { sku: family.sku, price: '1990', goal: 2, deadline: end });
          await createBundle(tx, admin, { title: 'Studio + Notes', price: '1590', skus: [studio, notes] });
          await configure(tx, admin, {
            sku: flash,
            version: 1,
            mode: 'flash',
            starts: new Date(Date.now() - 60000).toISOString(),
            ends: end,
            quota: 3,
            price: '490',
          });
          for (const { buyer } of accounts)
            await post(tx, tenant, `receipt:${buyer}`, 'cash', `wallet:${buyer}`, 5000n);
        }
      }
      const [actor] = await tx.execute<{ buyer: string }>(
        sql`select buyer from accounts where tenant=${tenant} and role=${input.role} and not suspended`
      );
      if (!actor) return reply({ code: 'UNAUTHORIZED' }, 401);
      if (guest) {
        const [match] = await tx.execute(
          sql`select 1 from accounts where tenant=${tenant} and buyer=${actor.buyer} and email=${guestAlias(guest)} and password_hash=${proof}`
        );
        if (!match) return reply({ code: 'CONFLICT' }, 409);
      }
      await tx.execute(sql`delete from sessions where tenant=${tenant} and buyer=${actor.buyer}`);
      const token = await issueSession(tx, tenant, actor.buyer);
      await tx.execute(
        sql`update sessions set expires_at=least(expires_at,((${day}::date+1)::timestamp at time zone 'UTC')) where digest=${digest(token)}`
      );
      return reply({ token });
    })
  );
}
// 每家演示店每天至多发起 60 次下单尝试。已创建订单的领取与退款不受此限。
async function reserveDemoAttempt(root: PostgresJsDatabase, tenant: string) {
  return withTenant(tenant, () =>
    tenantDatabase(root).execute(sql`insert into auth_limits(scope,attempts,expires_at)
 values(${`orders:${tenant}`},1,now()+interval '1 day')
 on conflict(scope) do update set attempts=auth_limits.attempts+1 where auth_limits.attempts<60 returning attempts`)
  );
}

async function payReceipt(tx: PostgresJsDatabase, tenant: string, buyer: string, id: string, cents: string) {
  // 仅演示库创建一笔完整的模拟渠道收据，金额以本人预留单为准。
  const [row] = await tx.execute<{
    id: string;
    tenant: string;
    buyer: string;
    request_id: string;
    cents: string;
  }>(sql`insert into alipay_topups(tenant,buyer,request_id,merchant,app_id,seller_id,cents,state,trade_no,paid_at)
 values(${tenant},${buyer},${id},${tenant},'sandbox',${tenant},${cents},'paid',${id},clock_timestamp()) returning id,tenant,buyer,request_id,cents::text`);
  await receive(tx, 'alipay', row);
}
async function settle(root: PostgresJsDatabase, { tenant, buyer }: SignedIn, id: string) {
  if (!z.uuid().safeParse(id).success) return reply({ code: 'INVALID' }, 400);
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      const [payment] = await tx.execute<{
        state: string;
        cents: string;
        checkout_id: string;
      }>(sql`select state,cents::text,checkout_id from checkout_payments
 where tenant=${tenant} and buyer=${buyer} and request_id=${id} and provider='alipay' for update`);
      if (!payment) return reply({ code: 'NOT_FOUND' }, 404);
      // 重放只确认原收据。过期、取消及库存变化交给共享收款事务裁决。
      if (payment.state !== 'pending') return reply({ ok: true });
      await payReceipt(tx, tenant, buyer, id, payment.cents);
      return reply({ ok: true });
    })
  );
}
// 仅替换外部渠道响应。退款申请、资金冻结、回查和记账共用主仓库实现。
async function processRefund(root: PostgresJsDatabase, { tenant, buyer }: SignedIn) {
  await withTenant(tenant, async () => {
    const db = tenantDatabase(root);
    const rows = await db.execute<{
      id: string;
      admin: string;
    }>(sql`select r.receipt_id as id,a.buyer as admin from checkout_refunds r
 join accounts a on a.tenant=r.tenant and a.role='admin'
 join alipay_topups t on t.tenant=r.tenant and t.id=r.receipt_id and t.app_id='sandbox'
 left join channel_returns c on c.tenant=r.tenant and c.topup=r.receipt_id and c.provider='alipay'
 where r.tenant=${tenant} and r.buyer=${buyer} and r.provider='alipay'
 and (r.destination is null or c.state='unknown') order by r.created_at limit 3`);
    for (const r of rows) {
      const source: Parameters<typeof checkChannel>[1] = {
        tenant,
        provider: 'alipay',
        merchant: tenant,
        platform: 'sandbox',
        payee: tenant,
        send: async () => ({}),
        query: async (row) => ({ receipt: row.request_no, state: 'succeeded' }),
      };
      const state = await channelReturn(db, [source], { tenant, buyer: r.admin }, r.id, '演示自动审核');
      if (state === 'unknown') await checkChannel(db, source, r.id);
    }
  });
}
// 体验站按代理建立独立分店。仅处理由当天体验登录创建的代理，不接受调用方指定的店铺或身份。
async function demoBranch(root: PostgresJsDatabase, actor: SignedIn) {
  const { tenant, buyer } = actor;
  if (actor.role !== 'agent' || actor.slug !== 'demo-' + tenant) return reply({ code: 'FORBIDDEN' }, 403);
  const slug = 'sub-' + tenant;
  const child = actorFor('branch:' + tenant, 'shop');
  return platformDatabase(root).transaction(async (tx) => {
    const [owner] = await tx.execute(
      sql`select buyer from accounts where tenant=${tenant} and buyer=${buyer} and role='agent' and not suspended and current_database()='accthub_demo' and current_user='accthub_runtime' and row_security_active('purchases') for update`
    );
    if (!owner) return reply({ code: 'FORBIDDEN' }, 403);
    const [created] = await tx.execute(
      sql`insert into tenants(tenant,slug,brand) values(${child},${slug},'星尘 AI 研选社') on conflict(tenant) do nothing returning tenant`
    );
    let administrator: string;
    if (created) {
      const [admin] = await tx.execute<{ buyer: string }>(
        sql`insert into accounts(tenant,email,password_hash,role) values(${child},'agent@example.invalid','-','admin') returning buyer`
      );
      await tx.execute(
        sql`insert into branches(parent,agent,branch,administrator) values(${tenant},${buyer},${child},${admin.buyer})`
      );
      administrator = admin.buyer;
      const sample = products.find((p) => p.title === 'Studio');
      if (!sample) throw new Error('缺少分店样品');
      await tx.execute(
        sql`insert into offers(tenant,sku,title,price,cost,available,instant) values(${child},${sample.sku},${sample.title},1690,${sample.price},3,true)`
      );
      await post(tx, child, 'opening', 'inventory', 'equity', BigInt(sample.price) * 3n);
      await authorizeSupply(tx, actor, {
        sku: sample.sku,
        source: sample.sku,
        cents: sample.price,
        units: 3,
      });
      const [customer] = await tx.execute<{ buyer: string }>(
        sql`insert into accounts(tenant,email,password_hash,role) values(${child},'buyer@example.invalid','-','member') returning buyer`
      );
      const manager = { tenant: child, buyer: administrator, role: 'admin' as const };
      const shopper = { tenant: child, buyer: customer.buyer };
      const requestId = crypto.randomUUID();
      await configureLimit(tx, manager, { version: 0, minutes: 60, capacity: 0, reviewCents: '1' });
      await openCheckout(tx, shopper, { sku: sample.sku, requestId, instant: true, expectedCents: '1690' });
      const attempt = await preparePayment(tx, shopper, requestId, { provider: 'alipay', cents: '1690' });
      await payReceipt(tx, child, customer.buyer, attempt.requestId, '1690');
      const [sale] = await tx.execute<{ id: string }>(
        sql`select id from purchases where tenant=${child} and buyer=${customer.buyer} and request_id=${requestId}`
      );
      if (!sale || !(await approve(tx, manager, sale.id, '分店订单已通过审核')))
        throw new Error('分店订单未进入待供货状态');
      await configureLimit(tx, manager, { version: 1, minutes: 60, capacity: 0, reviewCents: '0' });
      await bindAgentTenant(tx, child);
    } else {
      const [shop] = await tx.execute<{ administrator: string }>(
        sql`select administrator from branches where parent=${tenant} and agent=${buyer} and branch=${child}`
      );
      if (!shop) return reply({ code: 'FORBIDDEN' }, 403);
      administrator = shop.administrator;
      await bindAgentTenant(tx, child);
    }
    const [manager] = await tx.execute<{ buyer: string }>(
      sql`select buyer from accounts where tenant=${child} and buyer=${administrator} and role='admin' and not suspended and email='agent@example.invalid'`
    );
    if (!manager) return reply({ code: 'FORBIDDEN' }, 403);
    const token = await issueSession(tx, child, manager.buyer);
    await tx.execute(
      sql`update sessions set expires_at=least(expires_at,((now() at time zone 'UTC')::date+1)::timestamp at time zone 'UTC') where tenant=${child} and digest=${digest(token)}`
    );
    return reply({ token, slug });
  });
}
const writes = new Set([
  '/api/demo/branch',
  '/api/branches/desk/preferences',
  '/api/branches/desk/prices',
  '/api/branches/desk/customize',
  '/api/manage/coupons',

  '/api/auth/logout',
  '/api/redeem',
  '/api/demo/cashier',
  '/api/quote',
  '/api/referrals/quote',
  '/api/checkout/preflight',
  '/api/assets/favorites',
  '/api/assets/renew',
  '/api/notifications/read',
  '/api/notifications/watches',
  '/api/seats/language',
]);
const trade =
  /^\/api\/(?:orders(?:\/[a-f0-9-]{36}\/(?:claim|refund))?|groups\/[a-f0-9-]{36}\/join|bundles\/[a-f0-9-]{36}\/buy|pricing\/checkout)$/;
export default {
  async fetch(request: Request, env: Env) {
    const { pathname, origin } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/readyz')
      return reply({ revision: env.DEMO_REVISION, mode: 'demo', configured: !!env.DEMO_DATABASE_URL });
    if (request.method === 'GET' && pathname === '/api/setup/status')
      return reply({
        initialized: true,
        requires_setup: false,
        is_production: false,
        has_admin_secret: false,
      });
    if (request.method === 'GET' && pathname === '/api/oidc/status')
      return reply({ enabled: false, linked: false });
    if (request.method === 'GET' && pathname === '/api/shops/main/articles') return reply([]);
    if (request.method === 'GET' && pathname === '/api/site') return reply({ slug: 'main' });
    if (request.method === 'GET' && pathname === '/api/guest/policy')
      return reply({ enabled: true, overrides: {}, methods: [] });
    const guestPost = request.method === 'POST' && /^\/api\/guest\/(?:start|recover|quote)$/.test(pathname);
    const signin = pathname === '/api/demo/login' && request.method === 'POST';
    if (!pathname.startsWith('/api/') || !/^[/a-zA-Z0-9_-]+$/.test(pathname))
      return reply({ code: 'NOT_FOUND' }, 404);
    const order =
      request.method === 'POST' &&
      (trade.test(pathname) ||
        /^\/api\/branches\/orders\/[a-f0-9-]{36}\/fund$/.test(pathname) ||
        /^\/api\/(?:checkout(?:\/[a-f0-9-]{36}\/(?:payments|cancel))?|demo\/pay\/[a-f0-9-]{36})$/.test(
          pathname
        ) ||
        /^\/api\/assets\/[a-f0-9-]{36}\/(?:license|renew)$/.test(pathname) ||
        /^\/api\/refunds\/[a-f0-9-]{36}\/wallet$/.test(pathname) ||
        /^\/api\/support\/tickets(?:\/[1-9]\d{0,9})?$/.test(pathname) ||
        pathname === '/api/restock-alerts');
    if (request.method === 'POST') {
      if (
        request.headers.get('origin') !== origin ||
        (!guestPost && !signin && !order && !writes.has(pathname))
      )
        return reply({ code: 'FORBIDDEN' }, 403);
      if (
        pathname !== '/api/auth/logout' &&
        (request.headers.get('content-type') !== 'application/json' ||
          Number(request.headers.get('content-length') ?? Infinity) >
            (pathname.startsWith('/api/support/tickets') ? 12288 : 2048))
      )
        return reply({ code: 'INVALID' }, 400);
    } else if (request.method !== 'GET' || /^\/api\/(webhooks|oidc|open|reseller\/v1)(\/|$)/.test(pathname))
      return reply({ code: 'FORBIDDEN' }, 403);
    const token = request.headers.get('authorization')?.slice(7) ?? '';
    const publicRead =
      request.method === 'GET' &&
      (pathname === '/api/fx' || /^\/api\/shops\/demo-[0-9a-f-]{36}(?:\/articles)?$/.test(pathname));
    if (!guestPost && !signin && !publicRead && !/^[a-f0-9]{64}$/.test(token))
      return reply({ code: 'UNAUTHORIZED' }, 401);
    try {
      const client = database(env.DEMO_DATABASE_URL);
      try {
        const root = drizzle(client);
        if (guestPost) {
          const body = await request.json().catch(() => null);
          if (pathname === '/api/guest/quote') {
            const value = guestQuote(body);
            return value ? reply(value) : reply({ code: 'UNAVAILABLE' }, 409);
          }
          if (pathname === '/api/guest/recover') {
            const recovered = await recoverGuest(root, body);
            return recovered ? reply(recovered) : reply({ code: 'UNAUTHORIZED' }, 401);
          }
          const input = start.safeParse(body);
          if (!input.success || !guestQuote({ slug: input.data.slug, sku: input.data.sku }))
            return reply({ code: 'INVALID' }, 400);
          return await openShop(root, { seed: 'guest:' + input.data.secret, role: 'member' }, input.data);
        }
        if (signin) {
          const input = login.safeParse(await request.json().catch(() => null));
          if (!input.success) return reply({ code: 'INVALID' }, 400);
          return await openShop(root, input.data);
        }
        const payment = pathname === '/api/demo/cashier';
        const actor = !publicRead ? await session(platformDatabase(root), token) : undefined;
        if (pathname === '/api/demo/branch')
          return actor && request.method === 'POST'
            ? await demoBranch(root, actor)
            : reply({ code: 'FORBIDDEN' }, 403);
        if (actor?.role === 'admin' && pathname === '/api/manage/usdt/rate' && request.method === 'GET')
          return reply({ value: '67200', source: 'Sandbox' });
        const guest = actor?.slug.startsWith('g-');
        if (guest && !guestRoute(request.method, pathname)) return reply({ code: 'FORBIDDEN' }, 403);
        if (pathname === '/api/guest/receipt')
          return guest && actor
            ? reply(await guestReceipt(root, actor))
            : reply({ code: 'UNAUTHORIZED' }, 401);
        if (pathname === '/api/guest/history')
          return actor ? reply({ enabled: false, items: [] }) : reply({ code: 'UNAUTHORIZED' }, 401);
        if (pathname === '/api/manage/guest-policy')
          return actor && (actor.role === 'admin' || actor.role === 'agent')
            ? reply({ enabled: true, allowBranches: true, version: 0, restricted: false, overrides: {} })
            : reply({ code: 'FORBIDDEN' }, 403);
        if (payment && actor) return await cashier(root, actor, request);
        if ((payment || order) && !actor) return reply({ code: 'UNAUTHORIZED' }, 401);
        if (actor && order && !pathname.endsWith('/claim') && !pathname.endsWith('/refund')) {
          const [allowed] = await reserveDemoAttempt(root, actor.tenant);
          if (!allowed) return reply({ code: 'RATE_LIMITED' }, 429);
        }
        const response =
          guest && actor && pathname === '/api/checkout' && request.method === 'POST'
            ? reply(await guestCheckout(root, actor, await request.json().catch(() => null)))
            : actor && pathname.startsWith('/api/demo/pay/')
              ? await settle(root, actor, pathname.slice('/api/demo/pay/'.length))
              : await createApp(root).fetch(request);
        if (actor && order && response.ok) {
          if (pathname.endsWith('/refund') || pathname.startsWith('/api/demo/pay/'))
            await processRefund(root, actor);
          // 按交易推进时间线，同号重试可接管上次未完成的任务。空闲不查库。
          await withTenant(actor.tenant, async () => {
            for (let i = 0; i < 2; i++) {
              const result = await processNext(tenantDatabase(root), actor.tenant);
              if (result !== 'done') break;
            }
          });
        }
        return response;
      } finally {
        await client.end({ timeout: 1 });
      }
    } catch (error) {
      if (error instanceof Conflict) return reply({ code: error.message }, 409);
      console.error('演示请求未完成', error instanceof Error ? error.name : 'unknown');
      return reply({ code: 'UNAVAILABLE' }, 503);
    }
  },
};
