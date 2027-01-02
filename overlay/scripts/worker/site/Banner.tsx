import { openConfirm } from '../../../apps/web/classic/src/components/ConfirmDialog';
import { useIsFetching, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { z } from 'zod';
import { api } from '../../../apps/web/shop';
import { getAuthToken, setAuthToken } from '../../../apps/web/classic/src/api/http';
import { leave } from '../../../apps/web/classic/src/api/platform';
import { type Branch, chooseShop, enter, resetScenario, roles, type Role } from './scenario';
import './demo.css';

function post(body: unknown) {
  return { method: 'POST', body: JSON.stringify(body) };
}
export const words: Record<string, string[]> = {
  'zh-CN': [
    '模拟账号登录',
    '买家',
    '商家管理员',
    '分销商',
    '每个标签页独立体验，切换账号可查看同一店铺。',
    '演示环境 · 可体验交易、上架与供货。请勿输入真实资料。',
    '重置演示',
    '重置后将进入全新的演示店铺，继续吗？',
    '每人 ¥50.00 模拟余额 · 每日 UTC 00:00 自动重置',
  ],
  'zh-TW': [
    '模擬帳號登入',
    '買家',
    '商家管理員',
    '分銷商',
    '每個分頁獨立體驗，切換帳號可查看同一店鋪。',
    '示範環境 · 可體驗交易、上架與供貨。請勿輸入真實資料。',
    '重設示範',
    '重設後將進入新的示範店鋪，繼續嗎？',
    '每人 ¥50.00 模擬餘額 · 每日 UTC 00:00 重設',
  ],
  en: [
    'Sign in with a demo account',
    'Buyer',
    'Store admin',
    'Reseller',
    'Each tab has its own shop. Switch accounts to see the same shop.',
    'Demo · Try purchases, listings and supply agreements. Do not enter personal data.',
    'Reset demo',
    'Start over with a new demo shop?',
    '¥50.00 test funds per account · Resets daily at 00:00 UTC',
  ],
  ja: [
    'デモアカウントでログイン',
    '購入者',
    '店舗管理者',
    '販売代理店',
    'タブごとに店舗が分かれ、同じタブで役割を切り替えられます。',
    'デモ環境 · 購入、出品、供給契約を体験できます。実際の個人情報は入力しないでください。',
    'デモをリセット',
    '新しいデモ店舗に切り替えますか？',
    '各アカウントにテスト残高 ¥50.00 · 毎日 UTC 00:00 にリセット',
  ],
  ko: [
    '데모 계정 로그인',
    '구매자',
    '매장 관리자',
    '리셀러',
    '탭마다 독립된 매장을 사용하며 같은 탭에서 계정을 전환할 수 있습니다.',
    '데모 환경 · 구매, 상품 등록과 공급 계약을 체험할 수 있습니다. 실제 개인 정보는 입력하지 마세요.',
    '데모 초기화',
    '새 데모 매장으로 전환할까요?',
    '계정당 테스트 잔액 ¥50.00 · 매일 UTC 00:00 초기화',
  ],
};
const guestName: Record<string, string> = {
  'zh-CN': '游客',
  'zh-TW': '訪客',
  en: 'Guest',
  ja: 'ゲスト',
  ko: '게스트',
};
const labels: Record<string, string[]> = {
  'zh-CN': [
    '模拟充值',
    '已到账',
    '每种渠道可体验一次，不会扣款。',
    '兑换 ¥10',
    '切换买家和分销商参加同一场双人团。',
    '重试',
  ],
  'zh-TW': [
    '模擬儲值',
    '已入帳',
    '每種管道可體驗一次，不會扣款。',
    '兌換 ¥10',
    '切換買家與分銷商參加同一場雙人團。',
    '重試',
  ],
  en: [
    'Test top-up',
    'Credited',
    'Once per channel. No real charge.',
    'Redeem ¥10',
    'Join the same group as buyer and reseller to complete it.',
    'Retry',
  ],
  ja: [
    '模擬入金',
    '入金済み',
    '各決済方法につき1回。実際の請求はありません。',
    '¥10 を引き換える',
    '購入者と販売代理店を切り替えて同じグループに参加してください。',
    '再試行',
  ],
  ko: [
    '모의 충전',
    '충전 완료',
    '결제 수단별 1회이며 실제 결제되지 않습니다.',
    '¥10 교환',
    '구매자와 리셀러로 전환해 같은 공동구매에 참여하세요.',
    '재시도',
  ],
};
const register = z.object({
  paid: z.array(z.string()),
  code: z.string().nullable(),
  branches: z.array(z.enum(['a', 'b'])),
  shops: z.object({ main: z.string(), a: z.string().nullable(), b: z.string().nullable() }),
});
const cooperation: Record<string, string> = {
  'zh-CN': '供货邀请 · 复制同一场景的店铺标识',
  'zh-TW': '供貨邀請 · 複製同一場景的店鋪識別碼',
  en: 'Supply invitations · Copy a shop ID from this demo',
  ja: '供給の招待 · このデモの店舗 ID をコピー',
  ko: '공급 초대 · 이 데모의 매장 ID 복사',
};
function Cashier({
  session,
  lang,
  openShop,
  pending,
}: {
  session: string;
  lang: string;
  openShop: (branch: Branch) => void;
  pending: boolean;
}) {
  const [title, paid, hint, redeem, group, retry] = labels[lang] ?? labels.en;
  const client = useQueryClient();
  const query = useQuery({
    queryKey: ['store', 'demo-cashier'],
    queryFn: ({ signal }) => api(register, session, '/demo/cashier', { signal }),
    retry: false,
  });
  const pay = useMutation({
    mutationFn: async (channel: string) => {
      if (channel === 'voucher')
        await api(z.object({ cents: z.string() }), session, '/redeem', post({ code: query.data?.code }));
      else await api(register, session, '/demo/cashier', post({ provider: channel }));
    },
    onSettled: async () => {
      await client.invalidateQueries({ queryKey: ['store'] });
      await client.invalidateQueries({ queryKey: ['auth', 'me'] });
    },
  });
  return (
    <section className="demo-cashier">
      {!!query.data?.branches.length && (
        <details>
          <summary>{cooperation[lang] ?? cooperation.en}</summary>
          {(['main', 'a', 'b'] as const).map((key) => {
            const slug = query.data?.shops[key];
            const captions = words[lang] ?? words.en;
            return slug ? (
              <div key={key}>
                <strong>{key === 'main' ? captions[2] : captions[3] + ' ' + key.toUpperCase()}</strong>
                <code>{slug}</code>
              </div>
            ) : null;
          })}
        </details>
      )}
      {!!query.data?.branches.length && (
        <div>
          {[...query.data.branches].sort().map((branch) => (
            <button
              key={branch}
              id={'guest-store-' + branch}
              type="button"
              disabled={pending || pay.isPending}
              onClick={() => openShop(branch)}
            >
              {guestName[lang] ?? guestName.en} · {(words[lang] ?? words.en)[3]} {branch.toUpperCase()}
            </button>
          ))}
        </div>
      )}
      <strong>{title} · ¥20</strong> {hint}
      <div>
        {['Stripe', 'Alipay', 'Epay', 'USDT'].map((channel) => {
          const done = query.data?.paid.includes(channel);
          return (
            <button
              id={`demo-${channel}`}
              type="button"
              key={channel}
              disabled={!query.data || pay.isPending || done}
              onClick={() => pay.mutate(channel)}
            >
              {channel}
              {done ? ` ✓ ${paid}` : ''}
            </button>
          );
        })}
        {query.data?.code && (
          <>
            <code>{query.data.code}</code>
            <button
              id="demo-voucher"
              type="button"
              disabled={pay.isPending}
              onClick={() => pay.mutate('voucher')}
            >
              {redeem}
            </button>
          </>
        )}
        {query.error && (
          <button type="button" onClick={() => void query.refetch()}>
            {retry}
          </button>
        )}
        {pay.error && <span role="alert">{retry}</span>}
      </div>
      <small>{group}</small>
    </section>
  );
}

const paused: Record<string, string> = {
  'zh-CN': '今日新体验名额已满，可继续浏览商品。请在 UTC 00:00 重置后试购。',
  'zh-TW': '今日新體驗名額已滿，可繼續瀏覽商品。請在 UTC 00:00 重設後試購。',
  en: 'New demo sessions are full today. Browse the catalog or try purchasing after 00:00 UTC.',
  ja: '本日の新規体験枠は満員です。閲覧は可能です。UTC 00:00 以降に再度お試しください。',
  ko: '오늘의 새 체험 한도가 찼습니다. 상품을 둘러보거나 UTC 00:00 이후 구매를 시도해 주세요.',
};
function Availability({ lang }: { lang: string }) {
  const status = useQuery({
    queryKey: ['demo', 'availability'],
    staleTime: 60000,
    retry: false,
    queryFn: ({ signal }) => api(z.object({ accepting: z.boolean() }), '', '/demo/status', { signal }),
  });
  if (status.data?.accepting === false)
    return (
      <p role="status" className="demo-banner text-sm">
        {paused[lang] ?? paused.en}
      </p>
    );
  if (status.error)
    return (
      <button className="demo-banner" type="button" onClick={() => void status.refetch()}>
        {labels[lang]?.[5] ?? labels.en[5]}
      </button>
    );
  return null;
}
export function Banner(props: { lang: string; session: string; exit: () => void }) {
  return props.session ? <SwitchAccount {...props} /> : <Availability lang={props.lang} />;
}
function SwitchAccount({ lang, session, exit }: { lang: string; session: string; exit: () => void }) {
  const w = words[lang] ?? words.en;
  // 旧身份的私有查询可能还在逐项加载。提前注销会让后续请求落到失效会话。
  const reads = useIsFetching();
  const writes = useIsMutating();
  const switchingBlocked = reads > 0 || writes > 0;
  const change = useMutation({
    mutationFn: async (role: Role | 'guest' | Branch) => {
      const guest = role === 'a' || role === 'b' || role === 'guest';
      const token = guest ? null : await enter(role);
      if (guest) chooseShop(role === 'guest' ? undefined : role);
      await leave(session).catch(() => undefined);
      if (getAuthToken() !== session) return;
      setAuthToken(token);
      location.replace(role === 'admin' ? '/admin' : role === 'agent' || role === 'agentB' ? '/agent' : '/');
    },
  });
  if (!session) return null;
  async function reset() {
    if (!(await openConfirm({ title: w[6], description: w[7], confirmLabel: w[6] }))) return;
    if (getAuthToken() !== session) return;
    resetScenario();
    exit();
    if (session)
      await api(z.object({ ok: z.boolean() }), session, '/auth/logout', { method: 'POST' }).catch(
        () => undefined
      );
  }
  return (
    <details className="demo-banner" aria-busy={switchingBlocked}>
      <summary>
        {w[0]} · {labels[lang]?.[0]} <span>⌄</span>
      </summary>
      <div className="demo-roles">
        {([...roles, 'guest'] as const).map((role, i) => (
          <button
            key={role}
            type="button"
            id={'switch-' + role}
            disabled={switchingBlocked}
            onClick={() => change.mutate(role)}
          >
            {[w[1], w[2], w[3] + ' A', w[3] + ' B', guestName[lang] ?? guestName.en][i]}
          </button>
        ))}
        {change.error && <span role="alert">{(labels[lang] ?? labels.en)[5]}</span>}
      </div>
      <span>{w[5]}</span>
      <button
        type="button"
        className="plain"
        id="demo-reset"
        disabled={switchingBlocked}
        onClick={() => void reset()}
      >
        {w[6]}
      </button>
      {session && (
        <Cashier
          key={session}
          lang={lang}
          session={session}
          openShop={change.mutate}
          pending={switchingBlocked}
        />
      )}
    </details>
  );
}
