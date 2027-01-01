import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { issueSession } from '../../packages/identity/index.ts';
import { drizzle } from 'drizzle-orm/postgres-js';
import { tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { saveRefundPolicy } from '../../packages/finance/refund-routing.ts';
import { createGroup, joinGroup } from '../../packages/group/index.ts';
import { post, reconcile, balance } from '../../packages/ledger/index.ts';
import { openCheckout, cancelCheckout } from '../../packages/store/checkout.ts';
import { configureLimit, approve, needsReview } from '../../packages/store/fulfillment.ts';
import { buy } from '../../packages/store/index.ts';
import { preparePayment } from '../../packages/store/tenders.ts';
import demo, { actorFor, database } from './index.ts';
import { openReceipt, payReceipt } from './payments.ts';
import { dayName } from './daily.mjs';

// 停止后台循环后经受限运行角色留下四类待办。只在当前临时集群造数据和推进到期时间。
export async function prepareBacklog(admin, uri) {
  const url = new URL(uri);
  assert.equal(url.hostname, '127.0.0.1');
  const seed = randomBytes(32).toString('hex');
  const tenant = actorFor(seed, new Date().toISOString().slice(0, 10)),
    buyer = randomUUID(),
    sku = randomUUID();
  const stranded = { tenant, buyer: randomUUID(), role: 'member' };
  const customer = { tenant, buyer, role: 'member' },
    owner = { tenant, buyer: randomUUID(), role: 'admin' };
  const pool = database(new URL('/' + dayName(new Date()), url).href),
    db = tenantDatabase(drizzle(pool));
  const previous = process.env.STORE_PAYMENT_FEES;
  const fees = JSON.stringify([{ provider: 'alipay', tenant, merchant: tenant, bps: 0, version: 1 }]);
  const restore = () => {
    if (previous === undefined) delete process.env.STORE_PAYMENT_FEES;
    else process.env.STORE_PAYMENT_FEES = previous;
  };
  try {
    process.env.STORE_PAYMENT_FEES = fees;
    await admin`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
    await admin`insert into accounts(tenant,buyer,role,email,password_hash) values
   (${tenant},${buyer},'member','buyer@example.invalid','-'),(${tenant},${stranded.buyer},'member','stranded@example.invalid','-'),(${tenant},${owner.buyer},'admin','owner@example.invalid','-')`;
    await admin`insert into offers(tenant,sku,title,price,cost,available,instant) values(${tenant},${sku},'恢复测试',600,0,10,true)`;
    return await withTenant(tenant, async () => {
      await post(db, tenant, 'opening', 'cash', 'wallet:' + buyer, 2000n);
      await saveRefundPolicy(db, owner, 'automatic', 0);
      const input = { sku, instant: true, expectedCents: '600' };
      const id = randomUUID();
      await openCheckout(db, customer, { ...input, requestId: id });
      const payment = await preparePayment(db, customer, id, { provider: 'alipay', cents: '600' }, tenant);
      await openReceipt(db, customer, payment.requestId, payment.cents);
      await cancelCheckout(db, customer, id);
      await db.transaction((tx) => payReceipt(tx, tenant, buyer, payment.requestId, payment.cents));
      assert.equal(await balance(db, tenant, 'return_due:' + buyer), 600n);
      const group = await createGroup(db, owner, {
        sku,
        goal: 2,
        price: '400',
        deadline: new Date(Date.now() + 3600000).toISOString(),
      });
      const joined = await joinGroup(db, customer, group.id, '400');
      await configureLimit(db, owner, { version: 0, capacity: 0, minutes: 60, reviewCents: '500' });
      const review = await buy(db, customer, { ...input, requestId: randomUUID() });
      assert.ok(review.reviewPending);
      const pending = randomUUID();
      await openCheckout(db, customer, { ...input, requestId: pending });
      const never = await preparePayment(db, customer, pending, { provider: 'alipay', cents: '600' }, tenant);
      const original = randomUUID();
      await openCheckout(db, stranded, { ...input, requestId: original });
      const unissued = await preparePayment(
        db,
        stranded,
        original,
        { provider: 'alipay', cents: '600' },
        tenant
      );
      const token = await issueSession(db, tenant, stranded.buyer);
      const expiredToken = await issueSession(db, tenant, buyer);
      await admin`update checkouts set expires_at=clock_timestamp()-interval '1 minute' where tenant=${tenant} and request_id=${pending}`;
      await admin`update group_sales set deadline=clock_timestamp()-interval '1 minute' where tenant=${tenant} and id=${group.id}`;
      return async (restarted) => {
        const recovered = tenantDatabase(drizzle(restarted.pool));
        const [state] = await admin`select c.state as expired,p.state as refunded,r.destination as original,
      (select count(*)::int from demo_receipts d where d.tenant=c.tenant) as receipts
      from checkouts c join purchases p using(tenant) join checkout_refunds r using(tenant)
      where c.tenant=${tenant} and c.request_id=${pending} and p.id=${joined.id} and r.payment=${payment.requestId}`;
        assert.deepEqual(state, {
          expired: 'expired',
          refunded: 'refunded',
          original: 'channel',
          receipts: 1,
        });
        await withTenant(tenant, async () => {
          assert.equal(await balance(recovered, tenant, 'return_due:' + buyer), 0n);
          assert.equal(await balance(recovered, tenant, 'wallet:' + buyer), 1400n);
          assert.ok(await needsReview(recovered, tenant, review.id));
          assert.equal(await approve(recovered, owner, review.id, '恢复后完成人工核对'), true);
          assert.equal(await approve(recovered, owner, review.id, '重复核对'), false);
          assert.equal((await reconcile(recovered, tenant)).length, 0);
        });
        const origin = 'http://127.0.0.1';
        const pay = (id, session) =>
          demo.fetch(
            new Request(origin + '/api/demo/pay/' + id, {
              method: 'POST',
              headers: {
                origin,
                'x-store-context': seed,
                'content-type': 'application/json',
                'content-length': '2',
                authorization: 'Bearer ' + session,
              },
              body: '{}',
            }),
            restarted
          );
        assert.equal((await pay(never.requestId, expiredToken)).status, 409);
        // 重启漏配合同必须停收，仍保留原尝试。补回原合同时无需重复预留。
        try {
          process.env.STORE_PAYMENT_FEES = '[]';
          const denied = await pay(unissued.requestId, token);
          assert.equal(denied.status, 409);
          assert.equal((await denied.json()).code, 'FEE_UNAVAILABLE');
          const [held] = await admin`select state,issued_at from checkout_payments
            where tenant=${tenant} and request_id=${unissued.requestId}`;
          assert.deepEqual(held, { state: 'pending', issued_at: null });
          process.env.STORE_PAYMENT_FEES = fees;
          for (let n = 0; n < 2; n++) assert.equal((await pay(unissued.requestId, token)).status, 200);
        } finally {
          restore();
        }
        const [resumed] =
          await admin`select p.state,count(o.id)::int as orders from checkout_payments p join purchases o
     on (o.tenant,o.buyer,o.request_id)=(p.tenant,p.buyer,p.checkout_id)
     where p.tenant=${tenant} and p.request_id=${unissued.requestId} group by p.state`;
        assert.deepEqual(resumed, { state: 'applied', orders: 1 });
        console.log(
          '任务重启后原编号核对过期预留、流团退回、发货审核和迟到款原退通过，缺少费率时停收，恢复合同后原号续付仅成交一次'
        );
      };
    });
  } finally {
    restore();
    await pool.end();
  }
}
