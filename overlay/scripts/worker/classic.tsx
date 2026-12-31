import { z } from 'zod';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import type { ComponentProps } from 'react';
import { installHost, type HostedCheckout } from '../../apps/web/classic/src/host';
import { AuthDemoShortcuts } from '../../apps/web/classic/src/components/AuthDemoShortcuts';
import { DemoCashierModal } from '../../apps/web/classic/src/components/DemoCashierModal';
import { session } from '../../apps/web/classic/src/api/orders.api';
import { toast } from '../../apps/web/classic/src/lib/toast';
import { useCommonModalsI18n } from '../../apps/web/classic/src/i18n/namespaces/common-modals';
import { api, installRequestHeaders } from '../../apps/web/shop';
import { Banner } from './site/Banner';
import { getAuthToken, getCurrentHostScope, setAuthToken } from '../../apps/web/classic/src/api/http';
import { directory } from '../../apps/web/classic/src/api/platform';
import { queryClient } from '../../apps/web/classic/src/app/query-client';
import { queryKeys } from '../../apps/web/classic/src/queries/query-keys';
import { products } from './products';
import { enter, initialCatalog, scenarioContext } from './site/scenario';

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

installRequestHeaders((path) => ({ 'X-Store-Context': scenarioContext(path) }));
const post = (data: object) => ({ method: 'POST', body: JSON.stringify(data) });
const methods = [
  { id: 'demo_instant', name: '模拟支付', description: '', enabled: 1 },
  { id: 'alipay_demo', name: 'Alipay · Demo', description: '', enabled: 1 },
  { id: 'wechat_demo', name: 'WeChat · Demo', description: '', enabled: 1 },
  { id: 'stripe_demo', name: 'Stripe · Demo', description: '', enabled: 1 },
  { id: 'usdt_demo', name: 'USDT · Demo', description: '', enabled: 1 },
] as const;
const info = z.object({ method: z.string(), title: z.string() });
const key = (id: string) => 'accthub.demo.tender.' + id;
function Cashier({ intent, token, refresh, close }: ComponentProps<HostedCheckout['Cashier']>) {
  const client = useQueryClient();
  const m = useCommonModalsI18n();
  const id = z.uuid().parse(intent.intent_no);
  const pay = useMutation({
    mutationFn: async () => {
      await api(z.object({ ok: z.literal(true) }), token ?? session(), '/demo/pay/' + id, post({}));
      await refresh();
    },
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ['payment'] });
      void client.invalidateQueries({ queryKey: ['account'] });
    },
    onError: () => toast.error(m.cshCheckErr, { alertRole: false }),
  });
  let item;
  try {
    item = info.parse(JSON.parse(sessionStorage.getItem(key(id)) ?? 'null'));
  } catch {
    item = { method: 'demo_instant', title: intent.biz_ref ?? id };
  }
  return (
    <DemoCashierModal
      method={item.method}
      productTitle={item.title}
      amount={intent.amount_cny}
      expiresAt={intent.expires_at}
      submitting={pay.isPending}
      open
      onCancel={close}
      onConfirmPay={() => {
        if (!pay.isPending) pay.mutate();
      }}
    />
  );
}
const history = z.object({ paid: z.array(z.string()) });
const providers = ['Stripe', 'Alipay', 'Epay', 'USDT'] as const;
installHost({
  initialProducts(category) {
    if (location.pathname !== '/' || !initialCatalog()) return;
    const { items } = directory(products, 'AcctHub', '');
    return category === 'all' ? items : items.filter((item) => item.is_featured);
  },
  Banner,
  orderCode: async (request) => {
    const { inbox } = await api(z.object({ inbox: z.string().length(24) }), '', '/guest/mailbox', post(request));
    return inbox;
  },
  Login: ({ signIn }) => <AuthDemoShortcuts onQuickFill={(role) => signIn(() => enter(role))} />,
  branchSession: (token) =>
    api(z.object({ token: z.string().length(64), slug: z.string() }), token, '/demo/branch', post({})),
  checkout: {
    methods: [...methods],
    collectorMethods: ['alipay_demo'],
    Cashier,
    // 资格按展示渠道判断，演示收款仅使用隔离环境的统一回执。
    protocol(name) {
      if (name === 'wechat_demo') return 'epay';
      if (name === 'stripe_demo') return 'stripe';
      if (name === 'usdt_demo') return 'usdt';
      return 'alipay';
    },
    channel(name) {
      if (!methods.some((x) => x.id === name)) throw new Error('INVALID');
      return 'alipay';
    },
    prepare(id, method, title) {
      if (method)
        try {
          sessionStorage.setItem(key(id), JSON.stringify({ method, title }));
        } catch {
          /* 存储不可用时仍按付款单确认。 */
        }
    },
  },
  topup: {
    amount: 20,
    async history(token, signal) {
      const { paid } = await api(history, token, '/demo/cashier', { signal });
      return {
        methods: providers.filter((p) => !paid.includes(p)),
        items: providers
          .filter((p) => paid.includes(p))
          .map((method) => ({ id: method, method, cents: '2000', state: 'paid' as const })),
        unavailable: [],
      };
    },
    async submit(token, { method, cents }) {
      if (cents !== '2000') throw new Error('INVALID');
      const { paid } = await api(history, token, '/demo/cashier', post({ provider: method }));
      if (!paid.includes(method)) throw new Error('CONFLICT');
      return { id: method, method, cents, state: 'paid' };
    },
  },
});

// 新场景从与建店事务相同的公开商品模板起步。数据立即过期，让正常目录查询更新库存和策略。
const initialToken = getAuthToken();
if (location.pathname === '/' && !initialToken && initialCatalog()) {
  const { bootstrap } = directory(products, 'AcctHub', '演示商城 · 仅供体验，请勿提交真实资料或资金。每日 UTC 00:00 重置。');
  const stale = { updatedAt: 1 };
  queryClient.setQueryData(queryKeys.bootstrap(getCurrentHostScope()), bootstrap, stale);
}

// 刷新后若旧会话已被明确拒绝，回到同一场景的游客目录。网络故障不能退出账号。
if (initialToken) {
  const stop = queryClient.getQueryCache().subscribe(({ query }) => {
    if (query.queryKey[0] !== 'storefront' || query.state.error?.message !== 'UNAUTHORIZED') return;
    stop();
    if (getAuthToken() !== initialToken) return;
    setAuthToken(null);
    void queryClient.invalidateQueries({ queryKey: ['storefront'] });
  });
}
