import { readFileSync } from 'node:fs';
import { start } from './server.ts';
const { DEMO_DATABASE_URL, DEMO_EDGE_KEY, RENDER_GIT_COMMIT, PORT } = process.env;
if (!DEMO_DATABASE_URL || !DEMO_EDGE_KEY || !RENDER_GIT_COMMIT || !Number(PORT)) throw new Error('未配置演示服务');
const { close } = start(DEMO_DATABASE_URL, DEMO_EDGE_KEY, readFileSync('.source-revision','utf8'), RENDER_GIT_COMMIT, Number(PORT));
process.once('SIGTERM', close);
