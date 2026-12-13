// Byte offsets, line framing and queue limits must be independent of how a
// producer splits writes and how often the poller can service the watch.
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";
import { gzipLog } from "../src/logs.ts";
import { readOutput } from "../src/output.ts";
import {
	type OutputLine,
	scanWatch,
	startWatch,
	WATCH_BACKLOG_BYTES,
	WATCH_PENDING_BYTES,
	WATCH_PENDING_LINES,
	WATCH_READ_BYTES,
} from "../src/watch.ts";
import { deliverOutput } from "../src/watch-events.ts";
import { observe } from "./agent.ts";
import { fixture, resetScenario } from "./behaviour.ts";
import { getRegistry } from "./harness.ts";

const token = fc.constantFrom(
	{ raw: Buffer.from("α"), text: "α" },
	{ raw: Buffer.from("🌱"), text: "🌱" },
	{ raw: Buffer.from("\x1b[32m"), text: "" },
	{ raw: Buffer.from("\x1b[0m"), text: "" },
	{ raw: Buffer.from([0xff]), text: "�" },
	{ raw: Buffer.from("\r\x00"), text: "" },
	{ raw: Buffer.from("\t"), text: "\t" },
	{ raw: Buffer.from("a"), text: "a" },
);
const line = fc.array(token, { maxLength: 12 }).map((tokens) => ({
	raw: Buffer.concat([...tokens.map((t) => t.raw), Buffer.from("\n")]),
	text: tokens.map((t) => t.text).join(""),
}));

it("emits each matching LF line once with its original byte range, across split writes and repeated scans", async () => {
	await fc.assert(
		fc
			.asyncProperty(
				fc.array(line, { minLength: 1, maxLength: 14 }),
				fc.integer({ min: 1, max: 20 }),
				fc.boolean(),
				async (lines, stride, filter) => {
					const { task, proc } = await fixture();
					const contains = filter ? ["α", "a"] : [];
					const watch = startWatch(task, contains);
					assert.ok(watch);
					const expected: OutputLine[] = [];
					let size = 0;
					for (const row of lines) {
						const start = size;
						size += row.raw.length;
						if (row.text && (!filter || contains.some((part) => row.text.includes(part)))) {
							expected.push({
								task_id: task.id,
								seq: expected.length + 1,
								from_byte: start,
								to_byte: size,
								text: row.text,
								partial: false,
							});
						}
						for (let i = 0; i < row.raw.length; i += stride) {
							proc.write(row.raw.subarray(i, i + stride));
							assert.ok(scanWatch(task, stride + 1) <= stride + 1);
						}
						// A silent producer must not delay the last LF or cause a duplicate.
						scanWatch(task);
						assert.deepEqual(watch.pending, expected);
					}
					proc.exit(0);
					scanWatch(task, WATCH_READ_BYTES, true);
					assert.deepEqual(watch.pending, expected);
					assert.equal(watch.cursor, size);
					assert.equal(task.readPosition, 0);
				},
			)
			.afterEach(resetScenario),
		{ seed: 41003, numRuns: 70 },
	);
});

it("discards only a cut first line when the replay window starts at or near a newline", async () => {
	await fc.assert(
		fc
			.asyncProperty(fc.integer({ min: 1, max: 60 }), fc.boolean(), async (prefixLength, aligned) => {
				const { task, proc } = await fixture();
				const prefix = Buffer.alloc(prefixLength, 0x61);
				if (aligned) prefix[prefix.length - 1] = 0x0a;
				proc.write(prefix);
				proc.write("first\nsecond\n".padEnd(WATCH_BACKLOG_BYTES, "x"));
				const watch = startWatch(task);
				assert.ok(watch);
				scanWatch(task, 13);
				assert.deepEqual(
					watch.pending.map((x) => x.text),
					aligned ? ["first", "second"] : ["second"],
				);
				assert.equal(watch.skippedBytes, prefixLength + (aligned ? 0 : 6));
				assert.equal(watch.pending[0].from_byte, watch.skippedBytes);
			})
			.afterEach(resetScenario),
		{ seed: 41004, numRuns: 25 },
	);
});

