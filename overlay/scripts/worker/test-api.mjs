import { once } from 'node:events';
import { start } from '../../node/api.mjs';

// 独立进程运行交付包，使用临时 PostgreSQL。父进程断开时立即释放端口。
const { server, close } = start(
  process.env.DEMO_DATABASE_URL,
  process.env.DEMO_EDGE_KEY,
  process.env.DEMO_REVISION,
  'test',
  0
);
process.once('disconnect', async () => {
  await close();
  const peak = Math.ceil((process.resourceUsage().maxRSS * 1024) / 1e6);
  console.log('独立 API 峰值 MB', peak);
  if (peak >= 512) process.exitCode = 1;
});
await once(server, 'listening');
process.send(server.address().port);
