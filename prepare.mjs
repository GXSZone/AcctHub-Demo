import { execFileSync } from "node:child_process";
import {
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";

// 只展开提交中的文件，源目录的本地配置和未提交内容不会进入构建。
const repo = resolve(process.argv[2] ?? "../AcctHub");
const git = (...args) =>
	execFileSync("git", ["-C", repo, ...args], { encoding: "utf8" }).trim();
const revision = git("rev-parse", "HEAD");
assert.match(revision, /^[0-9a-f]{40}$/);
assert.equal(
	JSON.parse(git("show", revision + ":package.json")).name,
	"accthub",
);
if (process.env.SOURCE_SHA) assert.equal(revision, process.env.SOURCE_SHA);
const dir = resolve(".build");
const marker = resolve(dir, ".source-revision");
if (existsSync(dir)) {
	assert.match(readFileSync(marker, "utf8"), /^[0-9a-f]{40}$/);
	rmSync(dir, { recursive: true });
}
mkdirSync(dir);
writeFileSync(marker, revision);
git(
	"archive",
	"--format=tar",
	"--output=" + resolve(dir, "source.tar"),
	revision,
);
execFileSync("tar", ["-xf", "source.tar"], { cwd: dir });
rmSync(resolve(dir, "source.tar"));
execFileSync(
	"git",
	["apply", "--whitespace=nowarn", "--directory=.build", "extension.patch"],
	{ stdio: "inherit" },
);
cpSync("overlay", dir, { recursive: true, force: false, errorOnExist: true });
console.log("已装配官方体验站", revision);
