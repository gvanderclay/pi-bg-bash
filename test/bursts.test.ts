// Large foreground bursts must yield without confusing a chunk boundary
// with EOF, a promotion point or an idle child.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { it, mock } from "node:test";
import * as fc from "fast-check";
import { FOREGROUND_BYTES, foregroundSlice } from "../src/logview.ts";
import { clock, fixture, procs, resetScenario } from "./behaviour.ts";
import { session, type ToolResult, text } from "./harness.ts";

const budget = FOREGROUND_BYTES;

function structured(result: ToolResult) {
	const path = (result.details as { fullOutputPath?: string } | undefined)?.fullOutputPath;
	if (path) rmSync(path, { force: true });
	return result.structuredContent as { output: string; task_id?: string; exit_code?: number };
}

it("a large shortcut snapshot yields between chunks and new bytes stay for bash_output", async () => {
	const s = session();
	const call = s.toolCall("bash", { command: "large" });
	await clock.until(() => s.registry.foreground.size === 1);
	const proc = procs.all[0];
	const first = `${"a".repeat(budget * 3 + 19)}\n`;
	proc.write(first);
	s.shortcut("ctrl+shift+b");
	assert.equal(s.registry.tasks.size, 0);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(s.registry.tasks.size, 0, "no synchronous drain");
	proc.write("later\n");
	const result = structured(await clock.settle(call));
	assert.equal(result.task_id, "bg-1");
	assert.equal(result.output, first);
	assert.equal(s.registry.tasks.get("bg-1")?.readPosition, Buffer.byteLength(first));
	assert.match(text(await s.toolCall("bash_output", { id: "bg-1" })), /running\.\nlater$/);
});

it("a completed burst takes precedence over an earlier waitFor match, retaining late child output", async () => {
	const s = session();
	const call = s.toolCall("bash", { command: "job", waitFor: "ready" });
	await clock.until(() => s.registry.foreground.size === 1);
	const proc = procs.all[0];
	const first = `ready\n${"🌱".repeat(budget)}`;
	proc.write(first);
	proc.exit(7, { child: true });
	mock.timers.tick(50);
	proc.write("child\n");
	const result = structured(await clock.settle(call));
	assert.equal(result.exit_code, 7);
	assert.equal(result.output, `${first}child\n`);
	assert.equal(s.registry.tasks.size, 0);
});

for (const name of ["bash_watch", "bash_output", "bash_tasks"]) {
	it(`${name} yields when reconciling a large unread exit before the poller`, async () => {
		const { s, task, proc } = await fixture();
		proc.write("a".repeat(1024 * 1024));
		proc.exit(7);
		let done = false;
		const result = s.toolCall(name, name === "bash_tasks" ? {} : { id: task.id }).finally(() => (done = true));
		await new Promise<void>((resume) => setImmediate(resume));
		assert.equal(done, false);
		assert.match(text(await result), /exited \(code 7\)/);
	});
}

it("a large background exit yields before completing and preserves the interior marker boundary", async () => {
	const { s, task, proc } = await fixture();
	proc.write("a".repeat(1024 * 1024 - 1));
	proc.exit(7, { event: true, child: true });
	proc.write("late\n");
	await clock.tickMs(250);
	assert.equal(s.sent.length, 0);
	await clock.until(() => s.sent.length > 0);
	assert.match(s.sent[0].message.content, /exited \(code 7\)/);
	const result = await s.toolCall("bash_output", { id: task.id, offset: 1024 * 1024 - 1 });
	assert.equal(text(result).split("\n")[1], "late");
});

it("the marker beginning on the last chunk byte remains hidden if the rest arrives later", async () => {
	const s = session();
	const call = s.toolCall("bash", { command: "split" });
	await clock.until(() => s.registry.foreground.size === 1);
	const proc = procs.all[0];
	const before = "b".repeat(budget - 1);
	proc.write(`${before}\n__PI_BG_`);
	await clock.tickMs(50);
	proc.write(`EXIT__:${proc.nonce}:12\nchild\n`);
	const result = structured(await clock.settle(call));
	assert.equal(result.exit_code, 12);
	assert.equal(result.output, `${before}child\n`);
});

it("an exit during a drain can complete the snapshot's final LF as a marker before child output", async () => {
	const s = session();
	const call = s.toolCall("bash", { command: "late marker", waitFor: "ready" });
	await clock.until(() => s.registry.foreground.size === 1);
	const proc = procs.all[0];
	const before = `ready${"b".repeat(budget + 12)}`;
	proc.write(`${before}\n`);
	mock.timers.tick(50);
	proc.write(`__PI_BG_EXIT__:${proc.nonce}:9\nchild\n`);
	proc.wrapperExit();
	const result = structured(await clock.settle(call));
	assert.equal(result.exit_code, 9);
	assert.equal(result.output.slice(before.length - 1), "bchild\n");
	assert.equal(s.registry.tasks.size, 0);
});

it("waitFor recognizes UTF-8 and split ANSI across chunk boundaries", async () => {
	const s = session();
	const call = s.toolCall("bash", { command: "server", waitFor: "🌱 ready" });
	await clock.until(() => s.registry.foreground.size === 1);
	const proc = procs.all[0];
	const prefix = "b".repeat(budget - 2);
	proc.write(`${prefix}🌱 \x1b[32mready\x1b[0m\n`);
	const result = structured(await clock.settle(call, 2000));
	assert.equal(result.task_id, "bg-1");
	assert.equal(result.output, `${prefix}🌱 ready\n`);
});

it("aborting a pending drain stops the group immediately and includes the last output", async () => {
	const s = session();
	const controller = new AbortController();
	const call = s.toolCall("bash", { command: "verbose" }, controller.signal);
	await clock.until(() => s.registry.foreground.size === 1);
	const proc = procs.all[0];
	proc.write(`${"a".repeat(budget * 3)}\nfinal-line\n`);
	mock.timers.tick(50);
	controller.abort();
	assert.deepEqual(proc.signals, ["SIGKILL"]);
	const error = await clock.settle(call).catch((e: Error) => e);
	assert.ok(error instanceof Error);
	assert.match(error.message, /final-line[\s\S]*Command aborted/);
	assert.equal(s.registry.foreground.size, 0);
	assert.equal(s.registry.tasks.size, 0);
	const path = /Full output: (.+)]/.exec(error.message)?.[1];
	if (path) rmSync(path, { force: true });
});

it("every foreground slice and marker scan is bounded across arbitrary marker offsets", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: -65, max: 65 }),
			fc.integer({ min: 1, max: 4 }),
			fc.nat(255),
			async (shift, index, code) => {
				resetScenario();
				const { task, proc } = await fixture();
				const prefix = Buffer.alloc(index * budget + shift, 42);
				const suffix = Buffer.alloc(budget + 69, 255);
				proc.write(prefix);
				proc.exit(code);
				proc.write(suffix);
				let position = 0;
				const chunks: Buffer[] = [];
				for (let count = 0; count < 8; count++) {
					const before = task.scanFrom;
					const slice = foregroundSlice(task, position);
					assert.ok(slice.data.length <= budget);
					assert.ok(task.scanFrom - before <= budget + 64);
					if (position + budget + 64 < prefix.length) assert.equal(task.marker, undefined);
					chunks.push(slice.data);
					position += slice.data.length;
					if (!slice.more) break;
				}
				assert.equal(task.marker?.code, code);
				assert.deepEqual(Buffer.concat(chunks), Buffer.concat([prefix, suffix]));
				assert.equal(task.readPosition, 0);
			},
		),
		{ seed: 55219, numRuns: 42 },
	);
});
