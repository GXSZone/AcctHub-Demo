import { serve } from '@hono/node-server';
import { timingSafeEqual } from 'node:crypto';
import demo, { database } from './index.ts';

export function start(url: string, key: string, revision: string, build: string, port: number) {
  if (!/^[a-f0-9]{64}$/.test(key)) throw new Error('请配置入口凭据');
  const pool = database(url);
  const env = { pool, DEMO_REVISION: revision, DEMO_BUILD: build };
  const tasks = new Set<Promise<void>>();
  const server = serve({
    port, hostname: port ? '0.0.0.0' : '127.0.0.1',
    async fetch(req) {
      const { pathname, search } = new URL(req.url);
      if (pathname === '/readyz' && req.method === 'GET') return demo.fetch(req, env);
      const supplied = Buffer.from(req.headers.get('x-demo-key') ?? '');
      const origin = req.headers.get('x-demo-origin') ?? '';
      const valid = port ? /^https:\/\/accthub-demo(-rc)?\.gxszone\.workers\.dev$/ : /^http:\/\/127\.0\.0\.1:\d+$/;
      if (supplied.length !== 64 || !timingSafeEqual(supplied, Buffer.from(key)) || !valid.test(origin) || !pathname.startsWith('/api/'))
        return new Response(null, { status: 403 });
      const headers = new Headers(req.headers);
      for (const name of ['host','x-demo-key','x-demo-origin','x-forwarded-host']) headers.delete(name);
      const request = new Request(origin + pathname + search, {
        method: req.method, headers, body: req.body, duplex: 'half',
      } as RequestInit);
      return demo.fetch(request, env, {
        waitUntil(task) {
          tasks.add(task);
          void task.finally(() => tasks.delete(task));
        },
      });
    },
  });
  async function close() {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await Promise.allSettled(tasks);
    await pool.end({ timeout: 5 });
  }
  return { server, close };
}
