import { setTimeout as wait } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { verifyMarket } from './verify-market.mjs';
export async function verify(origin, revision, verifyIdle) {
  const seed = randomBytes(32).toString('hex');
  let context = seed;
  const visit = randomUUID();
  const call = async (path, body, token, status = 200, method = body ? 'POST' : 'GET') => {
    const response = await fetch(origin + path, {
      method,
      headers: {
        origin,
        'X-Store-Context': context,
        'X-Visit': visit,
        'X-Visit-Source': 'campaign',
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
  async function awaitReturn(path, token) {
    for (let n = 0; n < 17; n++) {
      const result = await call(path, null, token);
      assert.equal(result.length, 1);
      if (result[0].status === 'returned') return result;
      assert.ok(['waiting', 'processing'].includes(result[0].status));
      await wait(500);
    }
    throw new Error('原路退款任务未完成');
  }
  assert.equal((await call('/readyz')).revision, revision);
  await call('/api/auth/login', {}, null, 403);
  await call('/api/demo/login', { seed, role: 'owner' }, null, 400);
  const login = async (role, key = seed) => (await call('/api/demo/login', { seed: key, role })).token;
  const { slug: initialSlug } = await call('/api/site');
  const beforeLogin = await call('/api/shops/' + initialSlug);
  const directory = await call('/api/storefront?shop=other');
  assert.equal(directory.slug, initialSlug);
  assert.equal(directory.enabled, true);
  assert.deepEqual(directory.offers, beforeLogin.offers);
  const initialItem = beforeLogin.offers.find((i) => i.title === 'Studio');
  assert.ok(initialItem);
  for (let n = 0; n < 2; n++) await call('/api/guest/view', { slug: initialSlug, sku: initialItem.sku });
  const member = await login('member');
  const { slug, role } = await call('/api/auth/me', null, member);
  assert.equal(role, 'member');
  const state = await call('/api/store', null, member);
  assert.equal(state.balance, '5000');
  assert.equal(state.offers.length, 14);
  const { sku, price } = state.offers.find((item) => item.title === 'Studio');
  const anonymous = await login('admin');
  const initialAnalysis = await call('/api/manage/desk/analysis?sku=' + sku, null, anonymous);
  assert.equal(initialAnalysis.total.views, 2);
  assert.deepEqual(initialAnalysis.journey, [
    { source: 'campaign', visitors: 1, inferred: 0, started: 0, paid: 0, claimed: 0, refunded: 0 },
  ]);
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
  const { journey } = await call('/api/manage/desk/analysis?sku=' + sku, null, admin);
  assert.deepEqual(journey, [
    { source: 'campaign', visitors: 1, inferred: 0, started: 1, paid: 1, claimed: 1, refunded: 1 },
  ]);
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
  assert.equal(agents.length, 2);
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
  const agentB = await login('agentB');
  const childB = await call('/api/demo/branch', {}, agentB);
  assert.notEqual(childB.slug, child.slug);
  assert.deepEqual(
    (await call('/api/branches', null, agentB)).items.map((s) => s.slug),
    [childB.slug]
  );
  const [waitingB] = (await call(desk, null, childB.token)).items;
  assert.equal(waitingB.status, 'supply_reserved');
  assert.notEqual(waitingB.id, waiting.id);
  const deliverB = '/api/branches/orders/' + waitingB.id + '/deliver';
  await call(deliverB, {}, agent, 403);
  assert.equal((await call(deliverB, {}, agentB)).status, 'delivered');
  assert.equal((await call('/api/store', null, agentB)).balance, before);
  assert.deepEqual((await call(cashier, null, admin)).branches.sort(), ['a', 'b']);
  console.log('两位代理的店铺、交付权限和采购扣款隔离通过');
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
  // 隔离会员整组收款，只模拟渠道回执，逐件检查真实订单状态。
  const items = state.offers
    .filter((p) => /^(Notion Plus|YouTube Premium)/.test(p.title))
    .map(({ sku, price }) => ({ sku, expectedCents: price, instant: true, requestId: randomUUID() }));
  assert.equal(items.length, 2);
  const cartGroup = await call('/api/checkout/cart', { items }, isolated);
  assert.equal(cartGroup.expectedCents, '4580');
  const attempt = await call(
    `/api/checkout/${cartGroup.requestId}/payments`,
    { provider: 'alipay', cents: '4580' },
    isolated
  );
  for (let n = 0; n < 2; n++) await call(`/api/demo/pay/${attempt.requestId}`, {}, isolated);
  const orderIds = [];
  for (const item of items) {
    const { order } = await call(`/api/orders/request/${item.requestId}`, null, isolated);
    assert.equal(order.state, 'claimed');
    assert.equal(order.external.cents, item.expectedCents);
    orderIds.push(order.id);
  }
  if (verifyIdle) await verifyIdle(orderIds);
  assert.equal((await call('/api/store', null, isolated)).balance, '5000');
  console.log('合并支付、重复回执、逐件交付和余额核对通过');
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
  const refunds = await awaitReturn(`/api/refunds?checkout=${late.requestId}`, member);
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
    slug,
    sku,
    secret: randomUUID(),
    password: randomUUID(),
  };
  assert.deepEqual(await call('/api/site'), { slug });
  assert.equal((await call('/api/guest/policy?slug=' + slug)).enabled, true);
  await call('/api/manage/guest-policy', { enabled: false, allowBranches: false, version: 0 }, admin);
  assert.equal((await call('/api/guest/policy?slug=' + slug)).enabled, false);
  await call('/api/guest/quote', { slug, sku }, null, 403);
  await call('/api/guest/start', visitor, null, 403);
  context = seed + ':a';
  assert.equal((await call('/api/guest/policy?slug=' + child.slug)).enabled, false);
  await call('/api/guest/start', { ...visitor, slug: child.slug }, null, 403);
  context = seed;
  await call('/api/manage/guest-policy', { enabled: true, allowBranches: true, version: 1 }, admin);
  assert.equal((await call('/api/guest/policy?slug=' + slug)).enabled, true);
  const quote = await call('/api/guest/quote', { slug, sku, coupons: ['BETA1', 'BETA2'] });
  assert.equal(quote.price, '1190');
  assert.equal(quote.pricing.discount, '100');
  await call('/api/guest/quote', { slug, sku, coupons: ['NOPE'] }, null, 409);
  const { token: guest } = await call('/api/guest/start', visitor);
  const purchase = { ...cmd, coupon: 'BETA2', expectedCents: quote.price, requestId: randomUUID() };
  await call('/api/demo/cashier', null, guest, 403);
  assert.equal((await call('/api/guest/receipt', null, guest)).orders.length, 0);
  async function complete(input, token) {
    await call('/api/orders', input, token, 403);
    const reservation = await call('/api/checkout', input, token);
    assert.equal(reservation.requestId, input.requestId);
    assert.equal((await call('/api/checkout', input, token)).requestId, input.requestId);
    await call('/api/checkout', { ...input, requestId: randomUUID() }, token, 403);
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
  const matching = await call('/api/manage/sales?q=' + order.id, null, admin);
  assert.equal(matching.total, 1);
  assert.equal(matching.items[0].price, quote.price);
  context = randomBytes(32).toString('hex');
  await call('/api/guest/receipt', null, guest, 401);
  await call('/api/guest/policy?slug=' + slug, null, null, 404);
  context = seed;
  const mailbox = { slug, email: visitor.email, lang: 'zh-CN' };
  const { inbox } = await call('/api/guest/mailbox', mailbox);
  assert.equal(inbox.length, 24);
  const page = await call('/api/guest/mailbox', { ...mailbox, code: inbox });
  const recoveredOrder = page.items.find((i) => i.requestId === purchase.requestId);
  assert.ok(recoveredOrder);
  const access = page.access + '.' + recoveredOrder.buyer;
  assert.equal((await call('/api/guest/receipt', null, access)).orders[0].id, order.id);
  await call('/api/guest/mailbox', { ...mailbox, code: inbox }, null, 403);
  context = randomBytes(32).toString('hex');
  await call('/api/guest/receipt', null, access, 401);
  await call('/api/guest/mailbox', { ...mailbox, access: page.access }, null, 403);
  context = seed;
  await call('/api/guest/mailbox', { ...mailbox, access: page.access, close: true });
  await call('/api/guest/receipt', null, access, 401);
  console.log('隔离邮箱、一次性查单码、跨场景拒绝与结束查单通过');
  const lookup = { slug, email: visitor.email, id: order.id, password: visitor.password };
  await call('/api/guest/recover', { ...lookup, password: randomUUID() }, null, 401);
  await call('/api/guest/recover', { ...lookup, slug: 'studio' }, null, 403);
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
    slug,
    sku,
    secret: randomUUID(),
  });
  await call(`/api/orders/${order.id}`, null, other, 404);
  const another = await complete(cmd, other);
  await call(`/api/orders/${another.id}/refund`, {}, other);
  assert.equal((await call('/api/guest/receipt', null, other)).orders[0].state, 'refunded');
  const history = await awaitReturn('/api/refunds', other);
  assert.equal(history.length, 1);
  assert.equal(history[0].orderId, another.id);
  assert.equal(history[0].status, 'returned');
  console.log('游客免登录购买、优惠、查单、交付、售后与退款通过');
  const fees = await call('/api/branches/fees', null, admin);
  const storeB = fees.shops.find((shop) => shop.slug === childB.slug);
  assert.ok(storeB);
  const collection = '/api/branches/collection';
  await call(collection, null, agentB, 403);
  const settings = await call(collection, null, admin);
  assert.equal(settings.shops.find((shop) => shop.slug === child.slug).merchant, null);
  assert.equal(settings.shops.find((shop) => shop.slug === childB.slug).merchant, storeB.branch);
  const binding = settings.rules.find((rule) => rule.branch === storeB.branch && rule.sku === sku);
  assert.equal(binding.merchant, storeB.branch);
  await call(
    collection,
    { branch: storeB.branch, sku, merchant: randomUUID(), revision: binding.revision },
    admin,
    409
  );
  const ruleB = {
    branch: storeB.branch,
    sku,
    plan: null,
    fixed: '0',
    bps: 300,
    cap: null,
    revision: 0,
    enabled: true,
  };
  await call('/api/branches/fees', ruleB, agentB, 403);
  await call('/api/branches/fees', ruleB, admin);
  await call('/api/branches/fees', ruleB, admin, 409);
  context = seed + ':b';
  assert.equal((await call('/api/site')).slug, childB.slug);
  const scoped = await call('/api/storefront?shop=' + initialSlug);
  assert.equal(scoped.slug, childB.slug);
  assert.ok(!Object.hasOwn(scoped, 'tenant'));
  const listing = (await call('/api/shops/' + childB.slug)).offers.find((p) => p.sku === sku);
  assert.equal(listing.instant, true);
  assert.equal(listing.collector.id, slug.slice('demo-'.length));
  assert.equal(listing.collector.name, 'AcctHub');
  const cancelled = (await call('/api/guest/start', { ...visitor, slug: childB.slug, secret: randomUUID() }))
    .token;
  const branchOrder = {
    sku,
    instant: true,
    expectedCents: listing.price,
    requestId: randomUUID(),
    collector: listing.collector.id,
  };
  // 主体缺失或被替换时不得占用采购款，代收订单不得改走其他渠道或部分金额。
  for (const collector of [undefined, randomUUID()]) {
    await call('/api/checkout', { ...branchOrder, collector }, cancelled, 409);
    assert.equal((await call('/api/branches/funds', null, agentB)).available, before);
  }
  await call('/api/checkout', branchOrder, cancelled);
  await call(
    `/api/checkout/${branchOrder.requestId}/payments`,
    { provider: 'stripe', cents: listing.price },
    cancelled,
    409
  );
  await call(
    `/api/checkout/${branchOrder.requestId}/payments`,
    { provider: 'alipay', cents: '500' },
    cancelled,
    409
  );
  assert.equal((await call('/api/store', null, agentB)).balance, '2369');
  const heldFunds = await call('/api/branches/funds', null, agentB);
  assert.equal(heldFunds.available, '2369');
  assert.equal(heldFunds.procurement, '1290');
  assert.equal(heldFunds.fees, '51');
  for (let i = 0; i < 2; i++) await call(`/api/checkout/${branchOrder.requestId}/cancel`, {}, cancelled);
  assert.equal((await call('/api/store', null, agentB)).balance, before);
  const restored = await call('/api/branches/funds', null, agentB);
  assert.equal(restored.procurement, '0');
  assert.equal(restored.fees, '0');
  assert.equal(restored.available, before);
  const branchGuest = (
    await call('/api/guest/start', { ...visitor, slug: childB.slug, secret: randomUUID() })
  ).token;
  const branchSale = await complete({ ...branchOrder, requestId: randomUUID() }, branchGuest);
  assert.equal(branchSale.state, 'claimed');
  context = seed;
  assert.equal((await call('/api/store', null, agentB)).balance, '2369');
  assert.equal((await call('/api/store', null, agent)).balance, '3120');
  const delivered = (await call(desk, null, childB.token)).items.find((o) => o.id === branchSale.id);
  assert.equal(delivered.status, 'delivered');
  console.log('主店游客策略、分店购买、服务费释放、上游采购与自动交付联动通过');
  context = seed + ':b';
  const partial = '/api/orders/' + branchSale.id + '/partial-refunds';
  const owner = childB.token;
  const summary = await call(partial, null, owner);
  assert.equal(summary.channel, '1690');
  assert.equal(summary.wallet, '0');
  assert.equal(summary.canRefund, true);
  assert.equal((await call(partial, null, branchGuest)).canRefund, false);
  await call(partial, null, admin, 404);
  const half = { requestId: randomUUID(), reason: '体验分次原路退款', cents: '845', expectedRefunded: '0' };
  await call(partial, half, branchGuest, 403);
  for (let i = 0; i < 2; i++) {
    const refunded = await call(partial, half, owner);
    assert.equal(refunded.refunded, '845');
    assert.equal(refunded.available, '845');
    assert.equal(refunded.history.length, 1);
  }
  const check = '/api/partial-refunds/' + half.requestId + '/check';
  assert.equal((await call(check, {}, owner)).held, '0');
  const halfFunds = await call('/api/branches/funds', null, agentB);
  assert.equal(halfFunds.available, '2394');
  assert.equal(halfFunds.adjustments, '25');
  await call(partial, { ...half, requestId: randomUUID() }, owner, 409);
  await call(partial, { ...half, requestId: randomUUID(), expectedRefunded: '845' }, owner);
  const final = await call(partial, null, branchGuest);
  assert.equal(final.refunded, '1690');
  assert.equal(final.available, '0');
  assert.equal(final.history.length, 2);
  assert.ok(
    final.history.every(
      (entry) => entry.channel === '845' && entry.wallet === '0' && entry.state === 'succeeded'
    )
  );
  const finalFunds = await call('/api/branches/funds', null, agentB);
  assert.equal(finalFunds.available, '2420');
  assert.equal(finalFunds.adjustments, '51');
  assert.equal(finalFunds.shops[0].adjustments, '51');
  context = seed;
  console.log('分店代收、两次半额原路退款、服务费尾差、权限和幂等核对通过');
  const standbySku = await verifyMarket(call, { admin, agent, agentB, childB, member, isolated });
  const standbyRule = {
    branch: storeB.branch,
    sku: standbySku,
    merchant: storeB.branch,
    standby: true,
    revision: 0,
  };
  await call(collection, standbyRule, admin);
  const shopOffer = async () =>
    (await call('/api/shops/' + childB.slug)).offers.find((p) => p.sku === standbySku);
  context = seed + ':b';
  assert.equal((await shopOffer()).collector, null);
  await call('/api/branches/fees', { ...ruleB, sku: standbySku, bps: 0, fixed: '3000' }, admin);
  const limited = await shopOffer();
  assert.equal(limited.collector.standby, true);
  const available = async () => (await call('/api/branches/funds', null, agentB)).available;
  const prior = await available();
  const visitorB = await call('/api/guest/start', {
    ...visitor,
    slug: childB.slug,
    secret: randomUUID(),
    sku: standbySku,
  });
  const standbyPurchase = {
    sku: standbySku,
    instant: true,
    expectedCents: limited.price,
    requestId: randomUUID(),
    collector: limited.collector.id,
  };
  await call('/api/checkout', standbyPurchase, visitorB.token, 409);
  const settled = await complete({ ...standbyPurchase, acceptStandby: true }, visitorB.token);
  assert.equal(settled.state, 'claimed');
  assert.equal(await available(), prior);
  const books = '/api/partnerships';
  const transfer = books + '/settle';
  const due = (await call(books, null, admin)).dues.find((r) => r.creditor === storeB.branch && r.outgoing);
  assert.ok(due && !due.blocked);
  const record = {
    action: 'record',
    debtor: due.debtor,
    creditor: due.creditor,
    cents: due.cents,
    reference: randomUUID(),
  };
  for (let i = 0; i < 2; i++) await call(transfer, record, admin);
  const incoming = (await call(books, null, owner)).transfers.find((r) => r.reference === record.reference);
  const confirmRecord = { action: 'confirm', id: incoming.id };
  await call(transfer, confirmRecord, admin, 403);
  for (let i = 0; i < 2; i++) await call(transfer, confirmRecord, owner);
  assert.equal(
    (await call(books, null, admin)).dues.some((r) => r.creditor === storeB.branch),
    false
  );
  const path = '/api/orders/' + settled.id + '/partial-refunds';
  for (const expectedRefunded of ['0', '1950']) {
    await call(path, { ...half, requestId: randomUUID(), expectedRefunded, cents: '1950' }, owner);
    assert.equal(await available(), prior);
  }
  assert.equal((await call(path, null, owner)).refunded, '3900');
  const netReturn = (await call(books, null, owner)).dues.find(
    (r) => r.creditor === storeB.branch && r.outgoing
  );
  assert.equal(netReturn.cents, '900');
  console.log('结算双方确认、重复通知和结算后退款差额通过');
  context = seed;
  console.log('余额不足切换收款主体、买家确认、代收抵扣及分次退清通过');
  const reversePath = '/api/finance/reversals';
  const reversal = { id: next.id, reason: '复核已领取授权' };
  const beforeReversal = BigInt((await call('/api/finance/overview', null, member)).wallet);
  await call(reversePath, reversal, member, 403);
  const readReversal = async () => (await call(reversePath + '?id=' + next.id, null, admin))[0];
  const firstReversal = await readReversal();
  assert.equal(firstReversal.blocked, 'renewal');
  assert.equal(firstReversal.renewals.length, 1);
  assert.ok(renewed.some((row) => row.id === firstReversal.renewals[0]));
  await call(reversePath, reversal, admin, 409);
  assert.equal(BigInt((await call('/api/finance/overview', null, member)).wallet), beforeReversal);
  const renewalReversal = { id: firstReversal.renewals[0], reason: '先退续费' };
  await call(reversePath, renewalReversal, admin);
  await call(reversePath, renewalReversal, admin);
  assert.equal((await readReversal()).blocked, null);
  await call(reversePath, reversal, admin);
  await call(reversePath, reversal, admin);
  assert.equal((await readReversal()).blocked, 'reversed');
  assert.equal(
    BigInt((await call('/api/finance/overview', null, member)).wallet),
    beforeReversal + 2n * BigInt(price)
  );
  console.log('已领取订单例外退款、权限和重复提交核对通过');
  await call('/api/auth/logout', {}, member);
  await call('/api/auth/me', null, member, 401);
  console.log('演示登录、五种身份、跨店隔离、模拟购买、重复请求、退款、领取与退出通过');
}
