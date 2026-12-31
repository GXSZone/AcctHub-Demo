import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const service = process.env.DEMO_VPC_SERVICE;
if (!service || !/^[a-f0-9-]{32,36}$/i.test(service)) throw new Error('缺少私有服务标识');
const build = execFileSync('git', ['rev-parse','HEAD'], {encoding:'utf8'}).trim();
const source = readFileSync('.build/.source-revision','utf8').trim();
if (![source,build].every(s => /^[a-f0-9]{40}$/.test(s))) throw new Error('版本无效');
const config = JSON.parse(readFileSync('.build/wrangler.jsonc','utf8'));
delete config.assets;
config.name = 'accthub-demo-rc';
config.main = 'scripts/worker/private-origin.ts';
config.vpc_services = [{binding: 'ORIGIN', service_id: service}];
config.vars = {DEMO_REVISION: source, DEMO_BUILD: build};
writeFileSync('.build/origin-worker.json', JSON.stringify(config,null,2));
