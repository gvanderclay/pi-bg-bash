// The oracle counts bytes at the producer. Decoding, filtering and gzip must
// never change how many bytes the reader consumed or deliberately skipped.
import assert from "node:assert/strict";
import { it } from "node:test";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES } from "@earendil-works/pi-coding-agent";
import * as fc from "fast-check";
import { gzipLog } from "../src/logs.ts";
import { openView } from "../src/logview.ts";
import { logTail } from "../src/notify.ts";
import { type OutputOptions, readOutput } from "../src/output.ts";
import { getRegistry, type Task } from "../src/registry.ts";
import { sanitize } from "../src/sanitize.ts";
import { procs } from "./behaviour.ts";
import { session, start } from "./harness.ts";

const width = DEFAULT_MAX_BYTES;

async function job() {
	const s = session();
	const id = await start(s, "producer");
	return { task: getRegistry().tasks.get(id)!, proc: procs.of(id) };
}

function latest(task: Task, skipped: number, expected: string, unread = 0) {
	const page = readOutput(task, { latest: true });
	assert.equal(page.data.truncated, skipped > 0);
	assert.equal(Number(/Skipped (\d+) bytes/.exec(page.text)?.[1] ?? 0), skipped);
	assert.equal(page.data.unread_bytes, unread);
	assert.equal(page.data.output, expected);
}

it("latest reports the two skipped bytes even if a single bad byte expands to three", async () => {
	const { task, proc } = await job();
	proc.write(Buffer.from(`x\n${"a\n".repeat(DEFAULT_MAX_LINES - 1)}\xff\n`, "latin1"));
	latest(task, 2, `${"a\n".repeat(DEFAULT_MAX_LINES - 1)}\ufffd`);
});

// Each token starts a new UTF-8 sequence. Some deliberately decode to the same
// replacement character while consuming different numbers of bytes.
const token = fc.constantFrom(
	Buffer.from("a"),
	Buffer.from("€"),
	Buffer.from("🌱"),
	Buffer.from("\ufffd"),
	Buffer.of(255),
	Buffer.of(0xe2, 0x82),
	Buffer.of(0xf0, 0x9f, 0x8c),
);

it("latest counts the raw lines omitted at the line cap, from any prior cursor", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ maxLength: 32 }),
			token,
			fc.integer({ min: -2, max: 7 }),
			fc.boolean(),
			async (prior, unit, extra, running) => {
				const { task, proc } = await job();
				proc.write(Buffer.concat([prior, Buffer.of(10)]));
				readOutput(task, {});
				const line = Buffer.concat([unit, Buffer.of(10)]);
				const n = DEFAULT_MAX_LINES + extra;
				proc.write(Buffer.concat(Array(n).fill(line)));
				if (running) proc.write("partial");
				else proc.exit(7);
				const expected = Array(Math.min(n, DEFAULT_MAX_LINES)).fill(unit.toString()).join("\n");
				latest(task, Math.max(0, extra) * line.length, expected, running ? 7 : 0);
				assert.equal(task.readPosition, prior.length + 1 + n * line.length);
			},
		),
		{ seed: 321, numRuns: 48 },
	);
});

it("latest on a long line counts raw bytes even when truncation falls inside a decoded character", async () => {
	await fc.assert(
		fc.asyncProperty(token, fc.integer({ min: 0, max: 5 }), fc.boolean(), async (unit, extra, lf) => {
			const { task, proc } = await job();
			const text = unit.toString();
			const keep = Math.floor((width - extra) / Buffer.byteLength(text));
			const count = keep + 55;
			const tail = "z".repeat(extra);
			proc.write(Buffer.concat([...Array(count).fill(unit), Buffer.from(tail + (lf ? "\n" : ""))]));
			proc.exit(0);
			latest(task, (count - keep) * unit.length, text.repeat(keep) + tail);
		}),
		{ seed: 588, numRuns: 36 },
	);
});

it("latest keeps the last complete lines when the unfinished one occupies the read window", async () => {
	const { task, proc } = await job();
	proc.write(`first\nsecond\n${"z".repeat(width)}`);
	latest(task, 0, "first\nsecond", width);
	proc.write("\n");
	latest(task, 0, "z".repeat(width));
});

it("oldest pages partition a finished byte stream without splitting a UTF-8 sequence", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ minLength: 3, maxLength: 72 }),
			fc.integer({ min: -3, max: 3 }),
			async (pattern, extra) => {
				const { task, proc } = await job();
				const raw = Buffer.alloc(width * 2 + extra).fill(pattern);
				proc.write(raw);
				proc.exit(3);
				const decoded: string[] = [];
				while (task.readPosition < raw.length) {
					const from = task.readPosition;
					const { data } = readOutput(task, {});
					const to = task.readPosition;
					assert.ok(from < to && to <= raw.length);
					assert.equal(data.unread_bytes, raw.length - to);
					assert.equal(data.truncated, to < raw.length);
					assert.equal(data.exit_code, 3);
					const part = raw.toString("utf8", from, to);
					decoded.push(part);
					assert.equal(data.output, sanitize(part.replace(/\n$/, "")));
					assert.ok(Buffer.byteLength(data.output) <= width);
					assert.ok(data.output.split("\n").length <= DEFAULT_MAX_LINES);
				}
				assert.equal(decoded.join(""), raw.toString("utf8"));
			},
		),
		{ seed: 903, numRuns: 40 },
	);
});

function snapshot(task: Task, options: OutputOptions[]) {
	const view = openView(task);
	try {
		const raw = view.read(0, view.size);
		const tail = logTail(task);
		assert.equal(task.readPosition, 0);
		const pages = options.map((option) => readOutput(task, option));
		return { raw, tail, pages };
	} finally {
		view.close();
	}
}

it("plain and gzip give identical bytes, tails, filtered pages and cursors with an interior marker", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ minLength: 1, maxLength: 48 }),
			fc.integer({ min: -40, max: 12 }),
			fc.array(fc.record({ latest: fc.boolean(), filter: fc.constantFrom(undefined, "z", "^$", "a|b") }), {
				minLength: 1,
				maxLength: 5,
			}),
			async (pattern, shift, options) => {
				const { task, proc } = await job();
				const before = Buffer.alloc(65536 + shift).fill(pattern);
				const after = Buffer.from("late 🌱\n".repeat(6000));
				proc.write(before);
				proc.exit(4);
				proc.write(after);
				const plain = snapshot(task, options);
				assert.deepEqual(plain.raw, Buffer.concat([before, after]));
				assert.equal(plain.pages[0].data.exit_code, 4);
				const cursor = task.readPosition;
				task.readPosition = 0;
				await gzipLog(task);
				assert.ok(task.logPath.endsWith(".gz"));
				assert.deepEqual(snapshot(task, options), plain);
				assert.equal(task.readPosition, cursor);
			},
		),
		{ seed: 1664, numRuns: 24 },
	);
});
