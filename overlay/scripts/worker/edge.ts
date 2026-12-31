type Bindings = { ORIGIN?: { fetch(request: Request): Promise<Response> }; DEMO_API: string; DEMO_EDGE_KEY: string; DEMO_BUILD: string; DEMO_REVISION: string };

export default {
  async fetch(request: Request, env: Bindings) {
    const { origin, pathname, search } = new URL(request.url);
    if (pathname !== '/readyz' && !pathname.startsWith('/api/')) return new Response(null, { status: 404 });
    if (request.method !== 'GET' && request.headers.get('origin') !== origin)
      return Response.json({ code: 'FORBIDDEN' }, { status: 403 });
    if (!env.ORIGIN && request.method === 'GET' && pathname === '/api/setup/status')
      return Response.json({
        initialized: true,
        requires_setup: false,
        is_production: false,
        has_admin_secret: false,
      });
    if (!env.ORIGIN && request.method === 'GET' && pathname === '/api/oidc/status')
      return Response.json({ enabled: false, linked: false });
    if (!env.DEMO_EDGE_KEY || (!env.ORIGIN && !/^https:\/\/accthub-demo-[a-z0-9-]+\.up\.railway\.app$|^http:\/\/127\.0\.0\.1:\d+$/.test(env.DEMO_API)))
      return new Response(null, { status: 503 });
    const headers = new Headers({ 'x-demo-key': env.DEMO_EDGE_KEY, 'x-demo-origin': origin });
    for (const key of ['authorization','content-type','origin','x-store-context','x-visit','x-visit-source','accept-language','idempotency-key']) {
      const value = request.headers.get(key);
      if (value) headers.set(key, value);
    }
    const unavailable = () => Response.json({ code: 'UNAVAILABLE' }, { status: 503, headers: { 'cache-control': 'no-store' } });
    try {
      // 转发固定长度的小型 JSON，避免转为分块传输后丢失后端的长度校验依据。
      const length = Number(request.headers.get('content-length') ?? Infinity);
      if (request.body && (!Number.isSafeInteger(length) || length < 0 || length > 12288))
        return Response.json({ code: 'INVALID' }, { status: 400 });
      const body = request.body ? await request.arrayBuffer() : null;
      if (body && body.byteLength !== length) return Response.json({ code: 'INVALID' }, { status: 400 });
      const target = env.ORIGIN ? 'http://web:8080' : env.DEMO_API;
      const upstream = new Request(target + pathname + search, {
        method: request.method, headers, body, redirect: 'manual',
      });
      const response = env.ORIGIN ? await env.ORIGIN.fetch(upstream) : await fetch(upstream);
      if (response.status >= 300 && response.status < 400) return unavailable();
      if (pathname === '/readyz') {
        const status = await response.json();
        if (!response.ok || status.revision !== env.DEMO_REVISION || status.build !== env.DEMO_BUILD) return unavailable();
        return Response.json(status,{ headers: { 'cache-control':'no-store' } });
      }
      if (response.status >= 500 && !response.headers.get('content-type')?.includes('json')) return unavailable();
      const result = new Response(response.body,response);
      result.headers.set('cache-control','no-store');
      result.headers.delete('set-cookie');
      return result;
    } catch {
      return unavailable();
    }
  },
};
