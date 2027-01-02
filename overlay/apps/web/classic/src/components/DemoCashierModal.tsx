import { labels } from './labels';
/**
 * 本地演示收银台扫码弹窗（基于原生 Top-Layer <dialog> 焦点陷阱与 Escape 键盘无障碍支持）
 */

import { Loader2, QrCode, ShieldAlert, X } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';
import { useDisplayCurrency } from '../lib/currency';
import { useCommonModalsI18n } from '../i18n/namespaces/common-modals';
import { attachDialogLightDismissFallback, closeDialogSmoothly, openDialogModal } from '../lib/uiHelpers';

const messages = {
  'zh-CN': [
    '模拟付款',
    '仅供演示，请勿扫码付款或转账。',
    '模拟失败',
    '模拟超时',
    '付款失败，未扣款',
    '支付已超时，未扣款',
    '重新支付',
    '确认模拟付款',
    '模拟链上确认中…',
    '模拟收银台，无需填写银行卡信息。',
  ],
  'zh-TW': [
    '模擬付款',
    '僅供展示，請勿掃碼付款或轉帳。',
    '模擬失敗',
    '模擬逾時',
    '付款失敗，未扣款',
    '付款逾時，未扣款',
    '重新付款',
    '確認模擬付款',
    '模擬鏈上確認中…',
    '模擬收銀台，無需填寫銀行卡資訊。',
  ],
  en: [
    'Simulated checkout',
    'Demo only. Do not pay or transfer funds.',
    'Simulate failure',
    'Simulate timeout',
    'Payment failed. No charge.',
    'Expired. No charge.',
    'Try again',
    'Confirm simulated payment',
    'Simulating network confirmations…',
    'Test checkout. No card details required.',
  ],
  ja: [
    '模擬決済',
    'デモ専用です。送金しないでください。',
    '失敗を試す',
    '期限切れを試す',
    '決済失敗。請求なし。',
    '期限切れ。請求なし。',
    '再試行',
    '模擬決済を確定',
    '承認をシミュレート中…',
    'カード情報は不要です。',
  ],
  ko: [
    '모의 결제',
    '데모 전용입니다. 송금하지 마세요.',
    '실패 테스트',
    '시간 초과 테스트',
    '실패했습니다. 청구 없음.',
    '시간 초과. 청구 없음.',
    '다시 결제',
    '모의 결제 확인',
    '네트워크 확인 중…',
    '카드 정보가 필요하지 않습니다.',
  ],
};
interface DemoCashierModalProps {
  method: string;
  open: boolean;
  amount: number;
  productTitle: string;
  expiresAt: string;
  submitting: boolean;
  onCancel: () => void;
  onConfirmPay: () => void;
}

