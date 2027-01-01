import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

// 仅使用公开 HTTP 接口，依次切换体验身份。单独的场景不能参与本次签约。
export async function verifyMarket(call, { admin, agent, agentB, childB, member, isolated }) {
  const path = '/api/partnerships';
  const listings = '/api/manage/listings';
  const read = (token) => call(path, null, token);
  const funds = (token) => call('/api/branches/funds', null, token);
  const a = await call('/api/demo/branch', {}, agent);
  const b = childB;
  const platform = await read(admin);
  assert.ok(platform.products.length > 0);
  await call(path, null, member, 403);
  await call('/api/branches/funds', null, member, 403);
  {
    const site = '/api/manage/site';
    const before = await call(site, null, admin);
    const viewed = { slug: before.slug, sku: platform.products[0].sku };
    const analysis = () => call('/api/manage/desk/analysis?sku=' + viewed.sku, null, admin);
    const count = (await analysis()).total.views;
    await call('/api/guest/view', viewed);
    assert.equal((await analysis()).total.views, count + 1);
    await call('/api/guest/view', { ...viewed, slug: b.slug }, null, 403);
    const change = {
      type: 'brand',
      version: before.version,
      brand: '星尘体验店',
      announcement: before.announcement,
    };
    await call(site, change, member, 403, 'PATCH');
    await call(site, change, admin, 200, 'PATCH');
    await call(site, change, admin, 409, 'PATCH');
    const after = await call(site, null, admin);
    assert.equal(after.brand, change.brand);
    assert.equal(after.history[0].snapshot.brand, before.brand);
    await call(
      site,
      { ...after.history[0].snapshot, type: 'brand', version: after.version },
      admin,
      200,
      'PATCH'
    );
    assert.equal((await call(site, null, admin)).brand, before.brand);
    const { title, ...offer } = before.offers.find((o) => o.published);
    assert.ok(title);
    const cover = 'data:image/webp;base64,UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA';
    const patch = { ...offer, type: 'product', cover };
    await call(site, { ...patch, cover: 'data:image/webp;base64,AAAA' }, admin, 400, 'PATCH');
    await call(site, patch, admin, 200, 'PATCH');
    for (const response of [
      await call('/api/shops/' + before.slug),
      await call('/api/store', null, member),
    ]) {
      assert.equal(response.offers.find((o) => o.sku === offer.sku)?.cover, cover);
    }
    const { sku, version } = (await call(site, null, admin)).offers.find((o) => o.sku === offer.sku);
    const schedule = { id: crypto.randomUUID(), at: new Date(Date.now() + 3600000).toISOString() };
    const task = { items: [{ sku, version }], published: false, apply: true, schedule };
    await call(site + '/batch', task, member, 403);
    assert.equal((await call(site + '/batch', task, admin)).changed, 1);
    const scheduled = await call(site, null, admin);
    assert.equal(scheduled.schedules.find((s) => s.id === schedule.id).state, 'pending');
    assert.equal(scheduled.offers.find((o) => o.sku === sku).published, true);
    await call(site + '/batch/' + schedule.id, null, admin, 200, 'DELETE');
    assert.equal(
      (await call(site, null, admin)).schedules.find((s) => s.id === schedule.id).state,
      'cancelled'
    );
  }
  const catalog = '/api/manage/products';
  const product = {
    title: '星尘协作授权',
    navigation: 0,
    price: '890',
    cost: '300',
    available: 2,
    instant: true,
    kind: 'license',
    featured: false,
    published: true,
    warranty: 7,
    subtitle: '会员版',
    summary: '每份一席',
    riskNotice: '演示不含真实授权',
    description: '演示专用数字授权',
    category: '',
    tags: ['独立授权'],
  };
  await call(catalog, product, agent, 403);
  const { sku: source } = await call(catalog, product, a.token);
  const approve = async (shop, sku) => {
    const { pending } = await call(listings, null, admin);
    const request = pending.find((row) => row.slug === shop.slug && row.sku === sku);
    assert.ok(request);
    const body = { branch: request.branch, sku, version: request.version, approve: true, note: '演示审核' };
    await call(listings, body, shop.token, 403);
    await call(listings, body, admin);
    await call(listings, body, admin, 409);
    assert.ok((await read(shop.token)).products.some((item) => item.sku === sku));
  };
  await approve(a, source);
  const items = async (token) => (await call(listings, null, token)).items;
  const original = (await items(a.token)).find((item) => item.sku === source);
  const copy = await call(
    listings + '/copy',
    { sku: source, version: original.version, title: '授权副本' },
    a.token
  );
  const draft = (await items(a.token)).find((item) => item.sku === copy.sku);
  assert.equal(draft.published, false);
  assert.equal(draft.state, 'draft');
  await call(`${catalog}/${copy.sku}/archive`, { version: draft.version }, a.token);
  assert.ok((await items(a.token)).find((item) => item.sku === copy.sku).archived);

  const first = {
    source,
    retailer: b.slug,
    cents: '500',
    units: 2,
    depth: 1,
    expires: new Date(Date.now() + 7200000).toISOString(),
    terms: '允许一次转供',
  };
  const foreign = (await call('/api/auth/me', null, isolated)).slug;
  await call(path, { ...first, retailer: foreign }, a.token, 403);
  const sign = async (from, to, offer, price) => {
    await call(path, offer, from);
    const pending = (await read(to)).contracts.find((item) => item.source === offer.source && item.incoming);
    assert.equal(pending.state, 'pending');
    const body = { version: pending.version, title: '联合授权 ' + price, price };
    const accept = `${path}/${pending.id}/accept`;
    await call(accept, body, from, 409);
    for (let i = 0; i < 2; i++) await call(accept, body, to);
    const signed = (await read(to)).contracts.find((item) => item.id === pending.id);
    assert.equal(signed.state, 'active');
    assert.equal(signed.stock, 2);
    return signed;
  };
  const ab = await sign(a.token, b.token, first, '650');
  assert.equal(ab.listingState, 'pending');
  await approve(b, ab.sku);
  const onward = { ...first, source: ab.sku, cents: '650', depth: 0, retailer: platform.shop };
  await call(path, { ...onward, depth: 1 }, b.token, 403);
  await call(path, { ...onward, retailer: a.slug }, b.token, 409);
  const retail = await sign(b.token, admin, onward, '900');
  assert.equal(retail.listingState, 'published');
  const sync = path + '/' + retail.id + '/sync';
  const update = {
    version: retail.version,
    source: retail.preview.source.revision,
    local: retail.preview.local.revision,
    field: 'title',
    follow: true,
  };
  assert.notEqual(retail.preview.local.title, retail.preview.source.title);
  await call(sync, update, admin);
  await call(sync, update, admin, 409);
  const refreshed = await read(admin);
  assert.deepEqual(refreshed.contracts.find((item) => item.id === retail.id).preview.follows, ['title']);
  const updated = refreshed.products.find((item) => item.sku === retail.sku);
  assert.equal(updated.title, retail.preview.source.title);
  assert.equal(updated.price, '900');
  assert.equal(updated.available, 2);
  const before = await funds(agentB);
  const upstream = await funds(agent);
  assert.equal(before.shops.length, 1);
  assert.equal(before.shops[0].slug, b.slug);
  const buy = { sku: retail.sku, instant: true, expectedCents: '900', requestId: randomUUID() };
  await call('/api/checkout', buy, member);
  const reserved = await funds(agentB);
  assert.equal(Number(reserved.available), Number(before.available) - 500);
  assert.equal(reserved.procurement, '500');
  assert.equal(reserved.shops[0].procurement, '500');
  assert.equal(Number((await read(admin)).balance), Number(platform.balance) - 650);
  const stock = async () => (await read(a.token)).products.find((item) => item.sku === source).available;
  assert.equal(await stock(), 1);
  await call(`/api/checkout/${buy.requestId}/cancel`, {}, member);
  assert.deepEqual(await funds(agentB), before);
  assert.equal((await read(admin)).balance, platform.balance);
  assert.equal(await stock(), 2);
  const active = { ...buy, requestId: randomUUID() };
  await call('/api/checkout', active, member);
  await call(`${path}/${ab.id}/end`, { version: ab.version }, a.token);
  const order = await call('/api/orders', active, member);
  assert.equal(order.state, 'claimed');
  assert.equal((await call('/api/orders', active, member)).id, order.id);
  assert.equal((await funds(agentB)).procurement, '0');
  assert.equal((await funds(agentB)).available, reserved.available);
  assert.deepEqual(await funds(agent), upstream);
  assert.equal(await stock(), 1);
  assert.equal((await read(admin)).contracts.find((row) => row.id === retail.id).state, 'ended');
  await call('/api/checkout', { ...buy, requestId: randomUUID() }, member, 409);
  const step = (await read(b.token)).orders.find(
    (r) => r.incoming && r.partner === a.slug && r.title === product.title
  );
  assert.ok(step);
  const refund = `${path}/${step.id}/return`;
  await call(refund, { revision: 1, cents: step.cents, action: 'request' }, b.token);
  await call(refund, { revision: 1, cents: step.cents, action: 'approve' }, b.token, 403);
  await call(refund, { revision: 1, cents: step.cents, action: 'approve' }, a.token);
  await call(refund, { revision: 1, cents: step.cents, action: 'approve' }, a.token);
  assert.equal((await funds(agentB)).available, before.available);
  assert.equal((await read(b.token)).orders.find((r) => r.id === step.id).returned, true);
  assert.equal(await stock(), 1);
  console.log('撤约后的跨店采购退款、重复确认及库存守恒通过');
  console.log('分店首次上架、跨场景隔离、两级转供、经营资金占用与释放、撤约后原单交付通过');
  const special = await call(catalog, { ...product, title: '限额代收体验', price: '3900' }, b.token);
  await approve(b, special.sku);
  return special.sku;
}
