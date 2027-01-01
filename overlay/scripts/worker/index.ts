import { AsyncLocalStorage } from 'node:async_hooks';
import { saveRefundPolicy } from '../../packages/finance/refund-routing.ts';
import { importViews, stageView } from './views.ts';
import { openReceipt, payReceipt, sandboxChannel } from './payments.ts';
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
import { post } from '../../packages/ledger/index.ts';
import { configure } from '../../packages/pricing/index.ts';
import { Conflict } from '../../packages/store/index.ts';
import { decideListing } from '../../packages/store/listings.ts';
import { invitation } from '../../packages/store/partnerships.ts';
import { openCheckout } from '../../packages/store/checkout.ts';
import { authorizeSupply } from '../../packages/store/consignment.ts';
import { approve, configureLimit } from '../../packages/store/fulfillment.ts';
import { preparePayment } from '../../packages/store/tenders.ts';
import { receiptActor } from '../../packages/identity/receipt.ts';
import { startGuest, recoverGuest, mailboxGuest, trialCoupons } from './guest.ts';
import { products, welcome } from './products.ts';

type Env = {
  pool: ReturnType<typeof database>;
  day: string;
};
const login = z.strictObject({
  seed: z.string().regex(/^[a-f0-9]{64}$/),
  role: z.enum(['member', 'admin', 'agent', 'agentB']),
});
// 初始化模板只含公开商品资料，租户、库存归属和资金在各场景事务中独立写入。
const catalogSeed = JSON.stringify(products);
const headers = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers });
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export function actorFor(seed: string, day: string) {
  const hex = digest(`market7|${day}|${seed}`);
  return hex.slice(0, 32).replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5');
}
// 进程共享受限连接池，事务结束后释放连接，不缓存查询结果。
const options = {
  max: 4,
  idle_timeout: 30,
  connect_timeout: 3,
  // 同主机数据库重启后，连接池的下一次尝试不应晚于目录重读与任务探测。
  backoff: (attempts: number) => Math.min(1, 0.1 * 2 ** Math.min(attempts, 4)),
  connection: { statement_timeout: 12000, idle_in_transaction_session_timeout: 15000 },
  // 项目只使用驱动内置类型，避免每次请求重新扫描 pg_type。
  fetch_types: false,
  onnotice: () => undefined,
};
export function database(raw: string) {
  const url = new URL(raw);
  const local = url.hostname === '127.0.0.1' || url.hostname === 'demo-db';
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    url.username !== 'accthub_runtime' ||
    !url.password ||
    !/^\/accthub_demo_\d{8}$/.test(url.pathname) ||
    !local ||
    url.search ||
    url.hash
  )
    throw new Error('需要独立的演示库运行账号');
  return postgres(raw, { ...options, ssl: false });
}

const branchId = (parent: string, store: 'a' | 'b') => actorFor('branch:' + store, parent);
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
      const stores = await tx.execute<{ branch: string }>(
        sql`select branch from branches where parent=${tenant} and branch in (${branchId(tenant, 'a')},${branchId(tenant, 'b')})`
      );
      const branches = stores.map((row) => (row.branch === branchId(tenant, 'a') ? 'a' : 'b'));
      return reply({
        paid,
        code: unused ? voucher(tenant) : null,
        branches,
        shops: {
          main: actor.slug,
          a: branches.includes('a') ? 'sub-a-' + tenant : null,
          b: branches.includes('b') ? 'sub-b-' + tenant : null,
        },
      });
    })
  );
}

