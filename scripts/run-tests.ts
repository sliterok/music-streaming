/**
 * Runs each `tests/*.test.ts` file in its own Bun OS process.
 *
 * `bun test --isolate` reuses a single OS process and tears down the JS/N-API
 * environment between files, which segfaults on Linux with native C++ addons
 * that retain process-global N-API state (`node-datachannel`, `utp-native`).
 * Separate processes give true isolation for both WebTorrent and libdatachannel.
 */
import fs from "node:fs";
import path from "node:path";

const extraArgs = process.argv.slice(2);
const bunBin = process.execPath;

if (extraArgs.length > 0) {
	const result = Bun.spawnSync([bunBin, "test", ...extraArgs], {
		stdio: ["inherit", "inherit", "inherit"],
	});
	process.exit(result.exitCode ?? 1);
}

const testsDir = path.resolve("tests");
const files = fs
	.readdirSync(testsDir)
	.filter((name) => name.endsWith(".test.ts"))
	.sort()
	.map((name) => path.join("tests", name));

const failed: string[] = [];
const startedAt = Date.now();

for (const file of files) {
	const result = Bun.spawnSync([bunBin, "test", file], {
		stdio: ["inherit", "inherit", "inherit"],
	});
	if (result.exitCode !== 0) {
		failed.push(`${file} (exit ${result.exitCode ?? "signal"})`);
	}
}

const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(2);
if (failed.length > 0) {
	console.error(`\nFailed test files (${failed.length}/${files.length}) in ${elapsedSec}s:`);
	for (const entry of failed) console.error(`  - ${entry}`);
	process.exit(1);
}

console.log(`\nAll ${files.length} test files passed in ${elapsedSec}s.`);
