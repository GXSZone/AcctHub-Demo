import { z } from 'zod';
import { supplyPreview } from '../../apps/web/classic/src/api/platform';
import { api } from '../../apps/web/shop';
import { products } from './products';
import { Banner } from './site/Banner';

// 仅清理体验站前一天的临时查单凭据。
try {
  const stamp = 'accthub.demo.receipts.day';
  const today = new Date().toISOString().slice(0, 10);
  const previous = localStorage.getItem(stamp);
  if (previous && previous !== today) localStorage.removeItem('accthub.guest.receipts.v1');
  localStorage.setItem(stamp, today);
} catch {
  /* 禁用存储时仍可访问公开目录。 */
}
supplyPreview({
  Banner,
  offers: products,
  payments: [
    { id: 'demo_instant', name: '模拟支付', description: '', enabled: 1 },
    { id: 'alipay_demo', name: 'Alipay · Demo', description: '', enabled: 1 },
    { id: 'wechat_demo', name: 'WeChat · Demo', description: '', enabled: 1 },
    { id: 'stripe_demo', name: 'Stripe · Demo', description: '', enabled: 1 },
    { id: 'usdt_demo', name: 'USDT · Demo', description: '', enabled: 1 },
  ],
  brand: new URLSearchParams(location.search).get('tenant') === 'studio' ? '星尘 AI 研选社' : 'AcctHub',
  capabilities: {
    allow_custom_domain: true,
    max_custom_domains: 1,
    allow_private_products: true,
    allow_own_payment: true,
    show_api_docs: true,
    inherit_platform_help: true,
  },
  announcement: '演示商城 · 仅供体验，请勿提交真实资料或资金。每日 UTC 00:00 重置。',
  async enter(role) {
    const key = 'accthub.demo.seed';
    const seed =
      sessionStorage.getItem(key) ?? (crypto.randomUUID() + crypto.randomUUID()).replaceAll('-', '');
    sessionStorage.setItem(key, seed);
    return (
      await api(z.object({ token: z.string().length(64) }), '', '/demo/login', {
        method: 'POST',
        body: JSON.stringify({ seed, role }),
      })
    ).token;
  },
});