type Scenario = { tenant: string; day: string };
async function openShop(
  root: PostgresJsDatabase,
  { tenant, day }: Scenario,
  role?: z.infer<typeof login>['role']
) {
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      // 同一随机种子按日独立建店。禁止使用正式库、管理账号或关闭行级隔离的环境。
      const [gate] = await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${tenant},0))
   where current_database()='accthub_demo_'||to_char(clock_timestamp() at time zone 'UTC','YYYYMMDD') and current_user='accthub_runtime' and row_security_active('purchases')
   and (now() at time zone 'UTC')::date=${day}::date`);
      if (!gate) throw new Error('演示环境未就绪');
      const [store] = await tx.execute(sql`select 1 from tenants where tenant=${tenant}`);
      if (!store) {
        const quota = await tx.execute(sql`insert into auth_limits(scope,attempts,expires_at)
     select ${`demo:${day}`},1,now()+interval '2 days' where pg_database_size(current_database())<400000000
     on conflict(scope) do update set attempts=auth_limits.attempts+1 where auth_limits.attempts<300 returning attempts`);
        if (!quota.length) return reply({ code: 'RATE_LIMITED' }, 429);
        await tx.execute(
          sql`insert into tenants(tenant,slug,brand,announcement) values (${tenant},${`demo-${tenant}`},'AcctHub',${welcome})`
        );
        const accounts = await tx.execute<{
          buyer: string;
          role: string;
        }>(sql`insert into accounts(tenant,email,password_hash,role)
      select ${tenant},name||'@example.invalid','-',case when name='agentb' then 'agent' else name end from unnest(array['member','admin','agent','agentb']) name returning buyer,role`);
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
        const flash = crypto.randomUUID();
        await tx.execute(sql`
          insert into offers(tenant,sku,title,price,cost,available,category,description,featured,priority,tags,translations,instant)
          select ${tenant}::uuid,sku,title,price,200,available,category,description,featured,priority,tags,translations,coalesce(instant,false)
          from jsonb_to_recordset(${catalogSeed}::jsonb) as p(
            sku uuid,title text,price bigint,available integer,category text,description text,
            featured boolean,priority integer,tags jsonb,translations jsonb,instant boolean)
        `);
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
        await importViews(tx, tenant);
        await saveRefundPolicy(tx, admin, 'automatic', 0);
        for (const { buyer } of accounts)
          await post(tx, tenant, `receipt:${buyer}`, 'cash', `wallet:${buyer}`, 5000n);
      }
      if (!role) return reply({ ok: true });
      const [actor] = await tx.execute<{ buyer: string }>(
        sql`with subject as (select buyer from accounts where tenant=${tenant} and email=${role.toLowerCase() + '@example.invalid'} and role=${role === 'agentB' ? 'agent' : role} and not suspended),
        cleared as (delete from sessions where tenant=${tenant} and buyer=(select buyer from subject))
        select buyer from subject`
      );
      if (!actor) return reply({ code: 'UNAUTHORIZED' }, 401);
      const token = await issueSession(tx, tenant, actor.buyer);
      await tx.execute(
        sql`update sessions set expires_at=least(expires_at,((${day}::date+1)::timestamp at time zone 'UTC')) where digest=${digest(token)}`
      );
      return reply({ token });
    })
  );
}
// 交易和经营写操作各有独立额度。已创建订单的领取与退款不受此限。
async function reserveDemoAttempt(
  root: PostgresJsDatabase,
  tenant: string,
  scope: 'orders' | 'shop' = 'orders'
) {
  return withTenant(tenant, () =>
    tenantDatabase(root).execute(sql`insert into auth_limits(scope,attempts,expires_at)
 values(${`${scope}:${tenant}`},1,now()+interval '1 day')
 on conflict(scope) do update set attempts=auth_limits.attempts+1 where auth_limits.attempts<60 returning attempts`)
  );
}

async function settle(
  root: PostgresJsDatabase,
  { tenant, buyer }: Pick<SignedIn, 'tenant' | 'buyer'>,
  id: string
) {
  if (!z.uuid().safeParse(id).success) return reply({ code: 'INVALID' }, 400);
  // 与取消、收款共用预留后支付的锁序，避免与关单反向等待。等待锁后再读支付终态。
  return platformDatabase(root).transaction(async (tx) => {
    const [held] = await tx.execute<{ live: boolean }>(sql`
      select h.state='pending' and h.expires_at>clock_timestamp() as live from checkouts h
      join checkout_payments p on (h.tenant,h.buyer,h.request_id)=(p.tenant,p.buyer,p.checkout_id)
      where p.tenant=${tenant} and p.buyer=${buyer} and p.request_id=${id} and p.provider='alipay'
      for update of h`);
    if (!held) return reply({ code: 'NOT_FOUND' }, 404);
    const [payment] = await tx.execute<{
      state: string;
      cents: string;
      issued_at: string | null;
    }>(sql`select state,cents::text,issued_at from checkout_payments
 where tenant=${tenant} and buyer=${buyer} and request_id=${id} and provider='alipay' for update`);
    if (!payment) return reply({ code: 'NOT_FOUND' }, 404);
    // 重放只确认原收据。过期、取消及库存变化交给共享收款事务裁决。
    if (payment.state === 'closed') return reply({ code: 'ORDER_FINAL' }, 409);
    if (payment.state !== 'pending') return reply({ ok: true });
    // 创建支付后若进程尚未来得及登记渠道，凭原尝试恢复，不能另开一笔或复活已失效预留。
    if (!payment.issued_at) {
      if (!held.live) return reply({ code: 'ORDER_FINAL' }, 409);
      await openReceipt(tx, { tenant, buyer }, id, payment.cents);
    }
    await payReceipt(tx, tenant, buyer, id, payment.cents);
    return reply({ ok: true });
  });
}
// 体验站按代理建立独立分店。仅处理由当天体验登录创建的代理，不接受调用方指定的店铺或身份。
async function demoBranch(root: PostgresJsDatabase, actor: SignedIn, provision = false) {
  const { tenant, buyer } = actor;
  if (actor.role !== 'agent' || actor.slug !== 'demo-' + tenant) return reply({ code: 'FORBIDDEN' }, 403);
  const second = actor.email === 'agentb@example.invalid';
  const slug = (second ? 'sub-b-' : 'sub-a-') + tenant;
  const child = branchId(tenant, second ? 'b' : 'a');
  const brand = second ? '微光数字商店' : '星尘 AI 研选社';
  return platformDatabase(root).transaction(async (tx) => {
    const [owner] = await tx.execute(
      sql`select buyer from accounts where tenant=${tenant} and buyer=${buyer} and role='agent' and not suspended and current_database()='accthub_demo_'||to_char(clock_timestamp() at time zone 'UTC','YYYYMMDD') and current_user='accthub_runtime' and row_security_active('purchases') for update`
    );
    if (!owner) return reply({ code: 'FORBIDDEN' }, 403);
    const [created] = await tx.execute(
      sql`insert into tenants(tenant,slug,brand) values(${child},${slug},${brand}) on conflict(tenant) do nothing returning tenant`
    );
    let administrator: string;
    if (created) {
      const [admin] = await tx.execute<{ buyer: string }>(
        sql`insert into accounts(tenant,email,password_hash,role) values(${child},${actor.email},'-','admin') returning buyer`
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
      const [reviewer] = await tx.execute<{ buyer: string }>(
        sql`select buyer from accounts where tenant=${tenant} and email='admin@example.invalid' and role='admin' and not suspended`
      );
      if (!reviewer) throw new Error('缺少上架审核人');
      await decideListing(
        tx,
        { tenant, buyer: reviewer.buyer, role: 'admin' },
        {
          branch: child,
          sku: sample.sku,
          version: 1,
          approve: true,
          note: '演示商品首发审核',
        }
      );
      await post(tx, child, 'opening', 'inventory', 'equity', BigInt(sample.price) * 3n);
      await authorizeSupply(tx, actor, {
        branch: child,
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
      await saveRefundPolicy(tx, manager, 'automatic', 0);
      await configureLimit(tx, manager, { version: 0, minutes: 60, capacity: 0, reviewCents: '1' });
      if (second) {
        // 代收授权只允许主店写入。分店使用专属模拟商户，不与主店或其他分店共用。
        await bindAgentTenant(tx, tenant);
        await tx.execute(sql`insert into collection_rules(tenant,branch,sku,actor,merchant,revision)
          values(${tenant},${child},${sample.sku},${reviewer.buyer},${child},1)`);
      }
      await platformDatabase(tx).transaction(async (checkout) => {
        await openCheckout(checkout, shopper, {
          sku: sample.sku,
          requestId,
          instant: true,
          expectedCents: '1690',
          ...(second ? { collector: tenant } : {}),
        });
        const attempt = await preparePayment(
          checkout,
          shopper,
          requestId,
          {
            provider: 'alipay',
            cents: '1690',
          },
          child
        );
        await openReceipt(checkout, { tenant: child, buyer: customer.buyer }, attempt.requestId, '1690');
        await payReceipt(checkout, child, customer.buyer, attempt.requestId, '1690');
      });
      await bindAgentTenant(tx, child);
      const [sale] = await tx.execute<{ id: string }>(
        sql`select id from purchases where tenant=${child} and buyer=${customer.buyer} and request_id=${requestId}`
      );
      if (!sale || !(await approve(tx, manager, sale.id, '分店订单已通过审核')))
        throw new Error('分店订单未进入待供货状态');
      await configureLimit(tx, manager, { version: 1, minutes: 60, capacity: 0, reviewCents: '0' });
    } else {
      const [shop] = await tx.execute<{ administrator: string }>(
        sql`select administrator from branches where parent=${tenant} and agent=${buyer} and branch=${child}`
      );
      if (!shop) return reply({ code: 'FORBIDDEN' }, 403);
      administrator = shop.administrator;
      await bindAgentTenant(tx, child);
    }
    const [manager] = await tx.execute<{ buyer: string }>(
      sql`select buyer from accounts where tenant=${child} and buyer=${administrator} and role='admin' and not suspended and email=${actor.email}`
    );
    if (!manager) return reply({ code: 'FORBIDDEN' }, 403);
    if (provision) return reply({ ok: true });
    const token = await issueSession(tx, child, manager.buyer);
    await tx.execute(
      sql`update sessions set expires_at=least(expires_at,((now() at time zone 'UTC')::date+1)::timestamp at time zone 'UTC') where tenant=${child} and digest=${digest(token)}`
    );
    return reply({ token, slug });
  });
}
const writes = new Set([
  '/api/demo/branch',
  '/api/branches/fees',
  '/api/branches/plan',
  '/api/branches/prepurchases',
  '/api/branches/prepurchases/policy',
  '/api/branches/desk/preferences',
  '/api/branches/desk/prices',
  '/api/branches/desk/customize',
  '/api/manage/coupons',
  '/api/manage/stock/confirm',
  '/api/manage/guest-policy',
  '/api/branches/funds',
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
const shopOperation =
  /^\/api\/(?:partnerships(?:\/settle|\/[a-f0-9-]{36}\/(?:accept|end|return|sync|price))?|manage\/(?:listings(?:\/copy)?|products(?:\/[a-f0-9-]{36}\/archive)?))$/;
const partialRefund =
  /^\/api\/(?:orders\/[a-f0-9-]{36}\/partial-refunds|partial-refunds\/[a-f0-9-]{36}\/check)$/;
// 共用连接池和路由，事务及店铺上下文仅在请求内传递。
const connections = new AsyncLocalStorage<PostgresJsDatabase>();
const router = createApp(
  new Proxy({} as PostgresJsDatabase, {
    get(_target, key) {
      const db = connections.getStore();
      if (!db || (key !== 'execute' && key !== 'transaction')) throw new Error('缺少请求数据库上下文');
      return db[key].bind(db);
    },
  }),
  { checkoutMethods: { available: () => ['alipay'], merchant: (tenant: string) => tenant } }
);
function dispatch(root: PostgresJsDatabase, request: Request) {
  return connections.run(root, () => router.fetch(request));
}
const catalogPaths = new Set(['/api/auth/me', '/api/pricing', '/api/store', '/api/store/catalog']);
// 只处理内核明确标注的临时数据库故障。每次尝试单独建连并重新校验身份。
export async function catalogRead(request: Request, read: () => Promise<Response>) {
  const path = new URL(request.url).pathname;
  if (request.method !== 'GET' || !catalogPaths.has(path)) throw new Error('非目录读取');
  const response = await read();
  if (response.status !== 503 || response.headers.get('retry-after') !== '2' || request.signal.aborted)
    return response;
  console.warn('目录读取暂时不可用', path);
  await new Promise<void>((resolve) => setTimeout(resolve, 2000));
  if (request.signal.aborted) return response;
  const result = await read();
  console.info('目录重新读取结果', path, result.status);
  return result;
}

export default {
  async fetch(request: Request, env: Env) {
    const { pathname, origin } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/api/setup/status')
      return reply({
        initialized: true,
        requires_setup: false,
        is_production: false,
        has_admin_secret: false,
      });
    if (request.method === 'GET' && pathname === '/api/oidc/status')
      return reply({ enabled: false, linked: false });
    const day = env.day;
    const context = request.headers.get('X-Store-Context')?.match(/^([a-f0-9]{64})(?::([ab]))?$/);
    const branch = context?.[2] === 'a' || context?.[2] === 'b' ? context[2] : undefined;
    const parent = context ? actorFor(context[1], day) : undefined;
    const tenant = branch && parent ? branchId(parent, branch) : parent;
    const slug = parent ? (branch ? 'sub-' + branch + '-' : 'demo-') + parent : undefined;
    if (request.method === 'GET' && pathname === '/api/site')
      return slug ? reply({ slug }) : reply({ code: 'INVALID' }, 400);
    const storefront = request.method === 'GET' && pathname === '/api/storefront';
    const publicShop =
      request.method === 'GET' &&
      (storefront ||
        pathname.startsWith('/api/shops/') ||
        pathname === '/api/guest/policy' ||
        pathname === '/api/guest/form');
    if (storefront) {
      // 场景和当前分店只从本次体验上下文推导，浏览器的店铺参数没有切换权限。
      if (!slug) return reply({ code: 'INVALID' }, 400);
      const url = new URL(request.url);
      url.search = '';
      url.searchParams.set('shop', slug);
      request = new Request(url, request);
    } else if (publicShop) {
      const requested = pathname.startsWith('/api/shops/')
        ? pathname.split('/')[3]
        : new URL(request.url).searchParams.get('slug');
      if (!slug || (requested !== slug && requested !== 'sub-a-' + parent && requested !== 'sub-b-' + parent))
        return reply({ code: 'NOT_FOUND' }, 404);
    }
    const guestPost =
      request.method === 'POST' &&
      /^\/api\/guest\/(?:start|recover|quote|view|mailbox|cart-status)$/.test(pathname);
    const signin = pathname === '/api/demo/login' && request.method === 'POST';
    const partial =
      partialRefund.test(pathname) ||
      pathname === '/api/returns' ||
      /^\/api\/returns\/[a-f0-9-]{36}\/(start|check)$/.test(pathname);
    const collection = pathname === '/api/branches/collection';
    const siteWrite =
      (request.method === 'PATCH' && pathname === '/api/manage/site') ||
      (request.method === 'DELETE' && /^\/api\/manage\/site\/batch\/[a-f0-9-]{36}$/.test(pathname));
    const operating =
      pathname === '/api/audit/export' ||
      pathname === '/api/finance/reversals' ||
      siteWrite ||
      pathname === '/api/manage/site/batch' ||
      partial ||
      collection ||
      shopOperation.test(pathname);
    if (!pathname.startsWith('/api/') || !/^[/a-zA-Z0-9_-]+$/.test(pathname))
      return reply({ code: 'NOT_FOUND' }, 404);
    const order =
      request.method === 'POST' &&
      (trade.test(pathname) ||
        pathname === '/api/orders/cart' ||
        pathname === '/api/checkout/cart' ||
        /^\/api\/branches\/orders\/[a-f0-9-]{36}\/deliver$/.test(pathname) ||
        /^\/api\/(?:checkout(?:\/[a-f0-9-]{36}\/(?:payments|cancel))?|demo\/pay\/[a-f0-9-]{36})$/.test(
          pathname
        ) ||
        /^\/api\/assets\/[a-f0-9-]{36}\/(?:license|renew)$/.test(pathname) ||
        /^\/api\/refunds\/[a-f0-9-]{36}\/wallet$/.test(pathname) ||
        /^\/api\/support\/tickets(?:\/[1-9]\d{0,9})?$/.test(pathname) ||
        pathname === '/api/restock-alerts');
    if (request.method === 'POST' || siteWrite) {
      if (
        request.headers.get('origin') !== origin ||
        (!guestPost && !signin && !order && !operating && !writes.has(pathname))
      )
        return reply({ code: 'FORBIDDEN' }, 403);
      if (
        request.method !== 'DELETE' &&
        pathname !== '/api/auth/logout' &&
        (request.headers.get('content-type') !== 'application/json' ||
          Number(request.headers.get('content-length') ?? Infinity) >
            (pathname.startsWith('/api/support/tickets') || operating ? 12288 : 2048))
      )
        return reply({ code: 'INVALID' }, 400);
    } else if (request.method !== 'GET' || /^\/api\/(webhooks|oidc|open|reseller\/v1)(\/|$)/.test(pathname))
      return reply({ code: 'FORBIDDEN' }, 403);
    const token = request.headers.get('authorization')?.slice(7) ?? '';
    const publicRead = publicShop || (request.method === 'GET' && pathname === '/api/fx');
    const receipt =
      z.uuidv4().safeParse(token).success ||
      z.tuple([z.uuidv4(), z.uuid()]).safeParse(token.split('.')).success;
    if (!guestPost && !signin && !publicRead && !receipt && !/^[a-f0-9]{64}$/.test(token))
      return reply({ code: 'UNAUTHORIZED' }, 401);
    try {
      if (!receipt && request.method === 'GET' && catalogPaths.has(pathname)) {
        return await catalogRead(request, async () => dispatch(drizzle(env.pool), request));
      }
      const client = env.pool;
      const root = drizzle(client);
      // 只读浏览不消耗每日建店名额。首次登录或试购才建立场景，之后所有目录与策略都来自这家店。
      if (publicShop) {
        const response = await dispatch(root, request);
        if (response.status !== 404 || branch) return response;
        if (storefront || pathname === '/api/shops/' + slug)
          return reply({
            ...(storefront ? { slug, enabled: true, overrides: {}, methods: [] } : {}),
            offers: products,
            brand: 'AcctHub',
            announcement: welcome,
            paused: false,
          });
        if (pathname === '/api/guest/policy' && new URL(request.url).searchParams.get('slug') === slug)
          return reply({ enabled: true, overrides: {}, methods: [] });
        return response;
      }
      if (guestPost) {
        const body: unknown = await request.json().catch(() => null);
        const target = z.object({ slug: z.string() }).safeParse(body);
        if (!tenant || !target.success || target.data.slug !== slug) return reply({ code: 'FORBIDDEN' }, 403);
        if (!branch && pathname === '/api/guest/view' && (await stageView(root, tenant, request, body)))
          return reply({ ok: true });
        if (pathname === '/api/guest/recover') {
          const recovered = await recoverGuest(platformDatabase(root), tenant, body);
          return recovered ? reply(recovered) : reply({ code: 'UNAUTHORIZED' }, 401);
        }
        if (!branch && pathname !== '/api/guest/view' && pathname !== '/api/guest/cart-status') {
          const shop = await openShop(root, { tenant, day });
          if (!shop.ok) return shop;
        }
        if (pathname === '/api/guest/mailbox')
          return reply(await mailboxGuest(platformDatabase(root), tenant, body));
        if (pathname === '/api/guest/start') {
          const result = await startGuest(platformDatabase(root), tenant, body);
          return result ? reply(result) : reply({ code: 'INVALID' }, 400);
        }
        return await dispatch(
          root,
          new Request(request.url, {
            method: 'POST',
            headers: {
              origin,
              'Content-Type': 'application/json',
              'X-Visit': request.headers.get('X-Visit') ?? '',
              'X-Visit-Source': request.headers.get('X-Visit-Source') ?? '',
            },
            body: JSON.stringify(body),
          })
        );
      }
      if (signin) {
        const input = login.safeParse(await request.json().catch(() => null));
        if (!input.success) return reply({ code: 'INVALID' }, 400);
        const result = await openShop(root, { tenant: actorFor(input.data.seed, day), day }, input.data.role);
        if (!result.ok || !['agent', 'agentB'].includes(input.data.role)) return result;
        const { token } = z.object({ token: z.string() }).parse(await result.json());
        const agent = await session(platformDatabase(root), token);
        if (!agent) return reply({ code: 'UNAUTHORIZED' }, 401);
        const prepared = await demoBranch(root, agent, true);
        return prepared.ok ? reply({ token }) : prepared;
      }
      const payment = pathname === '/api/demo/cashier';
      // 普通请求交由内核中间件鉴权。仅在演示层需要使用身份时额外读取，不跨请求缓存会话。
      const needsActor =
        payment ||
        order ||
        operating ||
        pathname === '/api/demo/branch' ||
        pathname === '/api/branches/funds' ||
        pathname === '/api/manage/usdt/rate' ||
        pathname === '/api/partnerships' ||
        pathname === '/api/manage/site';
      const member = needsActor && !receipt ? await session(platformDatabase(root), token) : undefined;
      const guest = receipt ? await receiptActor(platformDatabase(root), token) : undefined;
      if (receipt && (!guest || guest.tenant !== tenant)) return reply({ code: 'UNAUTHORIZED' }, 401);
      if (
        receipt &&
        (payment ||
          pathname === '/api/orders' ||
          pathname === '/api/orders/cart' ||
          pathname === '/api/checkout/cart')
      )
        return reply({ code: 'FORBIDDEN' }, 403);
      if (pathname === '/api/demo/branch')
        return member && request.method === 'POST'
          ? await demoBranch(root, member)
          : reply({ code: 'FORBIDDEN' }, 403);
      const actor = member ?? guest;
      if (operating || pathname === '/api/branches/funds') {
        // 同一体验场景的主店和分店各有独立会话。供货邀请不能通过已知店铺短名跨场景建联。
        if (
          !parent ||
          !actor ||
          ![parent, branchId(parent, 'a'), branchId(parent, 'b')].includes(actor.tenant)
        )
          return reply({ code: 'FORBIDDEN' }, 403);
        if (request.method === 'POST' || siteWrite) {
          if (actor.role !== (pathname === '/api/branches/funds' ? 'agent' : 'admin'))
            return reply({ code: 'FORBIDDEN' }, 403);
          if (pathname === '/api/partnerships') {
            const target = invitation.safeParse(
              await request
                .clone()
                .json()
                .catch(() => null)
            );
            if (!target.success) return reply({ code: 'INVALID' }, 400);
            if (!['demo-', 'sub-a-', 'sub-b-'].some((prefix) => target.data.retailer === prefix + parent))
              return reply({ code: 'FORBIDDEN' }, 403);
          }
          const [allowed] = await reserveDemoAttempt(root, actor.tenant, 'shop');
          if (!allowed) return reply({ code: 'RATE_LIMITED' }, 429);
        }
      }
      if (actor?.role === 'admin' && pathname === '/api/manage/usdt/rate' && request.method === 'GET')
        return reply({ value: '67200', source: 'Sandbox' });
      if (payment && member) return await cashier(root, member, request);
      if ((payment || order) && !actor) return reply({ code: 'UNAUTHORIZED' }, 401);
      if (actor && order && !pathname.endsWith('/claim') && !pathname.endsWith('/refund')) {
        const [allowed] = await reserveDemoAttempt(root, actor.tenant);
        if (!allowed) return reply({ code: 'RATE_LIMITED' }, 429);
      }
      const registered = collection && parent ? branchId(parent, 'b') : undefined;
      const response =
        actor && request.method === 'POST' && pathname.startsWith('/api/demo/pay/')
          ? await settle(root, actor, pathname.slice('/api/demo/pay/'.length))
          : !partial && !registered
            ? await dispatch(root, request)
            : await createApp(root, {
                channels: partial && actor ? [sandboxChannel(root, actor.tenant)] : undefined,
                registrations:
                  registered && parent
                    ? [{ tenant: registered, merchant: registered, platform: parent, active: true }]
                    : undefined,
              }).fetch(request);
      if (actor && order && response.ok && pathname.endsWith('/payments')) {
        const p = z.object({ requestId: z.uuid(), cents: z.string() }).parse(await response.clone().json());
        await withTenant(actor.tenant, () => openReceipt(tenantDatabase(root), actor, p.requestId, p.cents));
      }
      return response;
    } catch (error) {
      if (error instanceof Conflict)
        return reply(
          { code: error.message },
          error.message === 'FORBIDDEN' ? 403 : error.message === 'RATE_LIMITED' ? 429 : 409
        );
      const route = catalogPaths.has(pathname) ? pathname : 'other';
      const code = error instanceof Error && 'code' in error ? error.code : null;
      const reason =
        typeof code === 'string' &&
        /^(?:08[A-Z0-9]{3}|57P0[123]|ECONNRESET|ETIMEDOUT|CONNECT_TIMEOUT|CONNECTION_CLOSED|EAI_AGAIN|ENOTFOUND)$/.test(
          code
        )
          ? code
          : 'unknown';
      console.error('演示请求未完成', route, reason);
      return reply({ code: 'UNAVAILABLE' }, 503);
    }
  },
};
