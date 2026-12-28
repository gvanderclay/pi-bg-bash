// node scripts/benchmark-logs.mjs
// Compare successive bash_output pages from identical synthetic logs as plain
// files and indexed gzip. Time reads separately from compression. No time limit
// in CI.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { gzipLog } from "../src/logs.ts";
import { readOutput } from "../src/output.ts";
import { makeTask } from "../src/registry.ts";

const mib = Buffer.from(
	Array.from({ length: 8192 }, (_, i) => {
		const job = String(i).padStart(5, "0");
		const line = `2026-12-12T10:05:00.405Z info   task-${job} status=passed  check=test/${(i * 97) % 4531}  output written to tmp/test-${i % 1000}.txt`;
		return `${line.padEnd(127)}\n`;
	}).join(""),
);
assert.equal(mib.length, 1024 * 1024);

function median(samples) {
	return samples.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)];
}

// Run each format in its own batch. Interleaving pages can charge one format
// for garbage collection from another.
function readPages(source, count, samples) {
	const task = { ...source, readPosition: 0 };
	const pages = [];
	for (let n = -3; n < count; n++) {
		const start = performance.now();
		const result = readOutput(task, {});
		const elapsed = performance.now() - start;
		if (n >= 0) samples.push(elapsed);
		assert.ok(result.data.output.length > 0);
		pages.push({ result, cursor: task.readPosition });
	}
	return pages;
}

async function benchmark(dir, size) {
	const logPath = join(dir, `${size}.log`);
	const task = makeTask(
		{ id: "bg-1", logPath, nonce: "0123456789abcdef" },
		{ command: "benchmark", cwd: dir, ownerSessionId: "bench", group: { pid: 0, empty: true }, startedAt: 0 },
	);
	for (let i = 0; i < size; i++) appendFileSync(logPath, mib);
	appendFileSync(logPath, `\n__PI_BG_EXIT__:${task.nonce}:0\n`);
	// Both readers use the same marker and the same page selection code.
	const expected = readOutput(task, {});
	task.readPosition = 0;
	const plainSize = statSync(logPath).size;
	const pages = size === 1 ? 15 : 31;
	const plain = [];
	const plainPages = readPages(task, pages, plain);
	assert.deepEqual(plainPages[0].result, expected);
	const start = performance.now();
	await gzipLog(task);
	const finished = performance.now();
	assert.ok(task.gzipIndex);
	const indexed = [];
	const indexedPages = readPages(task, pages, indexed);
	assert.deepEqual(indexedPages, plainPages);
	assert.deepEqual(readPages(task, pages, indexed), plainPages);
	const archiveSize = statSync(task.logPath).size;
	return {
		MiB: size,
		"timed pages per format": plain.length,
		"plain ms/page": median(plain).toFixed(3),
		"indexed ms/page": median(indexed).toFixed(3),
		"gzip cost": `${(median(indexed) / median(plain)).toFixed(2)}x`,
		"archive size": `${(archiveSize / (1024 * 1024)).toFixed(2)} MiB`,
		"compression ratio": `${(plainSize / archiveSize).toFixed(1)}x`,
		"gzip write ms": Math.round(finished - start),
	};
}

const dir = mkdtempSync(join(tmpdir(), "pi-bg-benchmark-"));
try {
	console.log(process.version, process.platform, process.arch, "median sequential page times");
	const rows = [];
	for (const size of [1, 16, 96]) rows.push(await benchmark(dir, size));
	console.table(rows);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
