import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium, expect as baseExpect } from '@playwright/test';
import { products } from './products.ts';

// 同一 Chromium 重绘圆角时会有少量 8 位色通道取整差异。尺寸、显著色差与变化范围独立核对。
async function comparePixels(page, first, next, label) {
  if (first.equals(next)) return;
  const result = await page.evaluate(
    async (buffers) => {
      const frames = [];
      for (const data of buffers) {
        const image = await createImageBitmap(
          new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], { type: 'image/png' })
        );
        const { width, height } = image;
        const ctx = new OffscreenCanvas(width, height).getContext('2d');
        ctx.drawImage(image, 0, 0);
        image.close();
        frames.push({ width, height, pixels: ctx.getImageData(0, 0, width, height).data });
      }
      const [a, b] = frames;
      if (a.width !== b.width || a.height !== b.height) throw new Error('确认框尺寸变化');
      let changed = 0,
        max = 0;
      for (let i = 0; i < a.pixels.length; i += 4) {
        let delta = 0;
        for (let k = i; k < i + 4; k++) delta = Math.max(delta, Math.abs(a.pixels[k] - b.pixels[k]));
        if (delta) changed++;
        max = Math.max(delta, max);
      }
      return { changed, max, total: a.width * a.height };
    },
    [first.toString('base64'), next.toString('base64')]
  );
  console.log('重复绘制像素差异', label, result);
  assert.ok(
    result.max <= 2 && result.changed <= result.total * 0.0025,
    label + ' 确认框画面变化超过像素预算'
  );
}

async function weakNetwork(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  try {
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
    const session = await page.context().newCDPSession(page);
    await session.send('Network.enable');
    await session.send('Network.setCacheDisabled', { cacheDisabled: true });
    await session.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: 180,
      downloadThroughput: 200000,
      uploadThroughput: 80000,
    });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.name));
    page.on('response', (r) => {
      if (r.status() >= 500) errors.push(r.status());
    });
    let catalogs = 0;
    const extra = [];
    page.on('request', (req) => {
      const path = new URL(req.url()).pathname;
      if (path === '/api/storefront') catalogs++;
      if (path === '/api/site' || path === '/api/guest/policy' || /^\/api\/shops\/[^/]+$/.test(path))
        extra.push(path);
    });
    const start = Date.now();
    await page.goto(origin, { waitUntil: 'domcontentloaded', timeout: 30000 });
    const item = page.locator('a[href^="/item/"]:visible').first();
    await item.waitFor({ timeout: 30000 });
    const ready = Date.now() - start;
    await baseExpect.poll(() => catalogs).toBe(1);
    assert.deepEqual(extra, []);
    assert.equal(await page.locator('link[as="font"][rel="preload"]').count(), 0);
    await item.click();
    await page.getByText('选择方案与规格', { exact: true }).first().waitFor({ timeout: 15000 });
    const detail = Date.now() - start - ready;
    console.log('弱网冷启动商品可见与详情可操作毫秒', ready, detail);
    assert.ok(ready < 5000 && detail < 4500, '弱网商品加载超出预算');
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
}

async function initialDirectory(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  try {
    // 后端休眠时不能把首页渲染成空店。恢复后以实际返回的可售商品为准。
    await page.route('**/api/storefront?*', (route) => route.abort());
    await page.goto(origin, { waitUntil: 'domcontentloaded' });
    const rows = page.locator('.acct-catalog-row');
    await baseExpect(rows).toHaveCount(products.filter((item) => item.featured).length);
    await page.reload({ waitUntil: 'domcontentloaded' });
    await baseExpect(rows).toHaveCount(products.filter((item) => item.featured).length);
    const stale = page.getByRole('alert').filter({ hasText: '暂时无法核实库存和价格' });
    await baseExpect(stale).toBeVisible({ timeout: 10000 });
    await page.unroute('**/api/storefront?*');
    await page.route('**/api/storefront?*', (route) =>
      route.fulfill({
        json: {
          offers: [products[0]],
          slug: 'fixture',
          methods: [],
          enabled: true,
          overrides: {},
          brand: 'AcctHub',
          announcement: '',
          paused: false,
        },
      })
    );
    await page.reload({ waitUntil: 'domcontentloaded' });
    await baseExpect(rows).toHaveCount(1, { timeout: 15000 });
    await baseExpect(stale).toHaveCount(0);
    await baseExpect(rows.first()).toContainText(products[0].title);
    await page.unroute('**/api/storefront?*');
    await page.evaluate(() => sessionStorage.setItem('accthub.store.session', '0'.repeat(64)));
    await page.reload({ waitUntil: 'domcontentloaded' });
    await baseExpect
      .poll(() => page.evaluate(() => sessionStorage.getItem('accthub.store.session') === null))
      .toBe(true);
    await baseExpect(rows).toHaveCount(products.filter((item) => item.featured).length, { timeout: 15000 });
    console.log('新访客目录、断连刷新、实时商品替换和失效会话恢复通过');
  } finally {
    await page.close();
  }
}

