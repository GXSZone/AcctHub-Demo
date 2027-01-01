import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { platformDatabase, tenantDatabase, withTenant } from '../../packages/database/scope.ts';
import { claimAutomaticRefunds } from '../../packages/finance/refund-routing.ts';
import {
  channelReturn,
  checkChannel,
  recoverChannelReturns,
  type Source,
} from '../../packages/returns/channels.ts';
import { recoverPartialRefunds } from '../../packages/returns/partial.ts';
import { Conflict } from '../../packages/store/index.ts';
import { receive, registerReceipt } from '../../packages/store/tenders.ts';

type Actor = { tenant: string; buyer: string };
// 创建收银台时即登记渠道，点击付款只提交已存在的收据；取消和迟到款都走内核。
export async function openReceipt(tx: Db, { tenant, buyer }: Actor, id: string, cents: string) {
  const [existing] =
    await tx.execute(sql`select 1 from alipay_topups where tenant=${tenant} and buyer=${buyer}
 and request_id=${id} and cents=${cents} and app_id='sandbox'`);
  if (existing) return;
  await registerReceipt(tx, { tenant, buyer }, id, async (receipt) =>
    receipt.execute(sql`insert into alipay_topups(tenant,buyer,request_id,merchant,app_id,seller_id,cents,state,qr)
  values(${tenant},${buyer},${id},${tenant},'sandbox',${tenant},${cents},'pending',${id})
  on conflict(tenant,buyer,request_id) do nothing`)
  );
}
export async function payReceipt(tx: Db, tenant: string, buyer: string, id: string, cents: string) {
  const [row] = await tx.execute<{
    id: string;
    tenant: string;
    buyer: string;
    request_id: string;
    cents: string;
  }>(sql`
   update alipay_topups set state='paid',trade_no=${id},paid_at=clock_timestamp()
   where tenant=${tenant} and buyer=${buyer} and request_id=${id} and cents=${cents} and app_id='sandbox' and state='pending'
   returning id,tenant,buyer,request_id,cents::text`);
  if (!row) throw new Conflict('ORDER_FINAL');
  await receive(tx, 'alipay', row);
}

export function sandboxChannel(root: Db, tenant: string): Source {
  const db = tenantDatabase(root);
  return {
    tenant,
    provider: 'alipay',
    merchant: tenant,
    platform: 'sandbox',
    payee: tenant,
    partialRefunds: true,
    send: (row) =>
      withTenant(tenant, () =>
        db.execute(sql`
    insert into demo_receipts(tenant,request,topup,cents) values(${tenant},${row.request_no},${row.topup},${row.cents}) on conflict do nothing`)
      ),
    query: async (row) =>
      withTenant(tenant, async () => {
        const [paid] =
          await db.execute(sql`select 1 from demo_receipts where tenant=${tenant} and request=${row.request_no}
     and topup=${row.topup} and cents=${row.cents}`);
        return paid ? { state: 'succeeded' as const, receipt: row.request_no } : null;
      }),
  };
}

// 与自托管入口领取相同的审批队列。渠道替身只生成回执，前台请求不得推进退款状态。
export async function recoverSandboxRefunds(root: Db) {
  const all = platformDatabase(root),
    scoped = tenantDatabase(root);
  for (const row of await claimAutomaticRefunds(all)) {
    if (row.provider !== 'alipay') throw new Error('体验收据渠道未登记');
    await withTenant(row.tenant, async () => {
      const source = sandboxChannel(root, row.tenant);
      const state = await channelReturn(
        scoped,
        [source],
        { tenant: row.tenant, buyer: row.buyer },
        row.receipt,
        '按照店铺退款策略原路退回'
      );
      if (state === 'unknown') await checkChannel(scoped, source, row.receipt);
    });
  }
  // 已经批准的申请不再依赖当前的店铺策略或审批人状态。未知结果沿原渠道编号复核。
  const waiting = await all.execute<{ tenant: string }>(sql`select tenant from channel_returns
  where resolved_at is null and next_check<=clock_timestamp() order by next_check,topup limit 8`);
  const sources = (rows: { tenant: string }[]) =>
    [...new Set(rows.map((p) => p.tenant))].map((tenant) => sandboxChannel(root, tenant));
  if (waiting.length) await recoverChannelReturns(all, sources(waiting));
  const partial = await all.execute<{
    tenant: string;
  }>(sql`select tenant from partial_refunds where state='pending'
  and next_check<=clock_timestamp() order by next_check,id limit 8`);
  if (partial.length) await recoverPartialRefunds(all, [], sources(partial));
}
