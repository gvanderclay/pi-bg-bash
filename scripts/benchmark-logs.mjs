// node scripts/benchmark-logs.mjs
// Compare successive bash_output pages from identical logs in the two gzip
// formats. Time reads separately from compression. No time limit in CI.
import assert from "node:assert/strict";
import { appendFileSync, createReadStream, createWriteStream, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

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

// Run each format in its own batch. Interleaving pages can charge the
// indexed reader for garbage collection from a preceding full-log decode.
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
	const plain = readOutput(task, {});
	task.readPosition = 0;
	const legacyPath = `${logPath}.legacy.gz`;
	const start = performance.now();
	await pipeline(createReadStream(logPath), createGzip(), createWriteStream(legacyPath));
	const written = performance.now();
	await gzipLog(task);
	const finished = performance.now();
	assert.ok(task.gzipIndex);
	const legacy = { ...task, logPath: legacyPath, gzipIndex: undefined };
	const pages = size === 1 ? 15 : 31;
	const old = [];
	const indexed = [];
	// Compare both orders. Every batch starts with three untimed warmup reads.
	const baseline = readPages(legacy, pages, old);
	assert.deepEqual(baseline[0].result, plain);
	assert.deepEqual(readPages(task, pages, indexed), baseline);
	assert.deepEqual(readPages(task, pages, indexed), readPages(legacy, pages, old));
	const ratio = statSync(task.logPath).size / statSync(legacyPath).size;
	return {
		MiB: size,
		"timed pages per format": old.length,
		"old ms/page": median(old).toFixed(3),
		"indexed ms/page": median(indexed).toFixed(3),
		speedup: `${(median(old) / median(indexed)).toFixed(1)}x`,
		"archive size change": `${((ratio - 1) * 100).toFixed(1)}%`,
		"old write ms": Math.round(written - start),
		"indexed write ms": Math.round(finished - written),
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
