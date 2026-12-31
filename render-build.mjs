import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 仅获取经过验证的公开内核，避免下一次构建自动引入未验收的变更。
const revision = '9a5978385d0316adb79e8d19a7a7bdde3637d6fd';
const source = mkdtempSync(join(tmpdir(), 'accthub-source-'));
function run(command, ...args) {
  execFileSync(command, args, { stdio: 'inherit' });
}
try {
  run('git', 'init', '-q', source);
  run('git', '-C', source, 'fetch', '--depth=1', 'https://github.com/GXSZone/AcctHub.git', revision);
  run('git', '-C', source, 'update-ref', 'HEAD', revision);
  process.env.SOURCE_SHA = revision;
  run(process.execPath, 'prepare.mjs', source);
} finally {
  rmSync(source, { recursive: true, force: true });
}
run('pnpm', 'install', '--frozen-lockfile', '--ignore-scripts');
run('pnpm', '--dir', '.build', 'install', '--prod', '--frozen-lockfile', '--ignore-scripts');
await import('./bundle.mjs');
