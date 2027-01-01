import { start as serve } from './server.ts';

export const start = (url, key, revision = __SOURCE__, build = __BUILD__, port = 0) =>
  serve(url, key, revision, build, port, __SCHEMA__);
if (import.meta.main) {
  const { DEMO_DATABASE_URL, DEMO_EDGE_KEY, PORT } = process.env;
  if (!DEMO_DATABASE_URL || !DEMO_EDGE_KEY || !Number(PORT)) throw new Error('未配置演示服务');
  const { close } = start(DEMO_DATABASE_URL, DEMO_EDGE_KEY, __SOURCE__, __BUILD__, Number(PORT));
  process.once('SIGTERM', close);
  process.once('SIGINT', close);
}
