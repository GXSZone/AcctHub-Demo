import { createHash, timingSafeEqual } from 'node:crypto';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { guestMailbox, mailboxInput } from '../../packages/identity/mailbox.ts';
import { createReceipt, recoverReceipt } from '../../packages/identity/receipt.ts';
import { guestAllowed } from '../../packages/store/guest-policy.ts';
import { Conflict } from '../../packages/store/index.ts';
import { allowance, credentials } from '../../packages/identity/index.ts';

const address = z.string().trim().toLowerCase().max(254).pipe(z.email());
const slug = credentials.shape.slug;
const password = z.string().min(8).max(128);
const recover = z.strictObject({ slug, email: address, password, id: z.uuid() });
const start = z.strictObject({
  slug,
  sku: z.uuid(),
  email: address,
  password: password.optional(),
  secret: z.uuidv4(),
});

export const trialCoupons = new Map([
  ['BETA1', 50],
  ['BETA2', 100],
]);
// 模拟身份仅使用场景内的邮箱别名，原始邮箱不会进入数据库。
function alias(tenant: string, email: string) {
  return (
    createHash('sha256')
      .update(JSON.stringify([tenant, email]))
      .digest('hex') + '@guest.invalid'
  );
}

// Worker 使用 WebCrypto，查单、凭证轮换和订单归属仍由公共身份模块处理。
async function derive(password: string, salt: string) {
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: encoder.encode(salt), iterations: 100000, hash: 'SHA-256' },
    key,
    256
  );
  return Buffer.from(bits);
}
async function encode(password: string) {
  const salt = crypto.randomUUID();
  return salt + ':' + (await derive(password, salt)).toString('hex');
}
async function check(password: string, stored?: string) {
  const [salt, hash] = (stored ?? '').split(':');
  const expected = Buffer.from(hash ?? '', 'hex');
  const actual = await derive(password, salt || crypto.randomUUID());
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

export async function startGuest(db: Db, tenant: string, body: unknown) {
  const input = start.safeParse(body);
  if (!input.success) return null;
  const { sku, secret } = input.data;
  if (!(await guestAllowed(db, tenant, sku))) throw new Conflict('FORBIDDEN');
  const email = alias(tenant, input.data.email);
  if (
    !(await allowance(db, 'receipt:' + tenant, 30)) ||
    !(await allowance(db, 'receipt:' + tenant + ':' + email, 10))
  )
    throw new Conflict('RATE_LIMITED');
  if (!(await createReceipt(db, tenant, { ...input.data, email }, encode))) throw new Conflict('FORBIDDEN');
  return { token: secret };
}

export async function recoverGuest(db: Db, tenant: string, body: unknown) {
  const input = recover.safeParse(body);
  if (!input.success) return null;
  const { id, email, password } = input.data;
  if (
    !(await allowance(db, 'receipt-recover:' + id, 6)) ||
    !(await allowance(db, 'receipt-recover:' + tenant, 20))
  )
    throw new Conflict('RATE_LIMITED');
  return recoverReceipt(db, tenant, alias(tenant, email), id, password, check);
}

// 只把此场景内的别名交给查单内核，验证码返回本页，不发外部邮件。
export async function mailboxGuest(db: Db, tenant: string, body: unknown) {
  const parsed = mailboxInput.safeParse(body);
  if (!parsed.success) throw new Conflict('INVALID');
  const email = alias(tenant, parsed.data.email);
  let inbox: string | undefined;
  const value = await guestMailbox(db, tenant, { ...parsed.data, email }, tenant, async (_db, _tenant, _account, code) => {
    inbox = code;
  });
  if (value === 'limited') throw new Conflict('RATE_LIMITED');
  if (!value) throw new Conflict('FORBIDDEN');
  return inbox ? { inbox } : value;
}