it("accounts for every accepted or dropped line and stays within both queue and message caps", async () => {
	await fc.assert(
		fc
			.asyncProperty(
				fc.integer({ min: 2, max: 90 }),
				fc.integer({ min: 1, max: 16 * 1024 }),
				fc.constantFrom("x", "\t", '"', "\\"),
				async (count, width, char) => {
					const { s, task, proc } = await fixture();
					const watch = startWatch(task);
					assert.ok(watch);
					const record = `${char.repeat(width)}\n`;
					proc.write(record.repeat(count));
					while (watch.seq < count) {
						const charged = scanWatch(task);
						assert.ok(charged > 0 && charged <= WATCH_READ_BYTES);
						assert.ok(watch.pending.length <= WATCH_PENDING_LINES);
						assert.ok(watch.pendingBytes <= WATCH_PENDING_BYTES);
						assert.equal(
							watch.pendingBytes,
							watch.pending.reduce((sum, item) => sum + Buffer.byteLength(JSON.stringify(item)), 0),
						);
						assert.equal(watch.pending.length + watch.droppedLines, watch.seq);
					}
					const expected = [...watch.pending];
					const sent: OutputLine[] = [];
					do {
						deliverOutput(getRegistry());
						deliverOutput(getRegistry());
						assert.equal(s.sent.length, 1, "one unobserved batch");
						const content = s.sent[0].message.content;
						assert.ok(Buffer.byteLength(content) <= WATCH_PENDING_BYTES);
						sent.push(
							...content
								.split("\n")
								.filter((x) => x.startsWith("{"))
								.map((x) => JSON.parse(x)),
						);
						await observe(s);
						s.sent.splice(0);
					} while (watch.pending.length > 0);
					assert.deepEqual(sent, expected);
					assert.equal(watch.pendingBytes, 0);
					assert.equal(task.readPosition, 0);
				},
			)
			.afterEach(resetScenario),
		{ seed: 41005, numRuns: 36 },
	);
});

it("reconciles an exit marker split at any byte before later output, once per reader", async () => {
	const { task: sample } = await fixture();
	const marker = (nonce: string) => `\n__PI_BG_EXIT__:${nonce}:137\n`;
	const length = marker(sample.nonce).length;
	resetScenario();
	for (let split = 1; split < length; split++) {
		const { task, proc } = await fixture();
		const watch = startWatch(task);
		assert.ok(watch);
		const exit = marker(task.nonce);
		const latest = split % 2 === 0;
		const read = () => readOutput(task, { latest }).data.output;
		proc.write(`before${exit.slice(0, split)}`);
		assert.equal(read(), "before");
		scanWatch(task);
		assert.deepEqual(
			watch.pending.map((record) => record.text),
			["before"],
		);
		const late = split % 3 === 0 ? "🌱" : "x".repeat(length + 1);
		proc.write(`${exit.slice(split)}${late}\n`);
		if (latest) scanWatch(task);
		assert.equal(read(), late, `split at byte ${split}`);
		assert.equal(task.readPosition, Buffer.byteLength(`before${late}\n`));
		scanWatch(task);
		assert.deepEqual(
			watch.pending.map((record) => record.text),
			["before", late],
		);
		assert.equal(watch.pending[1].from_byte, Buffer.byteLength("before"));
		assert.equal(watch.cursor, task.readPosition);
		proc.write("last\n");
		assert.equal(read(), "last");
		scanWatch(task);
		assert.deepEqual(
			watch.pending.map((record) => record.text),
			["before", late, "last"],
		);
		assert.equal(read(), "");
		resetScenario();
	}
});

it("reconciles the cursor across gzip and preserves ordinary marker-like lines", async () => {
	await fc.assert(
		fc
			.asyncProperty(fc.boolean(), fc.boolean(), fc.nat(255), async (real, latest, code) => {
				const { task, proc } = await fixture();
				const prefix = `__PI_BG_EXIT__:${task.nonce.slice(0, 7)}`;
				proc.write(`a\n${prefix}`);
				assert.equal(readOutput(task, { latest }).data.output, "a");
				if (real) proc.write(`${task.nonce.slice(7)}:${code}\n`);
				else {
					proc.write("mismatch\n");
					proc.exit(code);
				}
				proc.write("child\n");
				proc.die();
				const position = task.readPosition;
				await gzipLog(task);
				assert.equal(task.readPosition, position, "compression leaves the cursor alone");
				const result = readOutput(task, { latest });
				assert.equal(result.data.output, real ? "child" : `${prefix}mismatch\nchild`);
				assert.equal(result.data.exit_code, code);
				assert.equal(readOutput(task, {}).data.output, "");
			})
			.afterEach(resetScenario),
		{ seed: 40101, numRuns: 18 },
	);
});
