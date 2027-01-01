import { declineRefund } from '../classic-refund.ts';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { tradeParity } from '../classic-trade.ts';
import { products } from './products.ts';

const modal = (page) => page.locator('dialog[open][data-demo-cashier="alipay_demo"]');
export async function parity(origin, uri) {
  const sql = postgres(uri, { max: 1 });
  try {
    const gemini = products.find((item) => item.title.startsWith('Gemini Advanced'));
    const pair = products.filter((item) => item.instant).map((item) => item.sku);
    assert.ok(gemini);
    assert.equal(pair.length, 2);
    await tradeParity(origin, async () => ({
      sku: gemini.sku,
      mixed: products.find((p) => p.title.startsWith('ChatGPT Plus')).sku,
      pair,
      total: '4580',
      method: 'alipay_demo',
      coupon: ['BETA1', 'BETA2'],
      best: '3790',
      decline: (payment) => declineRefund(drizzle(sql), payment),
      signIn: (page) => page.locator('#demo-member').click(),
      cashier: (page) => expect(modal(page)).toBeVisible(),
      dismiss: (page) => modal(page).locator('[data-sim="cancel"]').click(),
      pay: async (page, attempt) => {
        const response = page.waitForResponse(
          (r) => r.url() === origin + '/api/demo/pay/' + attempt.requestId && r.request().method() === 'POST'
        );
        await modal(page).locator('[data-sim="pay"]').click();
        assert.equal((await response).status(), 200);
        await expect(modal(page)).toHaveCount(0);
      },
      returned: async (page) => {
        await page.locator('[data-guest-orders] summary').filter({ hasText: '订单详情' }).first().click();
        await expect(page.locator('[data-guest-orders]')).toContainText('已原路退回', { timeout: 15000 });
      },
    }));
  } finally {
    await sql.end();
  }
}
