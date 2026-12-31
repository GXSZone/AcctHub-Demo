import { start } from './server.ts';
export { start };
if (import.meta.main) {
  const { DEMO_DATABASE_URL, DEMO_EDGE_KEY, PORT } = process.env;
  if (!DEMO_DATABASE_URL || !DEMO_EDGE_KEY || !Number(PORT)) throw new Error('未配置演示服务');
  const { close } = start(DEMO_DATABASE_URL, DEMO_EDGE_KEY, __SOURCE__, __BUILD__, Number(PORT));
  process.once('SIGTERM', close);
}
