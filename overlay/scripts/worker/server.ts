import { serve } from '@hono/node-server';
import { timingSafeEqual } from 'node:crypto';
import demo, { actorFor } from './index.ts';
import { runtime, today, type Schema } from './runtime.ts';

export function start(
  url: string,
  key: string,
  revision: string,
  build: string,
  port: number,
  schema: Schema
) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('请配置入口凭据');
  process.env.STORE_PAYMENT_FEES = JSON.stringify([
    { tenant: '*', merchant: '*', provider: 'alipay', bps: 0, version: 1 },
  ]);
  const openDay = (day: string) => ({ ...runtime(url, day, schema), pending: new Set<Promise<Response>>() });
  let current = openDay(today());
  const retiring = new Set<Promise<void>>();
  function service() {
    const day = today();
    if (current.day !== day) {
      const old = current;
      current = openDay(day);
      // 新请求立刻进入当日场景，旧请求写完回执后再释放连接池。
      const closing = Promise.allSettled(old.pending)
        .then(() => old.close())
        .catch(() => console.warn('旧场景正在结束'));
      retiring.add(closing);
      void closing.finally(() => retiring.delete(closing));
    }
    return current;
  }
  const timer = setInterval(service, 10000);
  const server = serve({
    port,
    hostname: port ? '0.0.0.0' : '127.0.0.1',
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      if (pathname === '/livez' && req.method === 'GET') return Response.json({ live: true });
      const env = service();
      if (pathname === '/readyz' && req.method === 'GET') {
        const status = await env.ready();
        return Response.json(
          {
            ...status,
            revision,
            build,
            mode: 'demo',
            runtime: 'node',
            pooled: status.ready,
            configured: status.ready,
          },
          { status: status.ready ? 200 : 503, headers: { 'cache-control': 'no-store' } }
        );
      }
      const supplied = Buffer.from(req.headers.get('x-demo-key') ?? '');
      const origin = req.headers.get('x-demo-origin') ?? '';
      const valid = port
        ? /^https:\/\/accthub-demo(-rc)?\.gxszone\.workers\.dev$/
        : /^http:\/\/127\.0\.0\.1:\d+$/;
      if (
        supplied.length !== 64 ||
        !timingSafeEqual(supplied, Buffer.from(key)) ||
        !valid.test(origin) ||
        !pathname.startsWith('/api/')
      )
        return new Response(null, { status: 403 });
      if (pathname === '/api/demo/status' && req.method === 'GET') {
        const seed = req.headers.get('x-store-context')?.slice(0, 64);
        const tenant = seed && /^[a-f0-9]{64}$/.test(seed) ? actorFor(seed, env.day) : undefined;
        const data = await env.availability(tenant).catch(() => null);
        return Response.json(data ?? { accepting: false }, {
          status: data ? 200 : 503,
          headers: { 'cache-control': 'no-store' },
        });
      }
      const headers = new Headers(req.headers);
      for (const name of ['host', 'x-demo-key', 'x-demo-origin', 'x-forwarded-host']) headers.delete(name);
      const request = new Request(origin + pathname + search, {
        method: req.method,
        headers,
        body: req.body,
        duplex: 'half',
      } as RequestInit);
      const response = demo.fetch(request, env);
      env.pending.add(response);
      try {
        return await response;
      } finally {
        env.pending.delete(response);
      }
    },
  });
  async function close() {
    clearInterval(timer);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await current.close();
    await Promise.allSettled(retiring);
  }
  return { server, close };
}
