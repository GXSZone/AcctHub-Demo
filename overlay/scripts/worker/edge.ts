type Bindings = {
  ORIGIN?: { fetch(request: Request): Promise<Response> };
  LOCAL_API?: string;
  ORIGIN_ALIAS?: string;
  DEMO_EDGE_KEY: string;
  DEMO_BUILD: string;
  DEMO_REVISION: string;
};

export function upstreamHost(alias?: string) {
  if (!alias || !/^accthub-[a-z0-9-]{1,40}$/.test(alias)) throw new Error('缺少受控回源主机名');
  return 'http://' + alias + ':8080';
}
export default {
  async fetch(request: Request, env: Bindings) {
    const { origin, pathname, search } = new URL(request.url);
    if (pathname !== '/readyz' && !pathname.startsWith('/api/')) return new Response(null, { status: 404 });
    if (request.method !== 'GET' && request.headers.get('origin') !== origin)
      return Response.json({ code: 'FORBIDDEN' }, { status: 403 });
    if (!env.DEMO_EDGE_KEY || (!env.ORIGIN && !/^http:\/\/127\.0\.0\.1:\d+$/.test(env.LOCAL_API ?? '')))
      return new Response(null, { status: 503 });
    const headers = new Headers({ 'x-demo-key': env.DEMO_EDGE_KEY, 'x-demo-origin': origin });
    for (const key of [
      'authorization',
      'content-type',
      'origin',
      'x-store-context',
      'x-visit',
      'x-visit-source',
      'accept-language',
      'idempotency-key',
    ]) {
      const value = request.headers.get(key);
      if (value) headers.set(key, value);
    }
    const unavailable = () =>
      Response.json({ code: 'UNAVAILABLE' }, { status: 503, headers: { 'cache-control': 'no-store' } });
    try {
      // 转发固定长度的小型 JSON，避免转为分块传输后丢失后端的长度校验依据。
      const length = Number(request.headers.get('content-length') ?? Infinity);
      if (request.body && (!Number.isSafeInteger(length) || length < 0 || length > 12288))
        return Response.json({ code: 'INVALID' }, { status: 400 });
      const body = request.body ? await request.arrayBuffer() : null;
      if (body && body.byteLength !== length) return Response.json({ code: 'INVALID' }, { status: 400 });
      const target = env.ORIGIN ? upstreamHost(env.ORIGIN_ALIAS) : env.LOCAL_API;
      const upstream = new Request(String(target) + pathname + search, {
        method: request.method,
        headers,
        body,
        redirect: 'manual',
      });
      const response = env.ORIGIN ? await env.ORIGIN.fetch(upstream) : await fetch(upstream);
      if (response.status >= 300 && response.status < 400) return unavailable();
      if (pathname === '/readyz') {
        const status = await response.json();
        if (
          !response.ok ||
          status.ready !== true ||
          status.revision !== env.DEMO_REVISION ||
          status.build !== env.DEMO_BUILD
        )
          return unavailable();
        return Response.json(status, { headers: { 'cache-control': 'no-store' } });
      }
      if (response.status >= 500 && !response.headers.get('content-type')?.includes('json'))
        return unavailable();
      const result = new Response(response.body, response);
      result.headers.set('cache-control', 'no-store');
      result.headers.delete('set-cookie');
      return result;
    } catch {
      return unavailable();
    }
  },
};
