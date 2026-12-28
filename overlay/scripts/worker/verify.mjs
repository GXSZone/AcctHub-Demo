import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
export async function verify(origin, revision) {
  const seed = randomBytes(32).toString('hex');
  const call = async (path, body, token, status = 200) => {
    const response = await fetch(origin + path, {
      method: body ? 'POST' : 'GET',
      headers: {
        origin,
        'Content-Type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000),
    });
    const result = await response.json().catch(() => null);
    assert.equal(response.status, status, `${path} 返回 ${response.status} ${result?.code ?? ''}`);
    return result;
  };
  assert.equal((await call('/readyz')).revision, revision);
  await call('/api/auth/login', {}, null, 403);
  await call('/api/demo/login', { seed, role: 'owner' }, null, 400);
  const login = async (role, key = seed) => (await call('/api/demo/login', { seed: key, role })).token;
  const member = await login('member');
  const { slug, role } = await call('/api/auth/me', null, member);
  assert.equal(role, 'member');
  const state = await call('/api/store', null, member);
  assert.equal(state.balance, '5000');
  assert.equal(state.offers.length, 14);
  const { sku, price } = state.offers.find((item) => item.title === 'Studio');
  const cmd = { sku, expectedCents: price, requestId: randomUUID() };
  const { id } = await call('/api/orders', cmd, member);
  assert.equal((await call('/api/orders', cmd, member)).id, id);
  assert.equal((await call(`/api/orders/request/${cmd.requestId}`, null, member)).order.id, id);
  assert.equal((await call('/api/store', null, member)).balance, '3710');
  await call(`/api/orders/${id}/refund`, {}, member);
  assert.equal((await call('/api/store', null, member)).balance, '5000');
  const next = await call('/api/orders', { ...cmd, requestId: randomUUID() }, member);
  await call(`/api/orders/${next.id}/claim`, {}, member);
  assert.equal((await call(`/api/orders/${next.id}`, null, member)).state, 'claimed');
  const overview = await call('/api/finance/overview', null, member);
  assert.equal(overview.wallet, '3710');
  assert.equal(overview.counts.total, 2);
  assert.equal(overview.counts.open, 0);
  assert.equal(overview.orders.length, 2);
  await call('/api/topups', {}, member, 403);
  const cashier = '/api/demo/cashier';
  const { code } = await call(cashier, null, member);
  assert.match(code, /^[A-F0-9]{36}$/);
  await call(cashier, { provider: 'Stripe', cents: '99999' }, member, 400);
  for (const provider of ['Stripe', 'Alipay', 'Epay', 'USDT']) {
    const receipt = await call(cashier, { provider }, member);
    assert.ok(receipt.paid.includes(provider));
  }
  await call(cashier, { provider: 'USDT' }, member);
  await call('/api/redeem', { code }, member);
  await call('/api/redeem', { code }, member);
  assert.equal((await call(cashier, null, member)).code, null);
  assert.equal((await call('/api/store', null, member)).balance, '12710');
  const admin = await login('admin');
  await call('/api/manage/sales', null, member, 403);
  const filter = `/api/manage/sales?q=${next.id}&provider=balance&state=claimed`;
  const sales = await call(filter, null, admin);
  assert.equal(sales.total, 1);
  assert.equal(sales.items[0].id, next.id);
  assert.equal(sales.items[0].price, '1290');
  assert.match(sales.items[0].customer, /\*\*\*@/);
  assert.equal((await call(filter, null, await login('admin', randomBytes(32).toString('hex')))).total, 0);
  const ticket = await call(
    '/api/support/tickets',
    { topic: 'other', subject: '商品咨询', body: '详情'.repeat(750) },
    member
  );
  const thread = `/api/support/tickets/${ticket.id}`;
  await call(thread, { revision: 1, action: 'message', body: '已回复' }, admin);
  await call(thread, { revision: 1, action: 'close' }, member, 409);
  await call(thread, { revision: 2, action: 'close' }, member);
  const agents = await call('/api/manage/distribution', null, admin);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].revenue, '0');
  await call('/api/manage/distribution', null, member, 403);
  const info = await call('/api/auth/me', null, admin);
  assert.equal(info.slug, slug);
  assert.equal(info.role, 'admin');
  const agent = await login('agent');
  await call('/api/demo/branch', {}, member, 403);
  const child = await call('/api/demo/branch', {}, agent);
  assert.equal((await call('/api/auth/me', null, child.token)).slug, child.slug);
  assert.equal((await call('/api/branches', null, agent)).items[0].slug, child.slug);
  const prefs = await call('/api/branches/desk/preferences', null, child.token);
  assert.equal(typeof prefs.revision, 'number');
  assert.equal((await call('/api/manage', null, child.token)).offers.length, 1);
  const desk = '/api/branches/desk/orders';
  const [waiting] = (await call(desk, null, child.token)).items;
  assert.equal(waiting.status, 'supply_reserved');
  const deliver = '/api/branches/orders/' + waiting.id + '/deliver';
  const before = (await call('/api/store', null, agent)).balance;
  assert.equal(before, '3710');
  await call(deliver, {}, member, 403);
  for (let i = 0; i < 2; i++) assert.equal((await call(deliver, {}, agent)).status, 'delivered');
  assert.equal((await call('/api/store', null, agent)).balance, before);
  assert.equal((await call(desk, null, child.token)).items[0].status, 'delivered');
  const second = await call('/api/demo/branch', {}, agent);
  assert.equal(second.slug, child.slug);
  const again = await call(desk, null, second.token);
  assert.equal(again.total, 1);
  assert.equal(again.items[0].id, waiting.id);
  assert.equal(again.items[0].status, 'delivered');
  assert.equal((await call('/api/store', null, agent)).balance, before);
  await call('/api/auth/logout', {}, second.token);
  await call('/api/auth/logout', {}, child.token);
  assert.equal((await call('/api/auth/me', null, agent)).role, 'agent');
  const groups = (await call('/api/groups', null, member)).items;
  const group = groups.find((g) => g.price === '590');
  assert.ok(group);
  assert.ok(groups.some((g) => g.price === '1990'));
  const join = `/api/groups/${group.id}/join`;
  await call(join, { expectedCents: '590' }, member);
  await call(join, { expectedCents: '590' }, agent);
  assert.deepEqual(
    (await call('/api/groups', null, member)).items.map((g) => g.price),
    ['1990']
  );
  const [bundle] = (await call('/api/bundles', null, member)).items;
  await call(`/api/bundles/${bundle.sku}/buy`, { requestId: randomUUID(), expectedCents: '1590' }, member);
  const [rule] = (await call('/api/pricing', null, member)).items;
  await call(
    '/api/pricing/checkout',
    { requestId: randomUUID(), rule: rule.id, quantity: 1, expectedCents: '490' },
    member
  );
  assert.equal((await call('/api/store', null, member)).balance, '10040');
  console.log('四渠道模拟充值、兑换重放、双人团、套餐、秒杀和余额核对通过');
  const isolated = await login('member', randomBytes(32).toString('hex'));
  assert.notEqual((await call('/api/auth/me', null, isolated)).slug, slug);
  await call(`/api/orders/${id}`, null, isolated, 404);
  assert.equal((await call(`/api/orders/request/${cmd.requestId}`, null, isolated)).order, null);
  const held = await call('/api/checkout', { ...cmd, requestId: randomUUID() }, member);
  const payment = await call(
    `/api/checkout/${held.requestId}/payments`,
    { provider: 'alipay', cents: price },
    member
  );
  const demoPay = `/api/demo/pay/${payment.requestId}`;
  await call(demoPay, {}, isolated, 404);
  await call(demoPay, {}, member);
  await call(demoPay, {}, member);
  const applied = await call(`/api/checkout/intents/${payment.requestId}`, null, member);
  assert.equal(applied.state, 'applied');
  assert.equal((await call('/api/store', null, member)).balance, '10040');
  assert.equal((await call(`/api/orders/${applied.orderId}`, null, member)).sku, sku);
  // 已取消的预留收到迟到款，重复回调只产生一次退款，库存和余额不受影响。
  const late = await call('/api/checkout', { ...cmd, requestId: randomUUID() }, member);
  const delayed = await call(
    `/api/checkout/${late.requestId}/payments`,
    { provider: 'alipay', cents: price },
    member
  );
  await call(`/api/checkout/${late.requestId}/cancel`, {}, member);
  for (let n = 0; n < 2; n++) await call(`/api/demo/pay/${delayed.requestId}`, {}, member);
  const unapplied = await call(`/api/checkout/intents/${delayed.requestId}`, null, member);
  assert.equal(unapplied.state, 'unallocated');
  const refunds = await call(`/api/refunds?checkout=${late.requestId}`, null, member);
  assert.equal(refunds.length, 1);
  assert.equal(refunds[0].status, 'returned');
  assert.equal(refunds[0].cents, price);
  assert.equal((await call('/api/store', null, member)).balance, '10040');
  assert.equal((await call(`/api/orders/request/${late.requestId}`, null, member)).order, null);
  await call(`/api/orders/${applied.orderId}/claim`, {}, member);
  const batch = [next.id, applied.orderId].map((id) => ({
    id,
    revision: 1,
    expectedCents: price,
    requestId: randomUUID(),
  }));
  const renewed = await call('/api/assets/renew', batch, member);
  assert.equal(renewed.length, 2);
  assert.deepEqual(await call('/api/assets/renew', batch, member), renewed);
  assert.equal((await call('/api/store', null, member)).balance, '7460');
  console.log('迟到款重复回调、原路退回和批量续费重放核对通过');
  const visitor = {
    email: 'buyer@example.invalid',
    slug: 'main',
    sku,
    secret: randomUUID(),
    password: randomUUID(),
  };
  assert.deepEqual(await call('/api/site'), { slug: 'main' });
  assert.equal((await call('/api/guest/policy?slug=main')).enabled, true);
  const quote = await call('/api/guest/quote', { slug: 'main', sku, coupon: 'BETA2' });
  assert.equal(quote.price, '1190');
  assert.equal(quote.pricing.discount, '100');
  await call('/api/guest/quote', { slug: 'main', sku, coupon: 'NOPE' }, null, 409);
  const { token: guest } = await call('/api/guest/start', visitor);
  const purchase = { ...cmd, coupon: 'BETA2', expectedCents: quote.price, requestId: randomUUID() };
  await call('/api/demo/cashier', null, guest, 403);
  assert.equal((await call('/api/guest/receipt', null, guest)).orders.length, 0);
  async function complete(input, token) {
    await call('/api/orders', input, token, 403);
    const reservation = await call('/api/checkout', input, token);
    assert.equal(reservation.requestId, input.requestId);
    assert.equal((await call('/api/checkout', input, token)).requestId, input.requestId);
    await call('/api/checkout', { ...input, requestId: randomUUID() }, token, 409);
    const intent = await call(
      `/api/checkout/${input.requestId}/payments`,
      { provider: 'alipay', cents: input.expectedCents },
      token
    );
    const before = await call('/api/guest/receipt', null, token);
    assert.equal(before.orders.length, 0);
    assert.equal(before.checkout.state, 'pending');
    for (let i = 0; i < 2; i++) await call(`/api/demo/pay/${intent.requestId}`, {}, token);
    const result = await call('/api/guest/receipt', null, token);
    assert.equal(result.checkout.state, 'paid');
    assert.equal(result.orders.length, 1);
    return result.orders[0];
  }
  const order = await complete(purchase, guest);
  await call(`/api/orders/${id}`, null, guest, 404);
  const lookup = { slug: 'main', email: visitor.email, id: order.id, password: visitor.password };
  await call('/api/guest/recover', { ...lookup, password: randomUUID() }, null, 401);
  await call('/api/guest/recover', { ...lookup, slug: 'studio' }, null, 401);
  const { token: found } = await call('/api/guest/recover', lookup);
  await call('/api/guest/receipt', null, guest, 401);
  const receipt = await call('/api/guest/receipt', null, found);
  assert.equal(receipt.requestId, purchase.requestId);
  assert.equal(receipt.orders[0].kind, 'license');
  assert.equal(receipt.orders[0].cents, quote.price);
  assert.equal(receipt.orders[0].id, order.id);
  await call(`/api/orders/${order.id}/claim`, {}, found);
  assert.equal((await call(`/api/orders/${order.id}`, null, found)).state, 'claimed');
  const activation = await call(
    `/api/assets/${order.id}/license`,
    { action: 'activate', device: 'visitor', label: '体验设备' },
    found
  );
  assert.equal(activation.active, true);
  assert.equal((await call('/api/assets', null, found)).items[0].id, order.id);
  const support = await call(
    '/api/support/tickets',
    { orderId: order.id, topic: 'after_sale', subject: '游客售后', body: '核对授权' },
    found
  );
  assert.ok(support.id);
  const { token: other } = await call('/api/guest/start', {
    email: visitor.email,
    slug: 'main',
    sku,
    secret: randomUUID(),
  });
  await call(`/api/orders/${order.id}`, null, other, 404);
  const another = await complete(cmd, other);
  await call(`/api/orders/${another.id}/refund`, {}, other);
  assert.equal((await call('/api/guest/receipt', null, other)).orders[0].state, 'refunded');
  const history = await call('/api/refunds', null, other);
  assert.equal(history.length, 1);
  assert.equal(history[0].orderId, another.id);
  assert.equal(history[0].status, 'returned');
  console.log('游客免登录购买、优惠、查单、交付、售后与退款通过');
  await call('/api/auth/logout', {}, member);
  await call('/api/auth/me', null, member, 401);
  console.log('演示登录、三角色、跨店隔离、模拟购买、重复请求、退款、领取与退出通过');
}
