import { guestDetails } from '../../packages/store/guest-orders.ts';
import { openCheckout } from '../../packages/store/checkout.ts';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { command, coupon } from '../../packages/contracts/store.ts';
import { platformDatabase, tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { allowance, issueSession, type SignedIn } from '../../packages/identity/index.ts';
import { Conflict } from '../../packages/store/index.ts';
import { products } from './products.ts';

const address = z.string().trim().toLowerCase().max(254).pipe(z.email());
const slug = z.enum(['main', 'studio']);
const password = z.string().min(8).max(128);
const quote = z.strictObject({ slug, sku: z.uuid(), coupon: coupon.optional() });
const recover = z.strictObject({ slug, email: address, password, id: z.uuid() });
export const start = z.strictObject({
  slug,
  sku: z.uuid(),
  email: address,
  password: password.optional(),
  secret: z.uuidv4(),
});
export type Guest = z.infer<typeof start>;

export const trialCoupons = new Map([
  ['BETA1', 50],
  ['BETA2', 100],
]);
export function guestQuote(body: unknown) {
  const result = quote.safeParse(body);
  if (!result.success) return null;
  const item = products.find((p) => p.sku === result.data.sku);
  const value = result.data.coupon ? trialCoupons.get(result.data.coupon) : 0;
  if (!item?.available || value === undefined) return null;
  const discount = BigInt(value);
  return { price: String(BigInt(item.price) - discount), pricing: { discount: String(discount) } };
}

// 演示账号只持有商品和分站标识。用户填写的邮箱仅参与查单校验。
export const guestAlias = (input: Guest) => `${input.sku}@${input.slug}.guest.invalid`;
export const guestShop = (day: string, tenant: string) => `g-${day.replaceAll('-', '')}-${tenant}`;
export async function guestProof(tenant: string, input: { email: string; password?: string }) {
  if (!input.password) return '-';
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(JSON.stringify([input.email, input.password])),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: encoder.encode(tenant), iterations: 100000, hash: 'SHA-256' },
    key,
    256
  );
  return Buffer.from(bits).toString('hex');
}

export async function recoverGuest(root: Db, body: unknown) {
  const input = recover.safeParse(body);
  if (!input.success) return null;
  const { id, slug } = input.data;
  const platform = platformDatabase(root);
  const [row] = await platform.execute<{ tenant: string; buyer: string }>(sql`
    select p.tenant,p.buyer from checkouts p join accounts a using(tenant,buyer)
    join tenants t using(tenant) where (p.request_id=${id} or exists(select 1 from purchases o where o.tenant=p.tenant and o.buyer=p.buyer and o.request_id=p.request_id and o.id=${id})) and a.email=p.sku::text||'@'||${slug}||'.guest.invalid'
    and t.slug='g-'||to_char(now() at time zone 'UTC','YYYYMMDD')||'-'||p.tenant::text
    and a.role='member' and not a.suspended and a.password_hash<>'-'`);
  if (!row || !(await allowance(platform, `demo-lookup:${id}`, 5))) return null;
  const { tenant, buyer } = row;
  const proof = await guestProof(tenant, input.data);
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      const [found] = await tx.execute(
        sql`select 1 from accounts where tenant=${tenant} and buyer=${buyer} and password_hash=${proof} and not suspended for update`
      );
      if (!found) return null;
      await tx.execute(sql`delete from sessions where tenant=${tenant} and buyer=${buyer}`);
      const token = await issueSession(tx, tenant, buyer);
      await tx.execute(
        sql`update sessions set expires_at=least(expires_at,((now() at time zone 'UTC')::date+1)::timestamp at time zone 'UTC') where tenant=${tenant} and buyer=${buyer}`
      );
      return { token };
    })
  );
}

export function guestReceipt(root: Db, { tenant, buyer, email }: SignedIn) {
  const [sku, domain] = email.split('@');
  return withTenant(tenant, async () => {
    const details = await guestDetails(tenantDatabase(root), { tenant, buyer });
    return {
      ...details,
      requestId: details.checkout?.requestId ?? null,
      email: 'guest@example.invalid',
      sku,
      slug: domain.split('.')[0],
    };
  });
}

// 店铺内仅有这一笔游客付款。先锁定买家再检查请求号，防止并发产生第二笔付款。
export async function guestCheckout(root: Db, actor: SignedIn, body: unknown) {
  const input = command.safeParse(body);
  if (!input.success || input.data.promoCents || input.data.sku !== actor.email.split('@')[0])
    throw new Conflict('INVALID');
  const { tenant, buyer } = actor;
  return withTenant(tenant, () =>
    tenantDatabase(root).transaction(async (tx) => {
      await tx.execute(sql`select buyer from accounts where tenant=${tenant} and buyer=${buyer} for update`);
      const [prior] = await tx.execute(
        sql`select 1 from checkouts where tenant=${tenant} and buyer=${buyer} and request_id<>${input.data.requestId}`
      );
      if (prior) throw new Conflict('REQUEST_CHANGED');
      return openCheckout(tx, actor, input.data);
    })
  );
}

export function guestRoute(method: string, path: string) {
  if (/^\/api\/support\/tickets(?:\/[1-9]\d{0,9})?$/.test(path)) return true;
  if (
    method === 'GET' &&
    (path === '/api/assets' ||
      path === '/api/support' ||
      path === '/api/refunds' ||
      /^\/api\/orders\/[a-f0-9-]{36}\/card$/.test(path))
  )
    return true;
  if (method === 'POST' && /^\/api\/assets\/[a-f0-9-]{36}\/license$/.test(path)) return true;
  if (method === 'GET')
    return /^\/api\/(?:guest\/receipt|checkout(?:\/results|\/intents\/[a-f0-9-]{36})?|orders(?:\/request)?\/[a-f0-9-]{36})$/.test(
      path
    );
  return (
    method === 'POST' &&
    /^\/api\/(?:orders\/[a-f0-9-]{36}\/(?:claim|refund)|checkout(?:\/[a-f0-9-]{36}\/(?:payments|cancel))?|demo\/pay\/[a-f0-9-]{36})$/.test(
      path
    )
  );
}
