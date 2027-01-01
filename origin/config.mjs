import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

import { validate } from './manifest.mjs';
const dry = process.argv.includes('--dry-run');
const alias = dry ? 'accthub-test' : process.env.ORIGIN_ALIAS;
if (!/^accthub-[a-z0-9-]{1,40}$/.test(alias ?? '')) throw new Error('必须指定候选服务别名');
const service = dry ? '00000000-0000-0000-0000-000000000000' : process.env.DEMO_VPC_SERVICE;
if (!service || !/^[a-f0-9-]{32,36}$/i.test(service)) throw new Error('缺少私有服务标识');
const build = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const source = readFileSync('.build/.source-revision', 'utf8').trim();
if (![source, build].every((s) => /^[a-f0-9]{40}$/.test(s))) throw new Error('版本无效');
const local = JSON.parse(readFileSync('.build/candidate/revision.json', 'utf8')).local;
validate('.build/candidate', source, build, dry && local);
if (!dry) {
  if (
    existsSync('.build/.local-verification') ||
    readFileSync('.build/.overlay-revision', 'utf8').trim() !== build ||
    readFileSync('source-revision', 'utf8').trim() !== source ||
    execFileSync('git', ['status', '--porcelain'], { encoding: 'utf8' }).trim()
  )
    throw new Error('禁止从未确认的演示提交发布');
  // 入口由 Wrangler 另行打包，需与主机候选所属的演示提交一致。
  for (const file of ['wrangler.jsonc', 'scripts/worker/private-origin.ts', 'scripts/worker/edge.ts']) {
    if (!readFileSync('.build/' + file).equals(readFileSync('overlay/' + file)))
      throw new Error('入口与已提交源码不符 ' + file);
  }
}
const config = JSON.parse(readFileSync('.build/wrangler.jsonc', 'utf8'));
delete config.assets;
config.name = 'accthub-demo-rc';
config.main = 'scripts/worker/private-origin.ts';
config.vpc_services = [{ binding: 'ORIGIN', service_id: service }];
config.vars = { DEMO_REVISION: source, DEMO_BUILD: build, ORIGIN_ALIAS: alias };
writeFileSync(dry ? '.build/origin-dry.json' : '.build/origin-worker.json', JSON.stringify(config, null, 2));
