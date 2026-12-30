import { AsyncLocalStorage } from 'node:async_hooks';
import { channelReturn, checkChannel } from '../../packages/returns/channels.ts';
import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { z } from 'zod';
import { runListings } from '../../packages/sites/batch.ts';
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
import { decideListing } from '../../packages/store/listings.ts';
import { invitation } from '../../packages/store/partnerships.ts';
import { applyDuePrices } from '../../packages/store/supply-price.ts';
import { openCheckout } from '../../packages/store/checkout.ts';
import { authorizeSupply } from '../../packages/store/consignment.ts';
import { approve, configureLimit } from '../../packages/store/fulfillment.ts';
import { preparePayment, receive } from '../../packages/store/tenders.ts';
import { receiptActor } from '../../packages/identity/receipt.ts';
import { startGuest, recoverGuest, mailboxGuest, trialCoupons } from './guest.ts';
import { products } from './products.ts';

type Env = {
  DEMO_DATABASE_URL?: string;
  DEMO_DB?: { connectionString: string };
  DEMO_REVISION?: string;
  DEMO_BUILD?: string;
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
// 连接仅在当前请求存活。远端由 Hyperdrive 复用到 Neon 的 TLS 连接，禁止缓存查询结果。
const options = {
  max: 1,
  connect_timeout: 8,
  // 项目只使用驱动内置类型，避免每次请求重新扫描 pg_type。
  fetch_types: false,
  onnotice: () => undefined,
};
function connectDatabase(env: Env) {
  if (env.DEMO_DB) return postgres(env.DEMO_DB.connectionString, options);
  if (!env.DEMO_DATABASE_URL) throw new Error('缺少演示库绑定');
  return database(env.DEMO_DATABASE_URL);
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
  return postgres(raw, { ...options, ssl: !local });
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
          sql`insert into tenants(tenant,slug,brand,announcement) values (${tenant},${`demo-${tenant}`},'AcctHub','演示商城 · 仅供体验，请勿提交真实资料或资金。每日 UTC 00:00 重置。')`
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
async function settle(
  root: PostgresJsDatabase,
  { tenant, buyer }: Pick<SignedIn, 'tenant' | 'buyer'>,
  id: string
) {
  if (!z.uuid().safeParse(id).success) return reply({ code: 'INVALID' }, 400);
  // 与正式回调相同，先按凭证买家锁定付款单，再在同一事务内核销跨店采购。
  return platformDatabase(root).transaction(async (tx) => {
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
  });
}
// 仅替换外部渠道响应。退款申请、资金冻结、回查和记账共用主仓库实现。
function sandboxChannel(tenant: string): Parameters<typeof checkChannel>[1] {
  return {
    tenant,
    provider: 'alipay',
    merchant: tenant,
    platform: 'sandbox',
    payee: tenant,
    partialRefunds: true,
    send: async () => ({}),
    query: async (row) => ({ receipt: row.request_no, state: 'succeeded' }),
  };
}

async function processRefund(
  root: PostgresJsDatabase,
  { tenant, buyer }: Pick<SignedIn, 'tenant' | 'buyer'>
) {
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
      const source = sandboxChannel(tenant);
      const state = await channelReturn(db, [source], { tenant, buyer: r.admin }, r.id, '演示自动审核');
      if (state === 'unknown') await checkChannel(db, source, r.id);
    }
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
      sql`select buyer from accounts where tenant=${tenant} and buyer=${buyer} and role='agent' and not suspended and current_database()='accthub_demo' and current_user='accthub_runtime' and row_security_active('purchases') for update`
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
        const attempt = await preparePayment(checkout, shopper, requestId, {
          provider: 'alipay',
          cents: '1690',
        });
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
// 每个隔离实例只注册一次公共路由。连接仅在本次 fetch 内可用，绝不跨请求共享客户端。
const connections = new AsyncLocalStorage<PostgresJsDatabase>();
const router = createApp(
  new Proxy({} as PostgresJsDatabase, {
    get(_target, key) {
      const db = connections.getStore();
      if (!db || (key !== 'execute' && key !== 'transaction')) throw new Error('缺少请求数据库上下文');
      return db[key].bind(db);
    },
  }),
  undefined,
  undefined,
  () => ['alipay']
);
function dispatch(root: PostgresJsDatabase, request: Request) {
  return connections.run(root, () => router.fetch(request));
}
const catalogPaths = new Set(['/api/auth/me', '/api/pricing', '/api/store']);
// 只处理内核明确标注的临时数据库故障。每次尝试单独建连并重新校验身份。
export async function catalogRead(request: Request, read: () => Promise<Response>) {
  const path = new URL(request.url).pathname;
  if (request.method !== 'GET' || !catalogPaths.has(path))
    throw new Error('非目录读取');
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
  async fetch(request: Request, env: Env, ctx?: { waitUntil(task: Promise<void>): void }) {
    const { pathname, origin } = new URL(request.url);
    if (request.method === 'GET' && pathname === '/readyz')
      return reply({ revision: env.DEMO_REVISION, build: env.DEMO_BUILD, mode: 'demo', configured: !!(env.DEMO_DB || env.DEMO_DATABASE_URL), pooled: !!env.DEMO_DB });
    if (request.method === 'GET' && pathname === '/api/setup/status')
      return reply({
        initialized: true,
        requires_setup: false,
        is_production: false,
        has_admin_secret: false,
      });
    if (request.method === 'GET' && pathname === '/api/oidc/status')
      return reply({ enabled: false, linked: false });
    const day = new Date().toISOString().slice(0, 10);
    const context = request.headers.get('X-Store-Context')?.match(/^([a-f0-9]{64})(?::([ab]))?$/);
    const branch = context?.[2] === 'a' || context?.[2] === 'b' ? context[2] : undefined;
    const parent = context ? actorFor(context[1], day) : undefined;
    const tenant = branch && parent ? branchId(parent, branch) : parent;
    const slug = parent ? (branch ? 'sub-' + branch + '-' : 'demo-') + parent : undefined;
    if (request.method === 'GET' && pathname === '/api/site')
      return slug ? reply({ slug }) : reply({ code: 'INVALID' }, 400);
    const publicShop =
      request.method === 'GET' &&
      (pathname.startsWith('/api/shops/') ||
        pathname === '/api/guest/policy' ||
        pathname === '/api/guest/form');
    if (publicShop) {
      const requested = pathname.startsWith('/api/shops/')
        ? pathname.split('/')[3]
        : new URL(request.url).searchParams.get('slug');
      if (!slug || (requested !== slug && requested !== 'sub-a-' + parent && requested !== 'sub-b-' + parent))
        return reply({ code: 'NOT_FOUND' }, 404);
    }
    const guestPost =
      request.method === 'POST' && /^\/api\/guest\/(?:start|recover|quote|view|mailbox)$/.test(pathname);
    const signin = pathname === '/api/demo/login' && request.method === 'POST';
    const partial = partialRefund.test(pathname);
    const collection = pathname === '/api/branches/collection';
    const siteWrite =
      (request.method === 'PATCH' && pathname === '/api/manage/site') ||
      (request.method === 'DELETE' && /^\/api\/manage\/site\/batch\/[a-f0-9-]{36}$/.test(pathname));
    const operating =
      pathname === '/api/audit/export' ||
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
    const receipt = z.uuidv4().safeParse(token).success ||
      z.tuple([z.uuidv4(), z.uuid()]).safeParse(token.split('.')).success;
    if (!guestPost && !signin && !publicRead && !receipt && !/^[a-f0-9]{64}$/.test(token))
      return reply({ code: 'UNAUTHORIZED' }, 401);
    try {
      if (!receipt && request.method === 'GET' && catalogPaths.has(pathname)) {
        return await catalogRead(request, async () => {
          const connection = connectDatabase(env);
          try {
            return await dispatch(drizzle(connection), request);
          } finally {
            await connection.end({ timeout: 1 }).catch(() => console.warn('目录连接清理失败', pathname));
          }
        });
      }
      const client = connectDatabase(env);
      let timeline: Promise<void> | undefined;
      try {
        const root = drizzle(client);
        // 只读浏览不消耗每日建店名额。首次登录或试购才建立场景，之后所有目录与策略都来自这家店。
        if (publicShop && parent && /^\/api\/shops\/[^/]+$/.test(pathname)) {
          const target = pathname.split('/')[3];
          const store =
            target === 'sub-a-' + parent
              ? branchId(parent, 'a')
              : target === 'sub-b-' + parent
                ? branchId(parent, 'b')
                : parent;
          await withTenant(store, () => runListings(tenantDatabase(root), store));
          await applyDuePrices(platformDatabase(root), store);
        }
        if (publicShop) {
          const response = await dispatch(root, request);
          if (response.status !== 404 || branch) return response;
          if (pathname === '/api/shops/' + slug)
            return reply({
              offers: products,
              brand: 'AcctHub',
              announcement: '演示商城 · 仅供体验，请勿提交真实资料或资金。每日 UTC 00:00 重置。',
              paused: false,
            });
          if (pathname === '/api/guest/policy' && new URL(request.url).searchParams.get('slug') === slug)
            return reply({ enabled: true, overrides: {}, methods: [] });
          return response;
        }
        if (guestPost) {
          const body: unknown = await request.json().catch(() => null);
          const target = z.object({ slug: z.string() }).safeParse(body);
          if (!tenant || !target.success || target.data.slug !== slug)
            return reply({ code: 'FORBIDDEN' }, 403);
          if (pathname === '/api/guest/recover') {
            const recovered = await recoverGuest(platformDatabase(root), tenant, body);
            return recovered ? reply(recovered) : reply({ code: 'UNAUTHORIZED' }, 401);
          }
          if (!branch && pathname !== '/api/guest/view') {
            const shop = await openShop(root, { tenant, day });
            if (!shop.ok) return shop;
          }
          if (pathname === '/api/guest/mailbox') return reply(await mailboxGuest(platformDatabase(root), tenant, body));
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
          const result = await openShop(
            root,
            { tenant: actorFor(input.data.seed, day), day },
            input.data.role
          );
          if (!result.ok || !['agent', 'agentB'].includes(input.data.role)) return result;
          const { token } = z.object({ token: z.string() }).parse(await result.json());
          const agent = await session(platformDatabase(root), token);
          if (!agent) return reply({ code: 'UNAUTHORIZED' }, 401);
          const prepared = await demoBranch(root, agent, true);
          return prepared.ok ? reply({ token }) : prepared;
        }
        const payment = pathname === '/api/demo/cashier';
        // 普通请求交由内核中间件鉴权。仅在演示层需要使用身份时额外读取，不跨请求缓存会话。
        const needsActor = payment || order || operating || pathname === '/api/demo/branch' ||
          pathname === '/api/branches/funds' || pathname === '/api/manage/usdt/rate' ||
          pathname === '/api/partnerships' || pathname === '/api/manage/site';
        const member = needsActor && !receipt ? await session(platformDatabase(root), token) : undefined;
        const guest = receipt ? await receiptActor(platformDatabase(root), token) : undefined;
        if (receipt && (!guest || guest.tenant !== tenant)) return reply({ code: 'UNAUTHORIZED' }, 401);
        if (receipt && (payment || pathname === '/api/orders' || pathname === '/api/orders/cart' || pathname === '/api/checkout/cart')) return reply({ code: 'FORBIDDEN' }, 403);
        if (pathname === '/api/demo/branch')
          return member && request.method === 'POST'
            ? await demoBranch(root, member)
            : reply({ code: 'FORBIDDEN' }, 403);
        const actor = member ?? guest;
        if (member?.role === 'admin' && pathname === '/api/partnerships' && request.method === 'GET')
          await applyDuePrices(platformDatabase(root), member.tenant);
        if (member && pathname === '/api/manage/site' && request.method === 'GET')
          await withTenant(member.tenant, () => runListings(tenantDatabase(root), member.tenant));
        if (operating || pathname === '/api/branches/funds') {
          // 同一体验场景的主店和分店各有独立会话。供货邀请不能通过已知店铺短名跨场景建联。
          if (
            !parent ||
            !actor ||
            ![parent, branchId(parent, 'a'), branchId(parent, 'b')].includes(actor.tenant)
          )
            return reply({ code: 'FORBIDDEN' }, 403);
          if (request.method === 'POST' || siteWrite) {
            if (actor.role !== (pathname === '/api/branches/funds' ? 'agent' : 'admin')) return reply({ code: 'FORBIDDEN' }, 403);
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
              : await createApp(
                  root,
                  partial && actor ? [sandboxChannel(actor.tenant)] : undefined,
                  registered && parent
                    ? [{ tenant: registered, merchant: registered, platform: parent, active: true }]
                    : undefined
                ).fetch(request);
        if (actor && order && response.ok) {
          if (pathname.endsWith('/refund') || pathname.startsWith('/api/demo/pay/'))
            await processRefund(root, actor);
          // 支付意图与库存提醒不会写入订单事件。交易提交后再投递时间线，租约到期可接管。
          if (pathname !== '/api/restock-alerts' && !pathname.endsWith('/payments')) {
            timeline = withTenant(actor.tenant, async () => {
              const db = tenantDatabase(root);
              for (let i = 0; i < 2; i++) {
                if (await processNext(db, actor.tenant) !== 'done') break;
              }
            });
          }
        }
        return response;
      } finally {
        // 后台工作完成前保留当前连接。清理失败不能把已经提交的支付改报为失败。
        const finish = async () => {
          try {
            await timeline;
          } catch {
            console.warn('时间线待恢复');
          } finally {
            await client.end({ timeout: 1 }).catch(() => console.warn('连接清理失败'));
          }
        };
        if (ctx) ctx.waitUntil(finish());
        else await finish();
      }
    } catch (error) {
      if (error instanceof Conflict)
        return reply(
          { code: error.message },
          error.message === 'FORBIDDEN' ? 403 : error.message === 'RATE_LIMITED' ? 429 : 409
        );
      const route = catalogPaths.has(pathname) ? pathname : 'other';
      const code = error instanceof Error && 'code' in error ? error.code : null;
      const reason = typeof code === 'string' && /^(?:08[A-Z0-9]{3}|57P0[123]|ECONNRESET|ETIMEDOUT|CONNECT_TIMEOUT|CONNECTION_CLOSED|EAI_AGAIN|ENOTFOUND)$/.test(code) ? code : 'unknown';
      console.error('演示请求未完成', route, reason);
      return reply({ code: 'UNAVAILABLE' }, 503);
    }
  },
};
