// Independent, marker-free raw offsets and the shared cursor over fake jobs.
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";
import { gzipLog } from "../src/logs.ts";
import { readOutput } from "../src/output.ts";
import { sanitize } from "../src/sanitize.ts";
import { fixture, out, resetScenario, seq } from "./behaviour.ts";
import { type ToolResult, text } from "./harness.ts";

function page(r: ToolResult) {
	return r.structuredContent as {
		output: string;
		next_offset: number;
		unread_bytes: number;
		state: string;
		truncated: boolean;
	};
}

it("does not let an explicit offset move either shared cursor field, even with latest and filter", async () => {
	const { s, task, proc } = await fixture();
	proc.write("first\n");
	assert.equal(page(await out(s, { id: task.id })).next_offset, 6);
	const before = [task.readPosition, task.readBeforeMarker];
	proc.write("second\nthird\npart");
	for (const latest of [false, true]) {
		const options = { id: task.id, offset: 0, latest, filter: "^(first|third)$" };
		const r = await out(s, options);
		assert.equal(page(r).output, "first\nthird");
		assert.equal(page(r).next_offset, 19);
		assert.equal(page(r).unread_bytes, 4);
		assert.match(text(r), /Next offset: 19 bytes.*unchanged/);
		assert.deepEqual(page(await out(s, options)), page(r));
		assert.deepEqual([task.readPosition, task.readBeforeMarker], before);
	}
	assert.equal(page(await out(s, { id: task.id })).output, "second\nthird");
	proc.write("ial\n");
	assert.equal(page(await out(s, { id: task.id, offset: 19 })).output, "partial");
	assert.equal(task.readPosition, 19);
});

it("validates offsets and clamps beyond EOF, including an empty log", async () => {
	const { s, task, proc } = await fixture();
	for (const offset of [-1, null, "1", 0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1])
		await assert.rejects(out(s, { id: task.id, offset }), /offset/);
	assert.equal(page(await out(s, { id: task.id, offset: 42 })).next_offset, 0);
	proc.write("🌱\n");
	const last = page(await out(s, { id: task.id, offset: Number.MAX_SAFE_INTEGER }));
	assert.equal(last.output, "");
	assert.equal(last.next_offset, 5);
	assert.equal(last.unread_bytes, 0);
	assert.equal(page(await out(s, { id: task.id, offset: 1 })).output, "���");
	assert.equal(task.readPosition, 0);
});

it("an independent page across a marker never redirects reconciliation of a cursor that read a partial marker", async () => {
	const { s, task, proc } = await fixture();
	proc.write("x\n__PI_BG_E");
	await out(s, { id: task.id });
	assert.equal(task.readPosition, 2);
	proc.write(`XIT__:${task.nonce}:5\nafter\n`);
	const read = page(await out(s, { id: task.id, offset: 1 }));
	assert.equal(read.output, "after");
	assert.equal(read.next_offset, 7);
	assert.equal(read.state, "exited");
	assert.equal(task.readBeforeMarker, true);
	assert.equal(page(await out(s, { id: task.id })).output, "after");
	assert.equal(page(await out(s, { id: task.id, offset: 0 })).output, "xafter");
});

it("two independent readers can resume after compression, with no skipped bytes at a member boundary", async () => {
	const { s, task, proc } = await fixture();
	const raw = Buffer.from(seq(1, 24000));
	proc.write(raw.subarray(0, 65531));
	proc.exit(0, { child: true });
	proc.write(raw.subarray(65531));
	let next = 0;
	const read: string[] = [];
	for (let n = 0; n < 12; n++) {
		const current = page(await out(s, { id: task.id, offset: next }));
		assert.equal(current.next_offset + current.unread_bytes, raw.length);
		assert.equal(current.next_offset - next, Buffer.byteLength(current.output) + 1);
		assert.equal(current.truncated, n !== 11);
		if (n === 2) await gzipLog(task);
		assert.deepEqual(page(await out(s, { id: task.id, offset: next })), current);
		read.push(current.output);
		next = current.next_offset;
	}
	assert.equal(next, raw.length);
	assert.equal(`${read.join("\n")}\n`, raw.toString("utf8"));
	assert.equal(task.readPosition, 0);
	assert.equal(task.readBeforeMarker, undefined);
	assert.equal(page(await out(s, { id: task.id, offset: raw.length, latest: true })).output, "");
});

it("invalid filters and cancellation leave both cursor fields untouched", async () => {
	const { s, task, proc } = await fixture();
	proc.write("one\ntwo\n");
	await assert.rejects(out(s, { id: task.id, filter: "(" }), /valid regular expression/);
	const controller = new AbortController();
	const read = s.toolCall("bash_output", { id: task.id, filter: "two" }, controller.signal);
	controller.abort();
	await assert.rejects(read, /abort/i);
	assert.equal(task.readPosition, 0);
	assert.equal(task.readBeforeMarker, undefined);
	assert.equal(task.cursorQueue, undefined);
	assert.equal(page(await out(s, { id: task.id })).output, "one\ntwo");
});

it("filters serialize the shared cursor while independent pages bypass the queue", async () => {
	const { s, task, proc } = await fixture();
	proc.write(seq(1, 4100));
	const first = out(s, { id: task.id, filter: "^1$" });
	const second = out(s, { id: task.id });
	const third = out(s, { id: task.id, filter: "^4100$" });
	const independent = await out(s, { id: task.id, offset: 0, latest: true });
	assert.equal(task.readPosition, 0);
	assert.match(page(independent).output, /4100$/);
	assert.equal(page(await first).output, "1");
	assert.equal(page(await second).output, seq(2001, 4000).trimEnd());
	assert.equal(page(await third).output, "4100");
	assert.equal(task.readPosition, Buffer.byteLength(seq(1, 4100)));
	assert.equal(task.cursorQueue, undefined);
});

it("aborting a queued read returns promptly without letting later reads jump the queue", async () => {
	const { s, task, proc } = await fixture();
	proc.write("first\n");
	const gate = Promise.withResolvers<void>();
	task.cursorQueue = gate.promise;
	const controller = new AbortController();
	const blocked = s.toolCall("bash_output", { id: task.id }, controller.signal);
	controller.abort();
	const next = out(s, { id: task.id });
	try {
		const cancelled = assert.rejects(blocked, /abort/i).then(() => true);
		assert.equal(await Promise.race([cancelled, new Promise((resolve) => setImmediate(resolve, false))]), true);
		assert.equal(task.readPosition, 0);
		proc.write("second\n");
	} finally {
		gate.resolve();
	}
	assert.equal(page(await next).output, "first\nsecond");
	assert.equal(task.cursorQueue, undefined);
});

it("arbitrary raw offsets count original bytes through invalid UTF-8 and ANSI sanitization", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.uint8Array({ minLength: 1, maxLength: 512 }),
			fc.nat(700),
			fc.boolean(),
			async (input, requested, latest) => {
				resetScenario();
				const { task, proc } = await fixture();
				const raw = Buffer.concat([input, Buffer.from("\x1b[31mend\x1b[0m\n")]);
				proc.write(raw);
				proc.exit(2, { event: true });
				task.readPosition = 7;
				const read = readOutput(task, { offset: requested, latest });
				assert.equal(read.data.output, sanitize(raw.subarray(requested).toString("utf8").replace(/\n$/, "")));
				assert.equal(read.data.next_offset, raw.length);
				assert.equal(read.data.unread_bytes, 0);
				assert.equal(task.readPosition, 7);
			},
		),
		{ seed: 50113, numRuns: 64 },
	);
});