export function DemoCashierModal({
  method,
  open,
  amount,
  productTitle,
  expiresAt,
  submitting,
  onCancel,
  onConfirmPay,
}: DemoCashierModalProps) {
  const m = useCommonModalsI18n();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const submittingRef = useRef(submitting);

  const { locale } = useI18n();
  const { formatMoneyFixed } = useDisplayCurrency();
  const t = messages[locale];
  const channel = method === 'demo_instant' ? 'Alipay' : method.split('_')[0];
  const stripe = channel === 'stripe';
  const retryRef = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<'ready' | 'failed' | 'expired' | 'network'>('ready');
  useEffect(() => {
    if (open && (state === 'failed' || state === 'expired')) retryRef.current?.focus({ preventScroll: true });
  }, [open, state]);
  const [attempt, retry] = useState(0);
  const deadline = useRef(Date.parse(expiresAt));
  const quantity = 1;
  const confirmPay = useRef(onConfirmPay);
  confirmPay.current = onConfirmPay;
  const busy = submitting || state === 'network';
  submittingRef.current = busy;
  useEffect(() => {
    if (!open || state !== 'ready' || submitting) return;
    const timer = setTimeout(() => setState('expired'), Math.max(0, deadline.current - Date.now()));
    return () => clearTimeout(timer);
  }, [state, open, submitting]);
  useEffect(() => {
    if (state !== 'network') return;
    const timer = setTimeout(() => {
      setState('ready');
      confirmPay.current();
    }, 1500);
    return () => clearTimeout(timer);
  }, [state]);
  const [qrDataUrl, setQrDataUrl] = useState('');

  const requestClose = useCallback(() => {
    if (submittingRef.current) return;
    void closeDialogSmoothly(dialogRef.current).then(onCancel);
  }, [onCancel]);

  useEffect(() => {
    const dlg = dialogRef.current;
    if (!dlg) return;
    if (open) {
      openDialogModal(dlg);
    } else if (dlg.open && typeof dlg.close === 'function') {
      dlg.close();
    }
    return attachDialogLightDismissFallback(
      dlg,
      () => {
        if (!submittingRef.current) onCancel();
      },
      () => !submittingRef.current
    );
  }, [open, onCancel]);

  useEffect(() => {
    if (!open || stripe || state !== 'ready') {
      setQrDataUrl('');
      return;
    }
    let cancelled = false;
    const uri = JSON.stringify({ demo: true, channel, amount, quantity, attempt });
    setQrDataUrl('');
    void import('qrcode')
      .then(({ default: QRCode }) => QRCode.toDataURL(uri, { width: 210, margin: 1 }))
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl('');
      });
    return () => {
      cancelled = true;
    };
  }, [open, channel, amount, quantity, stripe, state, attempt]);

  if (!open) return null;

  return (
    <dialog
      ref={dialogRef}
      {...({ closedby: busy ? 'none' : 'any' } as Record<string, string>)}
      data-demo-cashier={method}
      aria-labelledby="demo-cashier-title"
      aria-label={m.cshDialogAria}
      className="acct-dialog"
      style={{ maxWidth: 'min(92vw, 28rem)' }}
    >
      <div className="p-6 space-y-4">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div
              className="text-[11px] font-mono-num uppercase tracking-wider"
              style={{ color: 'var(--accent)' }}
            >
              {labels[locale].demoCashierBadge}
            </div>
            <h3 id="demo-cashier-title" className="font-editorial text-xl font-semibold mt-0.5">
              {t[0]} · {channel.toUpperCase()}
            </h3>
          </div>
          <button
            type="button"
            disabled={busy}
            onClick={requestClose}
            className="w-8 h-8 rounded-full inline-flex items-center justify-center cursor-pointer shrink-0"
            style={{ backgroundColor: 'var(--bg-subtle)', color: 'var(--ink-secondary)' }}
            aria-label={m.cshCloseAria}
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        <div
          className="rounded-xl p-4 text-center space-y-1 border"
          style={{ backgroundColor: 'var(--bg-subtle)', borderColor: 'var(--border-color)' }}
        >
          <div className="text-xs truncate" style={{ color: 'var(--ink-secondary)' }}>
            {productTitle}
          </div>
          <div className="text-2xl font-bold font-mono-num" style={{ color: 'var(--accent)' }}>
            {formatMoneyFixed(amount)}
          </div>
        </div>

        {state !== 'ready' ? (
          <p role="status" className="text-center py-6">
            {state === 'network' ? t[8] : state === 'failed' ? t[4] : t[5]}
          </p>
        ) : stripe ? (
          <p className="text-sm">{t[9]}</p>
        ) : (
          <div className="flex flex-col items-center gap-2">
            <div className="p-2.5 bg-white rounded-xl border" style={{ borderColor: 'var(--border-color)' }}>
              {qrDataUrl ? (
                <img src={qrDataUrl} alt={m.cshQrAlt} className="w-44 h-44" />
              ) : (
                <div className="w-44 h-44 flex items-center justify-center" aria-hidden="true">
                  <QrCode className="w-10 h-10 opacity-40" />
                </div>
              )}
            </div>
            <div className="text-[11px]" style={{ color: 'var(--ink-muted)' }}>
              {labels[locale].demoCashierQrHint}
            </div>
          </div>
        )}

        <div
          className="rounded-xl p-3 text-[11px] leading-relaxed flex items-start gap-2"
          style={{ backgroundColor: 'var(--warning-soft)', color: 'var(--warning)' }}
        >
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" aria-hidden="true" />
          <span>{t[1]}</span>
        </div>

        {!busy && state === 'ready' && (
          <div className="flex justify-center gap-4 text-xs">
            <button
              type="button"
              data-sim="fail"
              className="underline cursor-pointer"
              onClick={() => setState('failed')}
            >
              {t[2]}
            </button>
            <button
              type="button"
              data-sim="timeout"
              className="underline cursor-pointer"
              onClick={() => setState('expired')}
            >
              {t[3]}
            </button>
          </div>
        )}
        <div className="flex gap-2.5 pt-1">
          <button
            type="button"
            disabled={busy}
            data-sim="cancel"
            onClick={requestClose}
            className="px-4 py-2.5 rounded-xl border text-xs font-medium cursor-pointer"
            style={{ borderColor: 'var(--border-color)', color: 'var(--ink-secondary)' }}
          >
            {labels[locale].demoCashierCancelBtn}
          </button>
          <button
            type="button"
            disabled={busy}
            ref={retryRef}
            data-sim={state === 'ready' ? 'pay' : 'retry'}
            onClick={() => {
              if (state !== 'ready') {
                if (Date.now() >= deadline.current) {
                  onCancel();
                  return;
                }
                retry((n) => n + 1);
                setState('ready');
                return;
              }
              if (Date.now() >= deadline.current) {
                setState('expired');
                return;
              }
              if (channel === 'usdt') setState('network');
              else onConfirmPay();
            }}
            className="flex-1 py-2.5 rounded-xl text-xs font-semibold cursor-pointer inline-flex items-center justify-center gap-1.5 disabled:opacity-55"
            style={{ backgroundColor: 'var(--accent)', color: '#FAF9F5' }}
          >
            {submitting && <Loader2 className="w-3.5 h-3.5 animate-spin" aria-hidden="true" />}
            {busy ? labels[locale].demoCashierPayingBtn : state === 'ready' ? t[7] : t[6]}
          </button>
        </div>
      </div>
    </dialog>
  );
}
