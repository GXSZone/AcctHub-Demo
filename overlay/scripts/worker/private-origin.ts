import api from './edge.ts';

type Env = Parameters<typeof api.fetch>[1] & { ORIGIN: { fetch(request: Request): Promise<Response> } };

export default {
  async fetch(request: Request, env: Env, context: { waitUntil(task: Promise<unknown>): void }) {
    const { pathname, origin } = new URL(request.url);
    if (!env.ORIGIN) return new Response(null, { status: 503 });
    if (pathname.startsWith('/api/') || pathname === '/readyz') return api.fetch(request, env);
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });
    // 仅缓存带内容摘要的构建产物。回源不携带查询参数、身份或访客上下文。
    const immutable = /^\/assets\/[\w.-]+-[\w-]{8,}\.(js|css)$/.test(pathname);
    const cache = (caches as CacheStorage & { default: Cache }).default;
    const key = new Request(origin + pathname);
    if (immutable && request.method === 'GET') {
      const hit = await cache.match(key);
      if (hit) return hit;
    }
    const upstream = await env.ORIGIN.fetch(new Request('http://web:8080' + pathname, {
      method: request.method, redirect: 'manual',
    }));
    const response = new Response(upstream.body, upstream);
    const headers = response.headers;
    headers.delete('set-cookie');
    headers.set('X-Content-Type-Options', 'nosniff');
    headers.set('X-Robots-Tag', 'noindex');
    headers.set('Referrer-Policy', 'no-referrer');
    headers.set('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    const asset = immutable && response.status === 200 &&
      /^(application\/javascript|text\/(javascript|css))\b/.test(headers.get('content-type') ?? '');
    headers.set('cache-control', asset ? 'public, max-age=31536000, immutable' : 'no-store');
    if (asset && request.method === 'GET') context.waitUntil(cache.put(key, response.clone()));
    return response;
  },
};
