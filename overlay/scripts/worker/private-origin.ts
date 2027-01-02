import api, { upstreamHost } from './edge.ts';

type Env = Parameters<typeof api.fetch>[1] & { ORIGIN: { fetch(request: Request): Promise<Response> } };

// 只允许首帧前恢复配色与语言、预载字体和当前路由的固定脚本。装配时逐字节核对摘要。
export const pageHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'X-Robots-Tag': 'noindex',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'sha256-cF9Y3G64pqm2LX9d/j1va1+bFRCyZ+LP5RNAR2daCaI='; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob:; object-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};
const types: Record<string, RegExp> = {
  js: /^(?:application|text)\/javascript(?:;|$)/i,
  css: /^text\/css(?:;|$)/i,
  woff2: /^(?:font\/woff2|application\/font-woff2)(?:;|$)/i,
};
const immutable = 'public, max-age=31536000, immutable';

export default {
  async fetch(request: Request, env: Env, context: { waitUntil(task: Promise<unknown>): void }) {
    const { pathname, origin } = new URL(request.url);
    const unavailable = () => new Response(null, { status: 503, headers: { 'cache-control': 'no-store' } });
    if (!env.ORIGIN) return unavailable();
    if (pathname.startsWith('/api/') || pathname === '/readyz') return api.fetch(request, env);
    if (request.method !== 'GET' && request.method !== 'HEAD') return new Response(null, { status: 405 });

    // 首页仅含静态应用外壳，按两个提交分别缓存。回源永远不携带身份、场景、查询参数。
    const home =
      /^\/(?:(?:cart|orders|2fa|help|docs|agent|admin|setup|account)|(?:item|account|legal)\/[\w-]+|(?:oauth|sso)\/callback)?\/?$/.test(
        pathname
      );
    const resource = home ? '/' : pathname;
    const extension = /^\/assets\/[\w.-]+-[\w-]{8,}\.(js|css|woff2)$/.exec(pathname)?.[1];
    const cache = (caches as CacheStorage & { default: Cache }).default;
    const key =
      request.method === 'GET' && (extension || home)
        ? new Request(
            origin + resource + (home ? '?build=' + env.DEMO_BUILD + '&source=' + env.DEMO_REVISION : '')
          )
        : undefined;
    if (key) {
      const hit = await cache.match(key).catch(() => undefined);
      if (hit) {
        const cached = new Response(hit.body, hit);
        if (home) cached.headers.set('Cache-Control', 'no-store');
        cached.headers.set('X-AcctHub-Cache', 'HIT');
        return cached;
      }
    }
    let upstream: Response;
    try {
      upstream = await env.ORIGIN.fetch(
        new Request(upstreamHost(env.ORIGIN_ALIAS) + resource, {
          method: request.method,
          redirect: 'manual',
        })
      );
    } catch {
      return unavailable();
    }
    if (upstream.status >= 500 || (upstream.status >= 300 && upstream.status < 400)) return unavailable();
    const response = new Response(upstream.body, upstream);
    const headers = response.headers;
    const type = headers.get('content-type') ?? '';
    const eligible =
      upstream.status === 200 &&
      !headers.has('set-cookie') &&
      !/\b(?:private|no-store)\b/i.test(headers.get('Cache-Control') ?? '');
    const asset = eligible && extension && types[extension].test(type);
    const shell = eligible && home && /^text\/html(?:;|$)/i.test(type);
    headers.delete('set-cookie');
    headers.delete('X-AcctHub-Cache');
    for (const [k, v] of Object.entries(pageHeaders)) headers.set(k, v);
    headers.set('Cache-Control', asset ? immutable : 'no-store');
    if (key && (asset || shell)) {
      const copy = response.clone();
      if (shell) copy.headers.set('Cache-Control', 'public, max-age=600');
      context.waitUntil(cache.put(key, copy).catch(() => console.warn('静态文件暂未缓存')));
      headers.set('X-AcctHub-Cache', 'MISS');
    }
    return response;
  },
};
