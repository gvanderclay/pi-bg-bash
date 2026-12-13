import assert from "node:assert/strict";
import { readFileSync, truncateSync, writeFileSync } from "node:fs";
import { it } from "node:test";
import { gunzipSync, gzipSync } from "node:zlib";
import * as fc from "fast-check";
import { readGzip } from "../src/gzip.ts";
import { appendLimitMarker, gzipLog } from "../src/logs.ts";
import { openView } from "../src/logview.ts";
import { logTail } from "../src/notify.ts";
import { readOutput } from "../src/output.ts";
import { getRegistry } from "../src/registry.ts";
import { fixture } from "./behaviour.ts";
import { session } from "./harness.ts";

const block = 64 * 1024;

function payload(size: number): Buffer {
	const bytes = Buffer.alloc(size);
	for (let i = 0; i < size; i++) bytes[i] = (i * 17 + Math.floor(i / block)) % 251;
	return bytes;
}

it("makes standard concatenated gzip even for empty, exact-block and partial final blocks", async () => {
	for (const size of [0, 1, block - 1, block, block + 1, 2 * block, 2 * block + 47]) {
		const { task, proc } = await fixture();
		const raw = payload(size);
		proc.write(raw);
		proc.die();
		task.state = "exit-unknown";
		const plain = task.logPath;
		const writing = gzipLog(task);
		assert.equal(task.logPath, plain);
		assert.equal(task.gzipIndex, undefined);
		const first = readOutput({ ...task }, {});
		await writing;
		assert.equal(task.logPath, `${plain}.gz`);
		const encoded = readFileSync(task.logPath);
		assert.deepEqual(gunzipSync(encoded), raw);
		const index = task.gzipIndex!;
		assert.equal(index.size, size);
		assert.equal(index.blockBytes, block);
		assert.equal(index.offsets.length, 1 + Math.max(1, Math.ceil(size / block)));
		assert.equal(index.offsets[0], 0);
		assert.equal(index.offsets.at(-1), encoded.length);
		assert.deepEqual(readOutput(task, {}), first);
	}
});

it("reads only the gzip members that intersect a requested byte range", async () => {
	const { task, proc } = await fixture();
	const raw = payload(7 * block + 13);
	proc.write(raw);
	proc.die();
	await gzipLog(task);
	const encoded = readFileSync(task.logPath);
	const index = task.gzipIndex!;
	const offset = fc.integer({ min: 0, max: raw.length });
	await fc.assert(
		fc.property(offset, offset, (a, b) => {
			const start = Math.min(a, b);
			const end = Math.max(a, b);
			const reads: number[][] = [];
			const actual = readGzip(
				index,
				(from, to) => {
					reads.push([from, to]);
					return encoded.subarray(from, to);
				},
				start,
				end,
			);
			assert.deepEqual(actual, raw.subarray(start, end));
			const first = index.offsets[Math.floor(start / block)];
			const after = index.offsets[Math.ceil(end / block)];
			assert.deepEqual(reads, start === end ? [] : [[first, after]]);
		}),
		{
			seed: 72,
			examples: [
				[0, 0],
				[0, block],
				[block - 1, block + 1],
				[block, block * 2],
				[block * 7, raw.length],
				[raw.length, raw.length],
			],
		},
	);
});

it("skips both marker regions across gzip boundaries in either order, including after reload", async () => {
	for (const first of ["limit", "exit"]) {
		const { s, task, proc } = await fixture();
		const a = Buffer.alloc(block - 9, 97),
			b = Buffer.alloc(block - 33, 98),
			c = Buffer.from("tail\n");
		proc.write(a);
		if (first === "limit") appendLimitMarker(task);
		else proc.exit(7);
		proc.write(b);
		if (first === "exit") appendLimitMarker(task);
		else proc.exit(7);
		proc.write(c);
		const physical = readFileSync(task.logPath);
		await gzipLog(task);
		assert.deepEqual(gunzipSync(readFileSync(task.logPath)), physical);
		await s.shutdown("reload");
		const fresh = session({ id: s.id });
		const view = openView(getRegistry().tasks.get(task.id)!);
		try {
			assert.equal(view.marker?.code, 7);
			const expected = Buffer.concat([a, b, c]);
			assert.equal(view.size, expected.length);
			assert.deepEqual(view.read(0, view.size), expected);
			for (const at of [a.length, a.length + b.length])
				assert.deepEqual(view.read(at - 2, at + 2), expected.subarray(at - 2, at + 2));
		} finally {
			view.close();
		}
		const output = await fresh.toolCall("bash_output", { id: task.id, latest: true });
		assert.match(output.content[0].text, /tail/);
		assert.doesNotMatch(output.content[0].text, /__PI_BG_/);
	}
});

it("reads a single-member gzip retained from a previous extension version", async () => {
	const { task, proc } = await fixture();
	proc.write("one\ntwo\n");
	proc.exit(2);
	const expected = readOutput(task, {});
	const raw = readFileSync(task.logPath);
	task.logPath += ".gz";
	writeFileSync(task.logPath, gzipSync(raw));
	task.readPosition = 0;
	assert.equal(task.gzipIndex, undefined);
	assert.deepEqual(readOutput(task, {}), expected);
});

it("a page does not inflate unrelated blocks and a failed read never moves the cursor", async () => {
	const { task, proc } = await fixture();
	proc.write(`${"a".repeat(4 * block)}\nlast\n`);
	proc.exit(0);
	await gzipLog(task);
	const encoded = readFileSync(task.logPath);
	// Break the first member. Only a read of that member should fail.
	encoded[0] = 0;
	writeFileSync(task.logPath, encoded);
	assert.ok(logTail(task).text.endsWith("last"));
	assert.equal(readOutput({ ...task }, { latest: true }).data.output, "last");
	assert.throws(() => readOutput(task, {}));
	assert.equal(task.readPosition, 0);
	truncateSync(task.logPath, encoded.length - 1);
	assert.throws(() => readOutput(task, { latest: true }), /changed size/);
	assert.equal(task.readPosition, 0);
});

it("maps virtual cut positions and ranges exactly for any two marker locations", async () => {
	const bytes = fc.uint8Array({ maxLength: 64 });
	await fc.assert(
		fc.asyncProperty(bytes, bytes, bytes, fc.boolean(), fc.nat(200), fc.nat(200), async (a, b, c, exitFirst, x, y) => {
			const { proc, task } = await fixture();
			proc.write(Buffer.from(a));
			if (exitFirst) proc.exit(5);
			else appendLimitMarker(task);
			proc.write(Buffer.from(b));
			if (exitFirst) appendLimitMarker(task);
			else proc.exit(5);
			proc.write(Buffer.from(c));
			const expected = Buffer.concat([a, b, c]);
			const start = Math.min(x, y, expected.length);
			const end = Math.min(Math.max(x, y), expected.length);
			for (const archive of [false, true]) {
				if (archive) await gzipLog(task);
				const view = openView(task);
				try {
					assert.equal(view.size, expected.length);
					assert.equal(view.markerOffset, exitFirst ? a.length : a.length + b.length);
					assert.deepEqual(view.read(start, end), expected.subarray(start, end));
					for (let i = 0; i <= view.size; i++) assert.equal(view.cutAt(i), i === a.length || i === a.length + b.length);
				} finally {
					view.close();
				}
			}
		}),
		{ seed: 66002, numRuns: 48 },
	);
});