export async function classicBrowser(origin) {
  const browser = await chromium.launch();
  try {
    if (new URL(origin).hostname === '127.0.0.1') {
      await initialDirectory(browser, origin);
      await weakNetwork(browser, origin);
    }
    const errors = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const local = new URL(origin).hostname === '127.0.0.1';
    if (local) {
      // 虚拟读屏只在本机测试上下文中注入，不写入商城资源或线上页面。
      const { build } = await import('esbuild');
      const { outputFiles } = await build({
        stdin: {
          contents: "import {virtual} from '@guidepup/virtual-screen-reader'; window.acctReader=virtual;",
          resolveDir: process.cwd(),
        },
        bundle: true,
        write: false,
        platform: 'browser',
      });
      await page.addInitScript({ content: outputFiles[0].text });
    }
    let guestOrders = 0;
    page.on('dialog', (dialog) => {
      errors.push(dialog.type());
      void dialog.dismiss();
    });
    page.on('request', (req) => {
      if (req.url().startsWith(origin + '/api/demo/pay/') && req.method() === 'POST') guestOrders++;
    });
    const confirmAction = page.locator('dialog[open][aria-labelledby="acct-confirm-title"] button').last();

    const timeout = new URL(origin).hostname === '127.0.0.1' ? 18000 : 45000;
    page.setDefaultTimeout(timeout);
    const expect = baseExpect.configure({ timeout });
    const submitGuest = async () => {
      const [reservation, payment] = await Promise.all([
        page.waitForResponse((r) => r.url() === origin + '/api/checkout' && r.request().method() === 'POST'),
        page.waitForResponse((r) => r.url().endsWith('/payments') && r.request().method() === 'POST'),
        page.click('[data-guest-submit]'),
      ]);
      assert.equal(reservation.status(), 200);
      assert.equal(payment.status(), 200);
      await page.waitForURL(/\/orders(?:\?|$)/);
    };
    // 线上也必须使用同源字体。保留外部请求拦截，发现尝试就让检查失败。
    const homeRequests = [];
    const recordHome = (req) => homeRequests.push({ url: new URL(req.url()), type: req.resourceType() });
    page.on('request', recordHome);
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (/^\/api\/(topups|usdt|alipay|epay)$/.test(path)) errors.push(path);
    });
    page.on('pageerror', (e) => errors.push(e.name));
    page.on('response', (r) => {
      if (r.status() >= 400) {
        console.log('HTTP', r.status(), new URL(r.url()).pathname, new URL(page.url()).pathname);
        errors.push([r.status(), new URL(r.url()).pathname]);
      }
    });
    const captures = local && process.env.CLASSIC_VISUAL_DIR;
    const checked = new Set();
    const checkLayout = async (label, widths = [1440, 1280, 1024, 768, 640, 390, 320]) => {
      if (new URL(origin).hostname !== '127.0.0.1' || checked.has(label)) return;
      checked.add(label);
      const initial = page.viewportSize();
      try {
        for (const width of widths) {
          await page.setViewportSize({ width, height: 900 });
          const failures = await page.evaluate(async () => {
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            );
            const problems = [];
            for (const el of document.querySelectorAll(
              'button,a[href],input,select,textarea,[role="button"],dialog[open]'
            )) {
              if (
                !el.getClientRects().length ||
                el.closest('[inert],[aria-hidden=true]') ||
                !el.checkVisibility({ visibilityProperty: true })
              )
                continue;
              const named =
                el.getAttribute('aria-label')?.trim() ||
                el
                  .getAttribute('aria-labelledby')
                  ?.split(/\s+/)
                  .some((id) => document.getElementById(id)?.textContent.trim()) ||
                el.title?.trim() ||
                [...(el.labels ?? [])].some((l) => l.textContent.trim()) ||
                (el.matches('a,button,[role=button]') &&
                  (el.textContent.trim() || el.querySelector('img[alt]')?.alt));
              if (!named) problems.push(el.tagName + ' 缺少可访问名称 ' + el.className.slice(0, 32));
            }
            const dialogs = [...document.querySelectorAll('dialog:modal')];
            if (dialogs.length && !dialogs.some((el) => el.contains(document.activeElement)))
              problems.push('焦点离开模态窗口');
            for (const el of dialogs) {
              const box = el.getBoundingClientRect();
              if (box.x < -1 || box.y < -1 || box.right > innerWidth + 1 || box.bottom > innerHeight + 1)
                problems.push('弹窗超出视口');
              if (el.scrollWidth > el.clientWidth + 1) problems.push('弹窗横向溢出');
            }
            const support = document.querySelector('.acct-support > button')?.getBoundingClientRect();
            const bar = document.querySelector('.acct-purchase-bar')?.getBoundingClientRect();
            if (support?.height && bar?.height && support.bottom > bar.top) problems.push('客服与结算栏重叠');
            for (const action of document.querySelectorAll(
              'dialog:modal button,.acct-commerce button,[data-guest-orders] button,[data-cart] button'
            )) {
              if (
                !action.clientWidth ||
                action.matches('.truncate') ||
                !action.checkVisibility({ visibilityProperty: true })
              )
                continue;
              if (action.scrollWidth > action.clientWidth + 2 && !action.querySelector('.truncate'))
                problems.push('按钮内容超宽 ' + action.className.slice(0, 36));
            }
            if (innerWidth < 768)
              for (const table of document.querySelectorAll('table[data-responsive-table]')) {
                if (table.clientWidth && table.scrollWidth > table.clientWidth + 2)
                  problems.push('小屏表格横向溢出');
              }
            const root = document.documentElement;
            if (root.scrollWidth > root.clientWidth + 1) problems.push('页面横向溢出');
            const nav = document.querySelector('.classic-mast > nav');
            if (nav?.clientWidth && nav.scrollWidth > nav.clientWidth + 1) problems.push('导航挤入工具区');
            for (const group of document.querySelectorAll('[class*="space-y-"] > fieldset')) {
              const next = group.nextElementSibling;
              if (!group.offsetHeight || !next?.offsetHeight) continue;
              if (next.getBoundingClientRect().top - group.getBoundingClientRect().bottom < 2)
                problems.push('表单分组间距丢失');
            }
            return problems;
          });
          if (width === 320 || width === 1440) {
            const active = page.locator('dialog:modal:focus-within');
            if (await active.count()) {
              await expect(active).toHaveAccessibleName(/\S/);
              const tree = await active.ariaSnapshot();
              assert.match(tree, /dialog ".+"/, label + ' 弹窗未向读屏暴露名称');
              assert.match(tree, /button ".+"/, label + ' 弹窗没有可读操作');
            } else {
              const tree = await page.locator('body').ariaSnapshot();
              assert.match(tree, /main\b|heading\b|alert\b|status\b/, label + ' 无正文或状态语义');
            }
          }
          if (local && width === 320) {
            const result = await page.evaluate(async () => {
              const container =
                document.querySelector('dialog:modal:focus-within, #acct-floating-support-panel') ??
                document.body;
              const reader = window.acctReader;
              await reader.start({ container });
              try {
                const finished = async () =>
                  container === document.body
                    ? (await reader.lastSpokenPhrase()) === 'end of document'
                    : reader.activeNode === container || reader.activeNode === null;
                await reader.next();
                for (let i = 1; i < 1500 && !(await finished()); i++) await reader.next();
                const phrases = await reader.spokenPhraseLog();
                return {
                  count: phrases.length,
                  finished: await finished(),
                  named: phrases.some((p) => /button, |heading, |link, |text box, |dialog, /.test(p)),
                };
              } finally {
                await reader.stop();
              }
            });
            console.log('虚拟读屏', label, result.count, result.finished, result.named);
            assert.ok(result.count > 2 && result.finished && result.named, label + ' 读屏遍历失败');
          }
          if (captures && [320, 1440].includes(width)) {
            await page.evaluate(() => document.fonts.ready);
            await page.mouse.move(0, 0);
            await page.screenshot({
              path: resolve(captures, `${label}-${width}.png`),
              fullPage: true,
              animations: 'disabled',
              caret: 'hide',
              style: '*,*::before,*::after {transition:none!important;animation:none!important}',
            });
          }
          assert.deepEqual(failures, [], `${label} ${width}px ${failures.join('、')}`);
        }
      } finally {
        await page.setViewportSize(initial);
        await page.evaluate(
          () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        );
      }
    };
    const checkDrawer = async (label, trigger) => {
      if (new URL(origin).hostname !== '127.0.0.1') return;
      const initial = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 844 });
      try {
        await trigger.focus();
        await trigger.press('Enter');
        const drawer = page.locator('dialog.acct-mobile-drawer:modal');
        await expect(drawer).toBeVisible();
        await expect(drawer.locator('button:focus')).toHaveCount(1);
        await page.keyboard.press('Control+k');
        await expect(page.locator('dialog:modal')).toHaveCount(1);
        await checkLayout(label, [768, 640, 390, 320]);
        await page.keyboard.press('Escape');
        await expect(drawer).toHaveCount(0);
        await expect(trigger).toBeFocused();
        await trigger.click();
        await expect(drawer).toBeVisible();
        await page.setViewportSize({ width: 1024, height: 900 });
        await expect(drawer).toHaveCount(0);
        await page.setViewportSize({ width: 390, height: 844 });
        await expect(trigger).toBeVisible();
      } finally {
        await page.setViewportSize(initial);
        await page.evaluate(
          () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
        );
      }
    };
    const shot = async (label) => {
      await page.waitForLoadState('networkidle');
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      );
      await expect(page.locator('main .animate-spin:visible,dialog .animate-spin:visible')).toHaveCount(0, {
        timeout: 12000,
      });
      await checkLayout(label);
      if (process.env.CLASSIC_SCREENSHOTS)
        await page.screenshot({
          animations: 'disabled',
          path: resolve(process.env.CLASSIC_SCREENSHOTS, `${label}.png`),
        });
    };
    const visit = async (path, label) => {
      await page.goto(new URL(path, origin).href);
      await page.waitForLoadState('networkidle');
      await expect(page.locator('#root')).not.toBeEmpty();
      await shot(label);
      console.log(label);
    };
    await page.addInitScript(() => {
      if (location.pathname !== '/') return;
      const measured = () => {
        if (!document.querySelector('.acct-catalog-row')?.getBoundingClientRect().height)
          return requestAnimationFrame(measured);
        performance.mark('catalog-visible');
        document.fonts.ready.then(() => performance.mark('catalog-fonts'));
      };
      requestAnimationFrame(measured);
    });
    await visit('/', 'storefront');
    await page.evaluate(() => document.fonts.ready.then(() => undefined));
    const measurements = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      const time = (key) => Math.round(performance.getEntriesByName(key)[0]?.startTime ?? 0);
      return {
        ttfb: Math.round(nav.responseStart),
        load: Math.round(nav.loadEventEnd),
        goods: time('catalog-visible'),
        fonts: time('catalog-fonts'),
      };
    });
    assert.ok(measurements.goods > 0 && measurements.fonts >= measurements.goods);
    console.log('商城首屏毫秒', JSON.stringify(measurements));
    page.off('request', recordHome);
    const startup = homeRequests.filter((r) => r.url.protocol === 'https:' || r.url.protocol === 'http:');
    assert.ok(
      startup.every((r) => r.url.origin === origin),
      '首页不能请求外部资源'
    );
    const entryScripts = startup.filter((r) => r.type === 'script');
    assert.ok(entryScripts.length <= 4, '首屏脚本分片过多');
    for (const { url } of entryScripts)
      assert.doesNotMatch(
        url.pathname,
        /ProductCheckoutForm|ProductDetailPage|SupportConfigEditor|theme-preload/
      );
    const homeFonts = startup.filter((r) => r.type === 'font');
    assert.equal(homeFonts.length, 5, '简体中文首屏只需要五个字体分段');
    for (const { url } of homeFonts)
      assert.match(
        url.pathname,
        /^\/assets\/(?:(?:inter|jetbrainsmono|newsreader)-latin|noto(?:sans|serif)sc-home)-[\w-]{8,}\.woff2$/
      );
    assert.equal(startup.filter((r) => r.url.pathname === '/api/storefront').length, 1);
    assert.equal(
      startup.filter((r) => r.url.pathname === '/api/site' || r.url.pathname === '/api/guest/policy').length,
      0
    );
    assert.ok(
      await page.evaluate(() => [...document.fonts].filter((face) => face.status === 'loaded').length >= 5)
    );
    console.log('首页同源字体、入口分块和目录请求通过', homeFonts.length, entryScripts.length);
    if (new URL(origin).hostname === '127.0.0.1') {
      await page.emulateMedia({ reducedMotion: 'reduce' });
      const skip = page.locator('.acct-skip-link');
      await expect(page.locator('.acct-marquee-track [aria-hidden=true]:not([tabindex="-1"])')).toHaveCount(
        0
      );
      await skip.focus();
      await page.keyboard.press('Enter');
      await expect(page.locator('#acct-main-content')).toBeFocused();
      await page.keyboard.press('Tab');
      assert.equal(
        await page.evaluate(() => {
          const focus = document.activeElement;
          return !!focus?.closest('#acct-main-content') && getComputedStyle(focus).outlineStyle !== 'none';
        }),
        true,
        '跳转后首个控件应有可见焦点'
      );
      await page.emulateMedia({ reducedMotion: 'no-preference' });
    }
    if (local) {
      const notice = page.locator('header button:has(.lucide-bell):visible').first();
      if (await notice.count()) {
        await notice.click();
        await expect(page.locator('dialog[open]')).toBeVisible();
        await shot('notice-drawer');
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog[open]')).toHaveCount(0);
      }
      const support = page.locator('[aria-controls="acct-floating-support-panel"]:visible');
      if (await support.count()) {
        await support.click();
        await expect(page.locator('#acct-floating-support-panel')).toBeVisible();
        await shot('support-panel');
        await page.keyboard.press('Escape');
        await expect(support).toHaveAttribute('aria-expanded', 'false');
        await expect(support).toBeFocused();
      }
    }
    const currency = page.getByTestId('header-currency-select').first();
    const initialCurrency = await currency.inputValue();
    await currency.selectOption('USD');
    const rows = page.locator('.acct-catalog-row');
    await expect(rows.first()).toContainText('$');
    await expect(rows.nth(1)).toContainText('暂时无货');
    const columns = await page.locator('.acct-catalog-columns').evaluateAll((groups) =>
      groups.slice(0, 4).map((group) => {
        const [price, stock, action] = Array.from(group.children, (el) => el.getBoundingClientRect());
        return [price.right, stock.left + stock.width / 2, action.left, action.right];
      })
    );
    assert.equal(columns.length, 4);
    for (const row of columns.slice(1)) assert.deepEqual(row, columns[0]);
    await currency.selectOption(initialCurrency);
    await page.locator('header button:has(.theme-icon-to-dark)').first().click();
    await page.locator('main button:has(.lucide-layout-grid)').first().click();
    await page.getByTestId('header-locale-select').selectOption('en');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await shot('storefront-dark');
    for (const language of ['ja', 'ko', 'zh-TW', 'zh-CN']) {
      await page.getByTestId('header-locale-select').selectOption(language);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
    }
    await page.locator('header button:has(.theme-icon-to-dark)').first().click();
    await page.locator('main button:has(.lucide-layout-list)').first().click();
    await page.keyboard.press('Control+k');
    await expect(page.locator('dialog[open] input[type=search]')).toBeFocused();
    await page.locator('dialog[open] input').first().fill('Gemini');
    await page.locator('dialog[open] button[type=submit]').click();
    await expect(page.locator('dialog[open]')).toContainText('Gemini Advanced');
    await shot('concierge-search');
    await page.keyboard.press('Escape');
    const link = await page
      .locator('a[href^="/item/"]')
      .filter({ hasText: 'Gemini Advanced' })
      .first()
      .getAttribute('href');
    assert.match(link, /^\/item\/[0-9a-f-]{36}$/);
    const plus = products.find((p) => p.title.startsWith('ChatGPT Plus'));
    assert.ok(plus);
    await visit(`/item/${plus.sku}`, 'product-detail');
    await expect(page.locator('main')).toContainText('ChatGPT Plus');
    const gap = await page.locator('label[for="order-coupon"]').evaluate((label) => {
      const payments = label.parentElement.previousElementSibling;
      return label.getBoundingClientRect().top - payments.getBoundingClientRect().bottom;
    });
    assert.ok(gap >= 16, `支付方式与优惠券间距过小，实际为 ${gap}px`);
    await visit(link, 'product-gemini');
    await checkDrawer('product-drawer', page.getByText('选择方案与规格', { exact: true }).first());
    for (const action of ['refund', 'claim']) {
      if (action === 'claim') await page.setViewportSize({ width: 390, height: 844 });
      await page.goto(origin + link);
      if (action === 'claim') await page.getByText('选择方案与规格', { exact: true }).first().click();
      await page.locator('[data-guest-email]').fill('buyer@example.invalid');
      if (action === 'claim') await page.locator('[data-guest-password]').fill(crypto.randomUUID());
      const before = guestOrders;
      const modal = page.locator('dialog[open][data-demo-cashier]');
      if (action === 'refund') {
        for (const method of ['demo_instant', 'wechat_demo', 'stripe_demo']) {
          await page.locator('[data-payment-method="' + method + '"]').click();
          await submitGuest();
          await expect(modal).toHaveAttribute('data-demo-cashier', method);
          if (method === 'stripe_demo') await expect(modal.locator('input,img')).toHaveCount(0);
          else await expect(modal.locator('img')).toBeVisible();
          await checkLayout('cashier-' + method);
          await modal.locator('[data-sim="cancel"]').click();
          await expect(modal).toHaveCount(0);
          await page.click('[data-guest-action="cancel"]');
          await confirmAction.click();
          await expect(page.locator('[data-guest-orders]')).toContainText('已取消预留');
          await page.goto(origin + link);
          await page.locator('[data-guest-email]').fill('buyer@example.invalid');
        }
      }
      await page
        .locator(
          action === 'refund' ? '[data-payment-method="alipay_demo"]' : '[data-payment-method="usdt_demo"]'
        )
        .click();
      await submitGuest();
      await expect(modal.locator('img')).toBeVisible();
      if (action === 'refund') {
        await expect(modal).toContainText('模拟付款');
        assert.ok(await modal.evaluate((d) => d.scrollWidth <= d.clientWidth + 1));
        for (const state of ['fail', 'timeout']) {
          await modal.locator('[data-sim="' + state + '"]').click();
          await expect(modal.locator('img')).toHaveCount(0);
          await checkLayout('cashier-' + state);
          await modal.locator('[data-sim="retry"]').click();
          await expect(modal.locator('img')).toBeVisible();
        }
      }
      await modal.locator('[data-sim="cancel"]').click();
      await expect(modal).toHaveCount(0);
      await page.reload();
      await page.click('[data-guest-pay]');
      await expect(modal).toHaveAttribute(
        'data-demo-cashier',
        action === 'refund' ? 'alipay_demo' : 'usdt_demo'
      );
      await checkLayout('cashier-' + action);
      assert.equal(guestOrders, before);
      const [paid] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().startsWith(origin + '/api/demo/pay/') && r.request().method() === 'POST'
        ),
        modal.locator('[data-sim="pay"]').click(),
      ]);
      assert.equal(guestOrders, before + 1);
      assert.equal(paid.status(), 200);
      assert.equal((await paid.json()).ok, true);
      await page.waitForURL(/\/orders(?:\?|$)/);
      const button = page.locator(`[data-guest-orders] [data-guest-action="${action}"]`).first();
      await expect(button).toBeVisible();
      await page.reload();
      await expect(button).toBeVisible();
      assert.equal(await page.evaluate(() => sessionStorage.getItem('accthub.store.session')), null);
      await shot('guest-orders');
      if (local) {
        const box = page.locator('dialog[open][aria-labelledby="acct-confirm-title"]');
        for (const width of [1440, 320]) {
          const original = page.viewportSize();
          await page.setViewportSize({ width, height: 900 });
          try {
            let reference;
            const times = [];
            for (let repeat = 0; repeat < 3; repeat++) {
              // 弹窗圆角露出页面背景。固定底页滚动位置，等待实际过渡结束后再比较。
              await button.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
              const start = performance.now();
              await button.click();
              await expect(confirmAction).toBeVisible();
              times.push(Math.round(performance.now() - start));
              await page.mouse.move(0, 0);
              await box.evaluate(async (el) => {
                await document.fonts.ready;
                await Promise.allSettled(
                  el.getAnimations({ subtree: true }).map((animation) => animation.finished)
                );
                await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
              });
              const image = await box.screenshot({ caret: 'hide' });
              if (reference) await comparePixels(page, reference, image, action + ' ' + width);
              else reference = image;
              await page.keyboard.press('Escape');
              await expect(box).toHaveCount(0);
              await expect(button).toBeEnabled();
            }
            times.sort((a, b) => a - b);
            console.log('确认框重复渲染一致，点击至可见毫秒', action, width, times);
            assert.ok(times[1] < 650 && times[2] < 2000, '确认框响应超出预算');
          } finally {
            await page.setViewportSize(original);
          }
        }
      }
      await button.click();
      await expect(confirmAction).toBeVisible();
      await checkLayout('confirm-' + action);
      await page.keyboard.press('Escape');
      await expect(confirmAction).toHaveCount(0);
      await expect(button).toBeEnabled();
      const finish = page.waitForResponse(
        (r) => r.url().startsWith(origin + '/api/orders/') && r.url().endsWith('/' + action)
      );
      await button.click();
      await confirmAction.click();
      const finished = await finish;
      assert.equal(finished.status(), 200);
      const result = await finished.json();
      assert.equal(result.state, action === 'claim' ? 'claimed' : 'refunded');
      await page.locator('[data-guest-orders] summary').filter({ hasText: '订单详情' }).first().click();
      const progress = page.locator('[data-order-progress="' + result.id + '"]');
      await expect(progress).toContainText('已到账');
      await expect(progress).toContainText(action === 'claim' ? '已领取' : '退款已发起');
      if (action === 'refund') await expect(page.locator('[data-guest-orders]')).toContainText('已原路退回');
      await page.waitForLoadState('networkidle');
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    console.log('游客模拟付款、刷新查单、退款与领取通过');
    const mailbox = page.locator('[data-guest-mailbox]');
    await mailbox.locator('summary').first().click();
    await mailbox.locator('input[type=email]').fill('buyer@example.invalid');
    await mailbox.getByRole('button', { name: '发送查单码' }).click();
    await expect(mailbox.locator('input[autocomplete=one-time-code]')).toHaveValue(/^[0-9a-f]{24}$/);
    await expect(mailbox.locator('input[autocomplete=one-time-code]')).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(mailbox.locator('select').first()).toBeFocused();
    await expect(mailbox.locator('article').first()).toContainText('已交付');
    await checkLayout('guest-mailbox');
    await mailbox.getByRole('button', { name: '结束临时查单' }).click();
    await expect(mailbox.locator('article')).toHaveCount(0);
    await expect(mailbox.locator('input[type=email]')).toBeFocused();
    assert.equal(await page.evaluate(() => sessionStorage.getItem('accthub.store.session')), null);
    console.log('游客邮箱免登录查单和退出通过');
    if (local) {
      await page.goto(origin + link);
      await page.locator('[data-guest-email]').fill('delivery@example.invalid');
      await page.locator('[data-payment-method="alipay_demo"]').click();
      await submitGuest();
      await page.locator('dialog[open] [data-sim="pay"]').click();
      await page.waitForURL(/\/orders(?:\?|$)/);
      await expect(page.locator('[data-guest-orders] [data-guest-action="claim"]').first()).toBeVisible();
    }
    await visit('/?tenant=studio', 'agent-store');
    const scene = await page.evaluate(() => sessionStorage.getItem('accthub.demo.seed'));
    assert.ok(scene);
    for (const role of ['admin', 'agent', 'agentB', 'member']) {
      await page.goto(origin);
      if (role === 'admin' || role === 'member') {
        await page
          .getByRole('button', { name: /登录.*注册/ })
          .first()
          .click();
        await page.waitForSelector('#demo-member');
        await expect(page.locator('#demo-agentB')).toBeVisible();
        await shot('demo-login');
        await page.click(`#demo-${role}`);
      } else {
        // 首页的收银台与商城查询会改变按钮禁用状态，待初次加载结束再切换。
        const banner = page.locator('.demo-banner');
        await banner.locator(':scope > summary').click();
        await expect(page.locator('.acct-catalog-row').first()).toBeVisible();
        await expect(banner).toHaveAttribute('aria-busy', 'false');
        const button = banner.locator('#switch-' + role);
        await expect(button).toBeEnabled();
        // 明确验证本次角色、原场景、登录结果和目标文档。拒绝把无关跳转当作切换成功。
        const [, navigation] = await Promise.all([
          page
            .waitForResponse((r) => r.url() === origin + '/api/demo/login' && r.request().method() === 'POST')
            .then((r) => {
              assert.equal(r.request().postDataJSON().role, role);
              assert.ok(r.request().postDataJSON().seed === scene);
              assert.equal(r.status(), 200, role + ' 登录失败，HTTP ' + r.status());
            }),
          page.waitForResponse((r) => r.request().isNavigationRequest() && r.url() === origin + '/agent'),
          button.click(),
        ]);
        assert.equal(navigation.status(), 200);
        await page.waitForURL(origin + '/agent', { waitUntil: 'domcontentloaded' });
      }
      await page.waitForSelector('.demo-banner summary');
      await page.waitForLoadState('networkidle');
      assert.equal(await page.evaluate(() => sessionStorage.getItem('accthub.demo.seed')), scene);
      if (role === 'agentB') {
        await expect(page.locator('main')).toContainText('提现记录');
        await page.locator('#acct-main-content details.demo-banner > summary:visible').click();
        await expect(page.locator('#guest-store-b')).toBeVisible();
        const network = page.locator('.demo-cashier details');
        await network.locator('summary').click();
        await expect(network.locator('code')).toHaveCount(3);
        await expect(network).toContainText('sub-a-');
        await expect(network).toContainText('sub-b-');
        await shot('agent-b-switch');
        const [branchSite] = await Promise.all([
          page.waitForResponse((r) => new URL(r.url()).pathname === '/api/storefront'),
          page.click('#guest-store-b'),
        ]);
        assert.match((await branchSite.json()).slug, /^sub-b-/);
        await expect(page.locator('.acct-catalog-row').first()).toContainText('Studio');
        await expect(page.locator('.demo-banner')).toHaveCount(0);
        await shot('guest-branch-b');
        await page.locator('.acct-catalog-row').first().click();
        await page.locator('[data-cart-add]').click();
        await expect(page.locator('[data-cart-entry] a').first()).toBeFocused();
        await page.locator('[data-cart-entry] a').first().click();
        await expect(page.locator('[data-cart-collector]')).toContainText('AcctHub');
        await expect(page.locator('[data-cart-sku]')).toContainText('Studio');
        await shot('guest-branch-cart');
        await page.locator('[data-cart-checkout]').click();
        await expect(page.locator('[data-collector]')).toContainText('AcctHub');
        await expect(page.locator('[data-payment-method="balance"]')).toHaveCount(0);
        await expect(page.locator('[data-payment-method]')).toHaveCount(1);
        await page.locator('[data-guest-email]').fill('buyer@example.invalid');
        await page.locator('[data-payment-method="alipay_demo"]').click();
        await submitGuest();
        const branchCashier = page.locator('dialog[open][data-demo-cashier="alipay_demo"]');
        await expect(branchCashier).toBeVisible();
        const [collection] = await Promise.all([
          page.waitForResponse(
            (r) => r.url().startsWith(origin + '/api/demo/pay/') && r.request().method() === 'POST'
          ),
          branchCashier.locator('[data-sim="pay"]').click(),
        ]);
        assert.equal(collection.status(), 200);
        await expect(branchCashier).toHaveCount(0);
        await expect(page.locator('[data-guest-orders]')).toContainText('Studio');
        await shot('guest-branch-collection');
        continue;
      }
      if (role === 'admin') {
        await visit('/admin', 'admin-overview');
        await page.locator('[data-tool="desk"]').click();
        await expect(page.locator('[data-panel="desk"]')).toBeVisible();
        await page.locator('[data-tool="desk"]').click();
        await expect(page.locator('main')).toContainText('运营概览');
      } else if (role === 'agent') {
        await visit('/agent', 'agent-portal');
        await expect(page.locator('main')).toContainText('提现记录');
      }
      if (role !== 'member') {
        await checkDrawer(
          role + '-drawer',
          page.locator('main button[aria-haspopup=dialog]:has(.lucide-menu)').first()
        );
        const tabs = await page
          .locator('aside [data-tab]:visible')
          .evaluateAll((nodes) => nodes.map((n) => n.dataset.tab));
        assert.equal(tabs.length, role === 'agent' ? 11 : 14);
        for (const tab of tabs) {
          if (tab === 'overview') continue;
          console.log('tab', role, tab);
          const nav = page.locator(`aside [data-tab="${tab}"]:visible`).first();
          if (local && role === 'admin' && tab === 'tickets') {
            // 挂起首个工单分块，验证导航选中、切走和再次进入均不依赖下载完成。
            const pattern = '**/AdminTicketsPanel-*.js';
            const gate = Promise.withResolvers();
            const hold = async (route) => {
              await gate.promise;
              await route.continue();
            };
            await page.route(pattern, hold);
            try {
              const request = page.waitForRequest(pattern);
              await nav.click();
              await request;
              await expect(nav).toHaveAttribute('aria-current', 'page', { timeout: 3000 });
              const finance = page.locator('aside [data-tab="finance"]:visible');
              await finance.click();
              await expect(finance).toHaveAttribute('aria-current', 'page');
              await nav.click();
              await expect(nav).toHaveAttribute('aria-current', 'page', { timeout: 3000 });
            } finally {
              gate.resolve();
              await page.unroute(pattern, hold);
            }
          } else await nav.click();
          try {
            await expect(nav).toHaveAttribute('aria-current', 'page');
          } catch (error) {
            console.error(
              '导航失败',
              role,
              tab,
              new URL(page.url()).pathname,
              page.viewportSize(),
              errors,
              await page.locator('aside').count()
            );
            throw error;
          }
          await page.waitForLoadState('networkidle');
          if (role === 'admin' && tab === 'tickets') {
            await expect(
              page.getByRole('heading', { name: '全站售后工单总控中心', exact: true })
            ).toBeVisible();
          }
          if (role === 'admin' && tab === 'finance' && local) {
            const report = page.locator('main .finance-main');
            await expect(page.locator('.acct-support')).toHaveCount(0);
            const slider = report.getByRole('slider');
            await expect(slider).toHaveAttribute('max', '29');
            await report.getByRole('button', { name: '下一页', exact: true }).click();
            await expect(report.getByText('2 / 2', { exact: true })).toBeVisible();
            await report.getByRole('button', { name: '近 7 天' }).click();
            await expect(slider).toHaveAttribute('max', '6');
            await expect(report.getByRole('button', { name: '下一页', exact: true })).toHaveCount(0);
            await report.getByRole('button', { name: '净销售额', exact: true }).click();
            await expect(slider).toHaveAccessibleName(/净销售额/);
            await slider.press('Home');
            await expect(slider).toHaveValue('0');
            await slider.press('End');
            await expect(slider).toHaveValue('6');
            const audit = page.waitForResponse((r) => r.url().endsWith('/api/audit/export'));
            const csv = page.waitForEvent('download');
            await report.getByRole('button', { name: '导出 CSV 对账单' }).click();
            assert.equal((await audit).status(), 200);
            const download = await csv;
            try {
              const content = await (await import('node:fs/promises')).readFile(
                await download.path(),
                'utf8'
              );
              const [header, ...rows] = content.trim().split('\r\n');
              assert.equal(
                header,
                '"day_utc","orders","sales_cny","tier_income_cny","fee_income_cny","cost_cny","commission_cny","refunds_cny","profit_cny"'
              );
              assert.equal(rows.length, 7);
              for (const row of rows) {
                const cents = row
                  .split(',')
                  .slice(2)
                  .map((v) => BigInt(v.replace(/["'.]/g, '')));
                const [sales, tier, fees, cost, commission, , profit] = cents;
                assert.equal(profit, sales + tier + fees - cost - commission);
              }
            } finally {
              await download.delete();
            }
            await report.getByRole('button', { name: '近 30 天' }).click();
            await expect(slider).toHaveAttribute('max', '29');
            await page.evaluate(() => window.scrollTo(0, 0));
          }
          await shot(`${role}-${tab}`);
          if (role === 'admin' && new URL(origin).hostname === '127.0.0.1') {
            if (tab === 'orders') {
              const trigger = page.locator('main [data-manual-delivery]').first();
              const saleResponse = page.waitForResponse((r) => r.url().includes('/manage/sales?q='));
              await trigger.click();
              const saleResult = await saleResponse;
              assert.equal(saleResult.status(), 200);
              assert.equal((await saleResult.json()).items[0].manualDelivery, 'original');
              await shot('admin-manual-open');
              const panel = page.locator('dialog:modal [data-delivery-panel]');
              await expect(panel.locator('textarea')).toHaveCount(0);
              await expect(panel.locator('input')).toBeFocused();
              const submit = panel.locator('[data-confirm-delivery]');
              await expect(submit).toBeEnabled();
              await submit.click();
              await expect(confirmAction).toBeVisible();
              await page.keyboard.press('Escape');
              await expect(confirmAction).toHaveCount(0);
              await expect(panel).toBeVisible();
              await submit.click();
              const response = page.waitForResponse((r) => r.url().endsWith('/api/manage/stock/confirm'));
              await confirmAction.click();
              assert.equal((await response).status(), 200);
              await expect(panel).toHaveCount(0);
              await page.keyboard.press('Escape');
              await expect(page.locator('dialog:modal')).toHaveCount(0);
              console.log('普通待领取授权订单人工交付、取消与原权益确认通过');
            }
            const dialogs = {
              products: [['卡密库', 'vault']],
              orders: [['详情 / 处理', 'order']],
              categories: [
                ['新增分组', 'group'],
                ['新增分类', 'category'],
              ],
              upstreams: [['新增上游货源', 'upstream']],
              members: [
                ['流水', 'transactions'],
                ['余额调账', 'adjustment'],
                ['改密', 'password'],
              ],
            };
            for (const [name, key] of dialogs[tab] ?? []) {
              const trigger = page.locator('main').getByRole('button', { name, exact: true }).first();
              await trigger.focus();
              await trigger.press('Enter');
              await expect(page.locator('dialog:modal')).toHaveCount(1);
              await shot('admin-modal-' + key);
              await page.keyboard.press('Escape');
              await expect(page.locator('dialog:modal')).toHaveCount(0);
              await expect(trigger).toBeFocused();
            }
          }
          if (role === 'admin') {
            const tools = page.locator('main [data-tool]');
            for (const button of await tools.all()) {
              const name = await button.getAttribute('data-tool');
              await button.click();
              const panel = page.locator(`[data-panel="${name}"]`);
              await expect(panel).toBeVisible();
              const primary = page.locator('main [data-primary-panel]');
              await expect(primary).toBeHidden();
              await expect(panel.getByText(/^处理中[.…。]*$/)).toHaveCount(0);
              if (name === 'reports') await expect(panel.locator('.report-period button')).toBeEnabled();
              if (name === 'reversal') {
                await expect(panel.getByRole('heading', { name: '已领取订单例外退款' })).toBeVisible();
                const search = panel.getByRole('button', { name: '查询', exact: true });
                await expect(search).toBeEnabled();
                const [response] = await Promise.all([
                  page.waitForResponse((r) => r.url().endsWith('/api/finance/reversals') && r.ok()),
                  search.click(),
                ]);
                assert.ok(Array.isArray(await response.json()));
              }
              await page.waitForLoadState('networkidle');
              const alerts = panel.getByRole('alert');
              if (name === 'reports') {
                // 隔离的新租户尚未执行定时巡检。仍须成功读取报表，不能放过请求错误或账务异常。
                await expect(panel.locator('table tbody tr').first()).toBeVisible();
                if (await alerts.count()) await expect(alerts).toHaveText(['巡检结果过期或尚未生成']);
              } else await expect(alerts).toHaveCount(0);
              await checkLayout('admin-tool-' + name);
              if (local && name === 'reports') {
                await panel.getByRole('button', { name: '资金往来', exact: true }).click();
                await expect(panel.getByRole('columnheader', { name: '渠道收款' })).toBeVisible();
                await expect(panel.locator('tbody tr')).toHaveCount(31);
                const start = panel.locator('input[type=date]').first();
                await start.fill('9999-12-31');
                await expect(alerts).toHaveText(['请选择 1 至 366 天，截止日不得早于起始日。']);
                await expect(panel.locator('table')).toHaveCount(0);
                await expect(panel.getByRole('button', { name: '导出 CSV' })).toHaveCount(0);
                const single = page.waitForResponse(
                  (r) => r.url().includes('/api/finance/reports?') && r.ok()
                );
                await start.fill(await panel.locator('input[type=date]').last().inputValue());
                await expect(panel.locator('tbody tr')).toHaveCount(2);
                await expect(panel.getByRole('slider')).toHaveCount(0);
                // 仅替换当前页面的单日读请求，覆盖亏损、无流水两种绘图边界。
                const sample = await (await single).json();
                const endpoint = '**/api/finance/reports?*';
                const fixture = (route) => route.fulfill({ json: sample });
                await page.route(endpoint, fixture);
                try {
                  for (const amount of ['-123', '0']) {
                    for (const entry of [sample.total, ...sample.days]) {
                      Object.assign(entry, {
                        sales: '0',
                        cost: amount === '0' ? '0' : '123',
                        commission: '0',
                        tierIncome: '0',
                        feeIncome: '0',
                        profit: amount,
                      });
                    }
                    await panel.locator('.report-period button').click();
                    await expect(panel.locator('.finance-lead strong')).toHaveText(
                      amount === '0' ? '¥0.00' : '¥-1.23'
                    );
                    await expect(panel.locator('.finance-plot rect')).toHaveCount(amount === '0' ? 0 : 1);
                  }
                } finally {
                  await page.unroute(endpoint, fixture);
                }
              }
              await button.click();
              await expect(primary).toBeVisible();
            }
          }
          if (tab === 'products') {
            const market = page.locator('main [data-supply-market]');
            const toggle = market.locator(':scope > summary');
            await toggle.click();
            await expect(market.locator('fieldset').first()).toBeVisible();
            if (local) {
              const report = market.locator('[data-store-economy]');
              await report.locator('summary').click();
              await expect(report.locator('dl')).toHaveCount(3);
              await report.locator('select').selectOption('7');
              await expect(report.locator('dl')).toHaveCount(3);
              await checkLayout(role + '-store-economy');
              await report.locator('summary').click();
            }
            for (const view of ['incoming', 'outgoing', 'propose']) {
              const button = market.locator('[data-market-view="' + view + '"]');
              await button.click();
              await expect(button).toHaveAttribute('aria-pressed', 'true');
              await expect(market.locator('[role="alert"]')).toHaveCount(0);
              await checkLayout(role + '-market-' + view);
            }
            await toggle.click();
            console.log('供货市场视图切换通过', role);
            if (local && role === 'admin') {
              const listings = page.locator('main [data-listing-desk]');
              await listings.locator(':scope > summary').click();
              const product = listings.locator('details').first();
              await product.locator('summary').click();
              await product.getByRole('button', { name: '检查可售性' }).click();
              await expect(product.locator('[data-readiness] [role="status"]')).toContainText('预计可履约');
              await checkLayout('admin-readiness');
              await listings.locator(':scope > summary').click();
              console.log('商品可售性与店铺经营报表通过');
            }
          }
          if (role === 'agent' && tab === 'store_orders') {
            const retry = page.getByRole('button', { name: '重试交付' });
            await expect(retry).toHaveCount(1);
            const delivered = page.waitForResponse(
              (r) => r.url().endsWith('/deliver') && r.request().method() === 'POST'
            );
            await retry.click();
            assert.equal((await delivered).status(), 200);
            await expect(retry).toHaveCount(0);
            await expect(page.locator('main')).toContainText('Studio');
          }
        }
        if (role === 'admin') {
          await page.locator('aside [data-tab="products"]:visible').first().click();
          await page.locator('[data-edit-product]').first().click();
          await page.waitForSelector('[data-mode="preview"]');
          await shot('admin-editor');
          await page.locator('[data-mode="preview"]').click();
          await page.waitForLoadState('networkidle');
          await shot('admin-editor-preview');
        }
      }
    }
    // 会员目录不能依赖全量定价接口。只在隔离测试中注入故障。
    if (local) {
      let pricing = 0;
      const endpoint = '**/api/pricing';
      const unavailable = (route) => {
        pricing++;
        return route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } });
      };
      await page.route(endpoint, unavailable);
      try {
        await page.goto(origin);
        await expect(page.locator('.acct-catalog-row').first()).toBeVisible();
        await page.waitForLoadState('networkidle');
        assert.equal(pricing, 0, '会员目录仍请求全量定价');
        console.log('定价接口不可用时会员目录独立加载通过');
      } finally {
        await page.unroute(endpoint, unavailable);
      }
    }
    if (local) {
      const immediate = products.filter((p) => p.instant);
      assert.equal(immediate.length, 2);
      for (const item of [...immediate, plus]) {
        await page.goto(origin + '/item/' + item.sku);
        await page.locator('[data-cart-add]').click();
        await expect(page.locator('[data-cart-entry] a').first()).toBeFocused();
      }
      await page.locator('[data-cart-entry] a').first().click();
      const group = page.locator('[data-cart-payment]');
      await expect(group).toHaveCount(1);
      await expect(group).toContainText('Notion Plus');
      await expect(group).toContainText('YouTube Premium');
      await expect(group).not.toContainText('ChatGPT Plus');
      const selected = page.locator('[data-cart-sku="' + immediate[0].sku + '"] input[type=checkbox]');
      const selectAll = page.locator('[data-cart-plan] input[type=checkbox]');
      await selected.uncheck();
      await expect(selectAll).toHaveJSProperty('indeterminate', true);
      await expect(group).toHaveCount(0);
      await selected.check();
      await expect(selectAll).toHaveJSProperty('indeterminate', false);
      await expect(selectAll).toBeChecked();
      await expect(group).toHaveCount(1);
      await expect(group.locator('button').filter({ hasText: 'USDT' })).toHaveCount(0);
      await expect(group.locator('button').filter({ hasText: 'Stripe' })).toHaveCount(1);
      await page.setViewportSize({ width: 320, height: 800 });
      await checkLayout('cart-split');
      await page.setViewportSize({ width: 1440, height: 900 });
      await page.reload();
      await expect(group).toHaveCount(1);
      await expect(page.locator('[data-cart-sku]')).toHaveCount(3);
      console.log('购物车跨交付方式拆单、部分勾选、支付资格及刷新恢复通过');
    }
    const notes = products.find((x) => x.title.startsWith('Netflix 4K 家庭组'));
    assert.ok(notes);
    await visit(`/item/${notes.sku}`, 'product-groupbuy');
    await expect(page.locator('main')).toContainText('19.90');
    for (const action of ['refund', 'claim']) {
      await page.goto(origin + link);
      if (action === 'refund') {
        const coupon = page.locator('#order-coupon');
        await coupon.fill('BETA1，BETA2');
        await expect(coupon).toHaveValue('BETA1，BETA2');
        const quoted = page.waitForResponse(
          (r) => r.url() === origin + '/api/quote' && r.request().method() === 'POST'
        );
        await coupon.press('Enter');
        const best = await quoted;
        assert.deepEqual(best.request().postDataJSON().coupons, ['BETA1', 'BETA2']);
        assert.equal(best.status(), 200);
        const result = await best.json();
        assert.equal(result.selected, 'BETA2');
        assert.deepEqual(result.alternatives, [{ code: 'BETA1', reason: 'lower' }]);
        assert.equal(result.price, '3790');
        await expect(page.locator('main')).toContainText('37.90');
      }
      await page.locator('[data-payment-method="balance"]').click();
      const pay = page.locator('main button[type=submit]').last();
      await expect(pay).toBeEnabled({ timeout: 15000 });
      const pending = page.waitForResponse(
        (r) => r.url() === `${origin}/api/orders` && r.request().method() === 'POST'
      );
      await pay.click();
      const result = await pending;
      assert.equal(result.status(), 200);
      const { id, price } = await result.json();
      assert.equal(price, action === 'refund' ? '3790' : '3890');
      await page.waitForLoadState('networkidle');
      await visit('/orders', 'orders');
      await page.locator(`[data-action=${action}]`).first().click();
      const finish = page.waitForResponse((r) => r.url() === `${origin}/api/orders/${id}/${action}`);
      await page.locator('dialog[open] button').last().click();
      const response = await finish;
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).state, action === 'claim' ? 'claimed' : 'refunded');
      await page.waitForLoadState('networkidle');
    }
    const summary = page.waitForResponse((r) => r.url().endsWith('/api/finance/overview'));
    await page.goto(`${origin}/account`);
    const overview = await (await summary).json();
    assert.equal(overview.wallet, '1110');
    assert.equal(overview.counts.total, 2);
    await expect(page.locator('main')).toContainText('¥11.10');
    await shot('account-purchases');
    await page.goto(origin + '/account/orders');
    const rebuy = page.locator('main a[href$="?rebuy=1"]').first();
    await expect(rebuy).toHaveAttribute('href', link + '?rebuy=1');
    await rebuy.locator('xpath=ancestor::article').locator('button[aria-expanded=false]').first().click();
    await expect(page.locator('main [data-order-progress]').first()).toContainText('已领取');
    for (const [tool, url] of [
      ['assets', '/api/assets?'],
      ['inbox', '/api/notifications?'],
      ['refunds', '/api/refunds'],
    ]) {
      const response = page.waitForResponse((r) => r.url().startsWith(origin + url));
      await page.locator('[data-tool="' + tool + '"]').click();
      assert.equal((await response).status(), 200);
      await expect(page.locator('[data-panel="' + tool + '"]')).toBeVisible();
    }
    await page.goto(origin + '/item/' + plus.sku);
    await page.click('[data-payment-method="wechat_demo"]');
    await page.locator('main button[type=submit]').last().click();
    const memberCashier = page.locator('dialog[open][data-demo-cashier="wechat_demo"]');
    await expect(memberCashier.locator('img')).toBeVisible();
    await checkLayout('member-cashier');
    const [memberPayment] = await Promise.all([
      page.waitForResponse(
        (r) => r.url().startsWith(origin + '/api/demo/pay/') && r.request().method() === 'POST'
      ),
      memberCashier.locator('[data-sim="pay"]').click(),
    ]);
    assert.equal(memberPayment.status(), 200);
    await expect(memberCashier).toHaveCount(0);
    const [account] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/finance/overview')),
      page.goto(origin + '/account'),
    ]);
    const updated = await account.json();
    assert.equal(updated.wallet, overview.wallet);
    assert.equal(updated.counts.total, overview.counts.total + 1);
    console.log('会员模拟外部支付仅增加一单，余额未变');
    if (local) {
      await page.goto(origin + '/item/' + plus.sku);
      await page.click('[data-payment-method="wechat_demo"]');
      const mixed = page.locator('input[data-wallet-part]');
      await expect(mixed).toHaveAttribute('data-wallet-part', '11.1');
      await mixed.check();
      const [reserved, tender] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/api/checkout') && r.request().method() === 'POST'),
        page.waitForResponse((r) => r.url().endsWith('/payments') && r.request().method() === 'POST'),
        page.locator('main button[type=submit]').last().click(),
      ]);
      assert.equal(tender.status(), 200);
      assert.equal(
        BigInt((await tender.json()).cents) + 1110n,
        BigInt((await reserved.json()).expectedCents)
      );
      await expect(memberCashier.locator('img')).toBeVisible();
      await checkLayout('member-mixed');
      const [mixedPaid] = await Promise.all([
        page.waitForResponse(
          (r) => r.url().startsWith(origin + '/api/demo/pay/') && r.request().method() === 'POST'
        ),
        memberCashier.locator('[data-sim="pay"]').click(),
      ]);
      assert.equal(mixedPaid.status(), 200);
      await expect(memberCashier).toHaveCount(0);
      const [after] = await Promise.all([
        page.waitForResponse((r) => r.url().endsWith('/api/finance/overview')),
        page.goto(origin + '/account'),
      ]);
      const result = await after.json();
      assert.equal(result.wallet, '0');
      assert.equal(result.counts.total, updated.counts.total + 1);
      console.log('钱包补差金额、渠道实收与单次成交通过');
    }
    await visit('/account/affiliate', 'affiliate');
    await visit('/account/tickets', 'tickets');
    await visit('/account/recharge', 'recharge');
    const topup = page.locator('form').filter({ has: page.locator('#recharge-custom-amt') });
    await topup.locator('select').selectOption('Epay');
    const credited = page.waitForResponse(
      (r) => r.url().endsWith('/demo/cashier') && r.request().method() === 'POST'
    );
    await topup.locator('button[type=submit]').click();
    assert.ok((await (await credited).json()).paid.includes('Epay'));
    await expect(page.locator('dialog[open]')).toContainText('20.00');
    await shot('recharge-success');
    await page.goto(origin);
    await page.locator('#acct-main-content details.demo-banner > summary:visible').click();
    await page.click('#demo-Stripe');
    await expect(page.locator('#demo-Stripe')).toContainText('已到账');
    await page.click('#demo-voucher');
    await expect(page.locator('#demo-voucher')).toHaveCount(0);
    await page.waitForLoadState('networkidle');
    for (const mode of ['start', 'join']) {
      if (mode === 'join') {
        await page.locator('[aria-controls="acct-header-account-menu"]').first().click();
        const loggedOut = page.waitForResponse((r) => r.url().endsWith('/api/auth/logout'));
        await page.locator('#acct-header-account-menu button:has(.lucide-log-out)').click();
        await page
          .getByRole('button', { name: /登录.*注册/ })
          .first()
          .click();
        assert.equal((await loggedOut).status(), 200);
        await page.click('#demo-agent');
        await page.waitForSelector('.demo-banner summary');
        await page.waitForLoadState('networkidle');
      }
      await page.goto(`${origin}/item/${notes.sku}`);
      await page.locator(`[data-group-mode="${mode}"]:visible`).first().click();
      const pending = page.waitForResponse(
        (r) => r.url().endsWith('/join') && r.request().method() === 'POST'
      );
      await page.locator('main button[type=submit]').last().click();
      assert.equal((await pending).status(), 200);
      await page.waitForLoadState('networkidle');
    }
    await page.locator('#acct-main-content details.demo-banner > summary:visible').click();

    const revoked = page.waitForResponse((r) => r.url().endsWith('/api/auth/logout'));
    const beforeReset = await page.evaluate(() => sessionStorage.getItem('accthub.demo.receipt-scope'));
    await page.click('#demo-reset');
    await confirmAction.click();
    assert.equal((await revoked).status(), 200);
    if (beforeReset)
      assert.ok(
        await page.evaluate(
          (scope) =>
            sessionStorage.getItem('accthub.demo.receipt-scope') !== scope &&
            !Object.keys(localStorage).some((k) => k.startsWith('accthub.guest.receipt.' + scope)),
          beforeReset
        ),
        '重置后仍存在本场景查单凭据'
      );
    await page
      .getByRole('button', { name: /登录.*注册/ })
      .first()
      .click();
    await page.click('#demo-member');
    await page.waitForSelector('.demo-banner summary');
    await page.waitForLoadState('networkidle');
    await page.setViewportSize({ width: 390, height: 844 });
    await visit('/', 'mobile');
    for (const language of ['en', 'ja', 'ko', 'zh-TW', 'zh-CN']) {
      await page.getByTestId('header-locale-select').selectOption(language);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), language);
      await checkLayout(`locale-${language}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const path of [
      'account',
      'account/security',
      'account/orders',
      'account/billing',
      'account/store',
      '2fa',
      'help',
      'docs',
      'legal/privacy',
      'legal/terms',
      'legal/refund',
      'setup',
      'oauth/callback',
      'sso/callback',
    ]) {
      await visit(`/${path}`, path.replace('/', '-'));
      if (local && path === '2fa') {
        const trigger = page.getByRole('button', { name: '批量导入', exact: true }).first();
        await trigger.click();
        await expect(page.locator('dialog:modal')).toHaveCount(1);
        await shot('totp-import');
        await page.keyboard.press('Escape');
        await expect(page.locator('dialog:modal')).toHaveCount(0);
        await expect(trigger).toBeFocused();
      }
      if (path === 'account/security') await expect(page.locator('[data-current-session]')).toHaveCount(1);
    }
    if (local) console.log('页面及浮层巡检', checked.size);
    assert.deepEqual(errors, []);
    console.log('原版入口、五种身份、余额下单、退款重购领取及路由加载检查通过');
  } finally {
    await browser.close();
  }
}
