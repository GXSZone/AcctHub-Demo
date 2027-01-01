import { prepareBacklog } from './backlog.mjs';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { runtime, today } from './runtime.ts';

async function awaitState(app, state) {
  for (let step = 0; step < 65; step++) {
    const current = await app.ready();
    if ((current.ready ? 'ok' : current.reason) === state) return;
    await wait(200);
  }
  throw new Error('未观察到就绪状态 ' + state);
}
export async function checkRuntime(admin, uri) {
  const [schema] = await admin`select count(*)::int as count,
    encode(sha256(convert_to(string_agg(name||':'||digest,chr(10) order by name),'UTF8')),'hex') as digest from schema_versions`;
  // 使用同一临时集群的失效运行配置，探针需在连接失败时明确拒绝接单。
  const invalid = new URL(uri);
  invalid.password = 'invalid-local-config';
  const unavailable = runtime(invalid.href, today(), schema);
  try {
    assert.equal((await unavailable.ready()).reason, 'database');
  } finally {
    await unavailable.close();
  }
  const app = runtime(uri, today(), schema);
  const reserved = [];
  try {
    await awaitState(app, 'ok');
    try {
      for (let i = 0; i < 4; i++) reserved.push(await app.pool.reserve());
      const started = Date.now();
      assert.equal((await app.ready()).reason, 'database');
      assert.ok(Date.now() - started < 5000, '连接池耗尽时探针没有及时返回');
    } finally {
      for (const held of reserved) held.release();
    }
    await awaitState(app, 'ok');
  } finally {
    await app.close();
  }
  assert.equal((await app.ready()).ready, false);
  const verifyBacklog = await prepareBacklog(admin, uri);
  // 在专用体验库模拟清理任务失败，恢复原有权限后由正常循环重试。
  await admin`revoke delete on demo_views from accthub_runtime`;
  const reboot = runtime(uri, today(), schema);
  try {
    try {
      await awaitState(reboot, 'jobs');
    } finally {
      await admin`grant delete on demo_views to accthub_runtime`;
    }
    await awaitState(reboot, 'ok');
    await verifyBacklog(reboot);
  } finally {
    await reboot.close();
  }
  console.log('独立运行池饱和、任务中断和权限恢复验证通过');
}
export async function checkIdle(admin, orders) {
  assert.equal(orders.length, 2);
  for (let n = 0; n < 40; n++) {
    const rows = await admin`select order_id,state from purchase_timeline where order_id in ${admin(orders)}`;
    if (rows.length === 4) {
      for (const id of orders)
        assert.deepEqual(
          rows
            .filter((r) => r.order_id === id)
            .map((r) => r.state)
            .sort(),
          ['claimed', 'reserved']
        );
      console.log('停止页面请求后两笔订单四个事件全部落地');
      return;
    }
    await wait(250);
  }
  throw new Error('合并购买后存在未消费的事件');
}
