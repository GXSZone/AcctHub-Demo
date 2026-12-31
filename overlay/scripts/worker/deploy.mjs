import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import { classicBrowser } from "./classic-browser.mjs";
import { verify } from "./verify.mjs";

const revision = readFileSync(".source-revision", "utf8");
const origin = "https://accthub-demo.gxszone.workers.dev";
if (!/^[a-f0-9]{40}$/.test(revision)) throw new Error("无效源码版本");
const passed = execFileSync(
	"gh",
	[
		"run",
		"list",
		"--repo",
		"GXSZone/AcctHub",
		"--workflow",
		"ci.yml",
		"--branch",
		"main",
		"--commit",
		revision,
		"--event",
		"push",
		"--status",
		"success",
		"--json",
		"headSha",
		"--jq",
		".[0].headSha",
	],
	{ encoding: "utf8" },
).trim();
if (passed !== revision) throw new Error("自部署源码尚未通过 CI");
const build = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (!/^[a-f0-9]{40}$/.test(build)) throw new Error("无效的体验站版本");
const api = process.env.DEMO_API;
if (!api || !/^https:\/\/accthub-demo-[a-z0-9-]+\.up\.railway\.app$/.test(api)) throw new Error('缺少演示 API 地址');
const backend = await (await fetch(api + '/readyz')).json();
if (backend.revision !== revision || backend.build !== build || backend.runtime !== 'node') throw new Error('后端版本不匹配');
const env = { ...process.env };
delete env.GH_TOKEN;
delete env.GITHUB_TOKEN;
delete env.DEMO_DATABASE_URL;
for (const name of ["accthub-demo-rc", "accthub-demo"]) {
	const target = origin.replace("accthub-demo.", `${name}.`);
	// 会话在 UTC 零点失效，避免验收跨日时错误使用上一天的店铺。
	const untilReset = 86_400_000 - (Date.now() % 86_400_000);
	if (untilReset < 300_000) {
		console.log("等待演示业务日切换后再核对主分支和发布");
		await wait(untilReset + 1000);
	}
	const head = execFileSync(
		"gh",
		["api", `repos/GXSZone/AcctHub/commits/main`, "--jq", ".sha"],
		{
			encoding: "utf8",
		},
	).trim();
	if (head !== revision) throw new Error("主分支已变化，停止发布旧提交");
	execFileSync(
		process.execPath,
		[
			"../node_modules/wrangler/bin/wrangler.js",
			"deploy",
			"--config",
			"wrangler.jsonc",
			"--name",
			name,
			"--var",
			`DEMO_REVISION:${revision}`,
			"--var",
			`DEMO_BUILD:${build}`,
			"--var", "DEMO_API:" + api,
			...(env.DEMO_SECRETS_FILE ? ["--secrets-file", env.DEMO_SECRETS_FILE] : []),
		],
		{ stdio: "inherit", env },
	);
	// 发布传播期间同一地址可能交替返回两个版本，持续就绪后才发起交易。
	let consecutive = 0;
	for (let n = 0; n < 30; n++) {
		const status = await fetch(`${target}/readyz`, {
			signal: AbortSignal.timeout(24000),
		})
			.then((r) => r.json())
			.catch(() => null);
		consecutive =
			status?.revision === revision && status.build === build && status.configured && status.pooled ? consecutive + 1 : 0;
		if (consecutive === 6) break;
		if (n === 29) throw new Error("演示版本未就绪");
		await wait(4000);
	}
	console.log("核对演示站", target, revision);
	await verify(target, revision);
	await classicBrowser(target);
}
