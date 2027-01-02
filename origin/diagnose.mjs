import { get } from 'node:https';

const site = process.argv[2];
if (!['preview', 'public'].includes(site)) throw new Error('请选择 preview 或 public');
const origin = 'https://accthub-demo' + (site === 'preview' ? '-rc' : '') + '.gxszone.workers.dev';

// 只请求固定站点，不使用全局代理、不复用连接、不跟随重定向。
function sample(path) {
  return new Promise((resolve) => {
    const start = performance.now();
    const times = {};
    let phase = 'DNS';
    const mark = (next) => {
      times[phase] = Math.round(performance.now() - start);
      phase = next;
    };
    let finished = false;
    function finish(result) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve({
        path,
        phase,
        elapsedMs: Math.round(performance.now() - start),
        cumulativeMs: times,
        ...result,
      });
    }
    const req = get(origin + path, { agent: false, headers: { 'Accept-Encoding': 'gzip, br' } }, (res) => {
      mark('download');
      let bytes = 0;
      res.on('data', (chunk) => {
        bytes += chunk.length;
      });
      res.on('error', (e) => finish({ error: e.code || 'RESPONSE' }));
      res.on('end', () => {
        mark('complete');
        finish({ status: res.statusCode, bytes, cache: res.headers['x-accthub-cache'] });
      });
    });
    const timer = setTimeout(() => {
      finish({ error: 'TIMEOUT' });
      req.destroy();
    }, 10000);
    req.on('socket', (socket) => {
      socket.on('lookup', (error) => {
        if (!error && phase === 'DNS') mark('TCP');
      });
      socket.once('connect', () => mark('TLS'));
      socket.once('secureConnect', () => mark('headers'));
    });
    req.on('error', (e) => finish({ error: e.code || 'REQUEST' }));
  });
}

for (const path of ['/', '/readyz', '/']) {
  const result = await sample(path);
  console.log(JSON.stringify({ site, ...result }));
  if (result.status !== 200) process.exitCode = 1;
}
