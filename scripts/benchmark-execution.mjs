// node scripts/benchmark-execution.mjs [alternate Pi node_modules]
// Run outside CI. No network, model credentials or user log directories.
// The completion benchmark measures requests and wake latency separately.
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { fixture, toolCall, version } from "../test/runtime.mjs";
import { FOREGROUND_BYTES, foregroundSlice, locateMarker } from "../src/logview.ts";
import { makeTask } from "../src/registry.ts";

const MiB = 1024 * 1024;
const block = Buffer.from("compile task 007 finished".padEnd(127, ".").concat("\n").repeat(8192));
assert.equal(block.length, MiB);
const round = (number) => Number(number.toFixed(3));
const percentile = (values, ratio) => values.toSorted((a, b) => a - b)[Math.floor((values.length - 1) * ratio)];

async function scan(directory, size) {
	const logPath = join(directory, `scan-${size}.log`);
	const nonce = "0123456789abcdef";
	const make = () =>
		makeTask(
			{ id: "bg-1", logPath, nonce },
			{ command: "scan", cwd: directory, ownerSessionId: "benchmark", group: { pid: 0, empty: true }, startedAt: 0 },
		);
	for (let i = 0; i < size; i++) appendFileSync(logPath, block);
	const incremental = make();
	assert.equal(locateMarker(incremental), undefined);
	appendFileSync(logPath, `\n__PI_BG_EXIT__:${nonce}:7\n`);
	const at = performance.now();
	assert.equal(locateMarker(incremental)?.code, 7);
	const warm = performance.now() - at;
	const cold = [];
	for (let n = 0; n < 5; n++) {
		const task = make();
		const start = performance.now();
		assert.equal(locateMarker(task)?.start, size * MiB);
		cold.push(performance.now() - start);
	}
	const drain = make();
	const steps = [];
	let bytes = 0;
	for (;;) {
		const start = performance.now();
		const chunk = foregroundSlice(drain, bytes);
		steps.push(performance.now() - start);
		assert.ok(chunk.data.length <= FOREGROUND_BYTES);
		bytes += chunk.data.length;
		if (!chunk.more) break;
		await yieldTurn();
	}
	assert.equal(bytes, size * MiB);
	assert.equal(drain.marker?.code, 7);
	rmSync(logPath);
	return {
		MiB: size,
		cold_median_ms: round(percentile(cold, 0.5)),
		incremental_ms: round(warm),
		chunks: steps.length,
		chunk_p99_ms: round(percentile(steps, 0.99)),
		chunk_max_ms: round(Math.max(...steps)),
	};
}

async function output(jobs, size) {
	const files = [];
	const code = `
	  const results = await Promise.all(Array.from({length:${jobs}}, async (_, n) => {
	    const r = await tools.bash({ command:"cat payload; echo END-"+n });
	    return r.truncated && r.output.endsWith("END-"+n+"\\n");
	  }));
	  text(results.filter(Boolean).length + " complete");
	`;
	const f = await fixture(
		(pi) =>
			pi.on("tool_result", (e) => {
				if (e.toolName === "bash") files.push(e.structuredContent.full_output_path);
			}),
		(n) => (n === 1 ? [toolCall("codemode", "concurrent", { code })] : []),
	);
	const payload = join(f.directory, "payload");
	writeFileSync(payload, block);
	for (let n = 1; n < size; n++) appendFileSync(payload, block);
	const delay = monitorEventLoopDelay({ resolution: 5 });
	const rss = process.memoryUsage.rss();
	let peak = rss;
	const sample = setInterval(() => {
		peak = Math.max(peak, process.memoryUsage.rss());
	}, 5);
	try {
		delay.enable();
		const start = performance.now();
		await f.session.prompt("concurrent output");
		const elapsed = performance.now() - start;
		const result = f.session.messages.find((m) => m.role === "toolResult" && m.toolCallId === "concurrent");
		assert.equal(result.isError, false, JSON.stringify(result.content).slice(0, 500));
		assert.ok(result.content.some((part) => part.text === jobs + " complete"));
		assert.equal(files.length, jobs);
		for (const file of files) assert.equal(statSync(file).size, size * MiB + 6);
		assert.equal(f.requests.length, 2);
		assert.deepEqual(f.errors, []);
		return {
			jobs,
			total_MiB: jobs * size,
			wall_ms: round(elapsed),
			MiB_per_s: round((1000 * jobs * size) / elapsed),
			start_RSS_MiB: round(rss / MiB),
			peak_RSS_MiB: round(peak / MiB),
			event_loop_p99_ms: round(delay.percentile(99) / 1e6),
			event_loop_max_ms: round(delay.max / 1e6),
		};
	} finally {
		clearInterval(sample);
		delay.disable();
		await f.close();
	}
}

const directory = mkdtempSync(join(tmpdir(), "pi-bg-execution-"));
const previous = process.env.TMPDIR;
try {
	process.env.TMPDIR = directory;
	console.log(
		`Pi ${version} / Node ${process.version} / ${process.platform} ${process.arch}, ${FOREGROUND_BYTES / 1024} KiB slices`,
	);
	console.table([await scan(directory, 1), await scan(directory, 16), await scan(directory, 96)]);
	console.table([await output(1, 4), await output(8, 4)]);
} finally {
	if (previous === undefined) delete process.env.TMPDIR;
	else process.env.TMPDIR = previous;
	rmSync(directory, { recursive: true, force: true });
}
