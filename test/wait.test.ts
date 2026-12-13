// Waiting is a subscription. Reading a result and acknowledging it are separate steps.
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";
import type { WaitResult } from "../src/wait.ts";
import { end, host, observe, ready, settle } from "./agent.ts";
import { clock, procs, resetScenario } from "./behaviour.ts";
import { type Session, session, start, type ToolResult, text } from "./harness.ts";

function wait(s: Session, call: string, ids: string[], options = {}, signal?: AbortSignal): Promise<ToolResult> {
	return s.tool("bash_wait").execute(call, { ids, ...options } as never, signal, undefined, s.ctx);
}

function observed(s: Session, toolCallId: string, isError = false): Promise<void> {
	return observe(s, [{ role: "toolResult", toolCallId, isError }]);
}

function data(result: ToolResult): WaitResult {
	return result.structuredContent as WaitResult;
}

it("validates all arguments together before reserving anything in this session", async () => {
	const s = session();
	const a = await start(s, "first");
	const other = session();
	await start(other, "elsewhere");
	const b = await start(other, "other id");
	for (const ids of [undefined, a, [], [a, a], Array.from({ length: 33 }, (_, i) => `bg-${i}`)]) {
		await assert.rejects(s.toolCall("bash_wait", { ids }), /distinct/);
	}
	for (const timeout of [null, 0, -3, Number.NaN, Number.POSITIVE_INFINITY, 300.001, "1"]) {
		await assert.rejects(s.toolCall("bash_wait", { ids: [a], timeout }), /timeout/);
	}
	await assert.rejects(s.toolCall("bash_wait", { ids: [a], mode: "ALL" }), /mode/);
	await assert.rejects(s.toolCall("bash_wait", { ids: [a, b] }), /Unknown task id.*bash_tasks/);
	await assert.rejects(s.toolCall("bash_wait", { ids: [a] }, AbortSignal.abort()), /aborted/);
	assert.equal(s.registry.tasks.get(a)?.waiters, undefined);
	assert.equal(s.registry.subscribers, undefined);
});

it("waits for all by default, preserves input order and does not read log cursors", async () => {
	const s = session();
	const first = await start(s, "compile");
	const second = await start(s, "test");
	const call = s.toolCall("bash_wait", { ids: [second, first] });
	procs.of(first).write("untouched\n");
	procs.of(first).exit(2, { event: true });
	await clock.tickMs(500);
	assert.equal(s.sent.length, 0, "an active wait reserves completed tasks beyond the window");
	assert.equal(s.registry.subscribers?.size, 1);
	procs.of(second).exit(0, { event: true });
	const result = await call;
	assert.match(text(result), /bg-1 \| exited \(code 2\)/);
	const { reason, waited_ms, completed, running } = data(result);
	assert.equal(reason, "completed");
	assert.equal(waited_ms, 500);
	assert.deepEqual(running, []);
	assert.deepEqual(
		completed.map((t) => [t.task_id, t.command, t.runtime_ms, t.exit_code]),
		[
			[second, "test", 500, 0],
			[first, "compile", 0, 2],
		],
	);
	assert.equal(s.registry.subscribers?.size, 0);
	await clock.tick(2);
	assert.equal(s.sent.length, 0);
	await observed(s, "call-3");
	await end(s);
	await settle(s);
	await clock.until(() => !!s.registry.tasks.get(first)?.gzipIndex);
	assert.equal(s.sent.length, 0);
	assert.equal(s.registry.collections?.size, 0);
	assert.ok([...s.registry.tasks.values()].every((t) => t.terminalObserved && t.readPosition === 0));
	assert.match(text(await s.toolCall("bash_output", { id: first })), /untouched/);
});

it("any reconciles an existing marker and only collects completed tasks", async () => {
	const s = session();
	const a = await start(s, "alpha");
	const b = await start(s, "beta");
	procs.of(a).exit(11);
	const result = data(await wait(s, "outer/2", [a, b], { mode: "any", timeout: 300 }));
	assert.equal(result.reason, "completed");
	assert.equal(result.waited_ms, 0);
	assert.equal(result.completed[0].exit_code, 11);
	assert.equal(result.running[0].task_id, b);
	assert.equal(s.registry.subscribers, undefined);
	procs.of(b).exit(1, { event: true });
	await observed(s, "outer");
	await clock.tickMs(250);
	assert.equal(s.sent.length, 1);
	assert.match(s.sent[0].message.content, /task bg-2 finished/);
});

it("has a 30 second default and a precise fractional timeout, with a last marker check", async () => {
	const s = session();
	const a = await start(s, "alive");
	const b = await start(s, "short");
	const call = s.toolCall("bash_wait", { ids: [a] });
	await clock.tickMs(29_999);
	assert.equal(s.registry.subscribers?.size, 1);
	await clock.tickMs(1);
	assert.equal(data(await call).waited_ms, 30_000);
	const both = s.toolCall("bash_wait", { ids: [a, b], timeout: 0.125 });
	procs.of(b).exit(5);
	await clock.tickMs(125);
	const snapshot = data(await both);
	assert.equal(snapshot.reason, "timeout");
	assert.equal(snapshot.waited_ms, 125);
	assert.equal(snapshot.completed[0].exit_code, 5);
	assert.equal(snapshot.running[0].state, "running");
	assert.equal(s.registry.tasks.get(a)?.state, "running");
});

it("interrupts immediately or at 250 ms on input, without draining the queue or stopping jobs", async () => {
	const s = session();
	const a = await start(s, "a");
	const b = await start(s, "b");
	let pending = false;
	s.ctx.hasPendingMessages = () => pending;
	const call = wait(s, "script/2", [a, b]);
	procs.of(a).exit(0, { event: true });
	pending = true;
	await clock.tickMs(249);
	assert.equal(s.registry.subscribers?.size, 1);
	await clock.tickMs(1);
	const result = data(await call);
	assert.equal(result.reason, "message");
	assert.equal(result.waited_ms, 250);
	assert.equal(result.completed[0].task_id, a);
	assert.equal(result.running[0].task_id, b);
	await observed(s, "script");
	assert.equal(data(await wait(s, "next", [b])).waited_ms, 0);
	assert.equal(s.registry.tasks.get(b)?.state, "running");
	assert.equal(s.sent.length, 0);
	assert.equal(s.registry.subscribers?.size, 0);
});

it("overlapping waits survive reload and an aborted peer cannot undo a successful collection", async () => {
	const old = session();
	const a = await start(old, "a");
	const b = await start(old, "b");
	const controller = new AbortController();
	const interrupted = assert.rejects(wait(old, "abort", [a, b], {}, controller.signal), /aborted/);
	const any = wait(old, "script/3", [a, b], { mode: "any" });
	await old.shutdown("reload");
	const fresh = session({ id: old.id });
	procs.of(a).exit(4, { event: true });
	assert.equal(data(await any).completed[0].exit_code, 4);
	await observed(fresh, "script");
	controller.abort();
	await interrupted;
	await end(fresh, "aborted");
	await settle(fresh, true);
	await fresh.emit("before_agent_start", { messageType: "user" });
	procs.of(b).exit(0, { event: true });
	await clock.tick(2);
	assert.equal(old.sent.length, 0);
	assert.equal(fresh.sent.length, 1);
	assert.match(fresh.sent[0].message.content, /task bg-2 finished/);
	assert.equal(fresh.registry.subscribers?.size, 0);
	assert.ok([...fresh.registry.tasks.values()].every((t) => !t.waiters));
});

for (const failure of ["input error", "active abort", "abort after return", "outer error", "no observation"]) {
	it(`${failure} restores eligibility for a completed task exactly once`, async () => {
		const s = session();
		const a = await start(s, "first");
		const b = await start(s, "second");
		const controller = new AbortController();
		const call = wait(s, "outer/1", [a, b], { timeout: 1 }, controller.signal);
		procs.of(a).exit(9, { event: true });
		await clock.tickMs(500);
		assert.equal(s.sent.length, 0);
		if (failure === "input error") {
			s.ctx.hasPendingMessages = () => {
				throw new Error("stale");
			};
			const rejected = assert.rejects(call, /stale/);
			await clock.tickMs(250);
			await rejected;
		} else if (failure === "active abort") {
			controller.abort();
			await assert.rejects(call, /aborted/);
		} else {
			await clock.tickMs(500);
			assert.equal(data(await call).reason, "timeout");
			await observed(s, "unrelated");
			if (failure === "outer error") await observed(s, "outer", true);
			else if (failure === "abort after return") controller.abort();
			else await end(s);
		}
		await clock.tick(3);
		assert.equal(s.sent.length, 1);
		assert.match(s.sent[0].message.content, /task bg-1 finished/);
		assert.equal(s.registry.tasks.get(b)?.state, "running");
		assert.equal(s.registry.subscribers?.size, 0);
		assert.equal(s.registry.collections?.size ?? 0, 0);
	});
}

it("collected results preserve final watch losses in text and structured data", async () => {
	const s = session();
	const id = await start(s, "stream");
	await s.toolCall("bash_watch", { id });
	const call = s.toolCall("bash_wait", { ids: [id] });
	procs.of(id).write("one\ntwo\n");
	procs.of(id).exit(0, { event: true });
	const result = await call;
	const summary = data(result).completed[0].watch_summary;
	assert.ok(summary && text(result).includes(summary));
	assert.match(summary, /2 event lines after seq 0 were not delivered/);
	await observed(s, "call-3");
	await clock.tick(2);
	assert.equal(s.sent.length, 0);
});
it("held tasks still report immediately and require their own observation", async () => {
	const s = session();
	host(s);
	const id = await start(s, "critical", { hold: true });
	const call = wait(s, "wait", [id]);
	procs.of(id).exit(0, { event: true });
	assert.equal(s.sent.length, 1);
	assert.equal(data(await call).reason, "completed");
	await observed(s, "wait");
	await end(s);
	assert.equal(ready(s), false);
	await observe(s);
	await end(s);
	assert.equal(ready(s), true);
});

it("stopping a task or reaching its deadline settles every wait", async () => {
	const s = session();
	const a = await start(s, "job");
	const b = await start(s, "short", { timeout: 1 });
	const call = wait(s, "all", [b, a]);
	await clock.settle(s.toolCall("bash_kill", { id: a }));
	const result = data(await clock.settle(call));
	assert.deepEqual(
		result.completed.map((t) => t.reason),
		["timed out", "killed by agent"],
	);
	await observed(s, "all");
	await clock.tick(2);
	assert.equal(s.sent.length, 0);
});

it("session end cancels subscriptions and drops provisional collections", async () => {
	const s = session();
	const a = await start(s, "first");
	const b = await start(s, "second");
	procs.of(a).exit(1, { event: true });
	await wait(s, "collected", [a]);
	const rejected = assert.rejects(wait(s, "active", [a, b]), /aborted/);
	await clock.settle(s.shutdown("fork"));
	await rejected;
	assert.equal(s.registry.subscribers?.size, 0);
	assert.equal(s.registry.collections?.size, 0);
	await clock.tick(2);
	assert.equal(s.sent.length, 0);
});

it("print and JSON task launches recommend waiting within the current run", async () => {
	for (const mode of ["print", "json"] as const) {
		const s = session({ hasUI: false });
		s.ctx.mode = mode;
		const result = text(await s.toolCall("bash", { command: "long", background: true }));
		assert.match(result, /bash_wait.*session may exit/);
		assert.doesNotMatch(result, /end your turn/);
	}
});

it("overlapping reservations suppress exactly the union of observed successful results", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.record({ a: fc.boolean(), b: fc.boolean(), success: fc.boolean() }), { minLength: 1, maxLength: 8 }),
			async (calls) => {
				resetScenario();
				const s = session();
				const a = await start(s, "one");
				const b = await start(s, "two");
				const groups = calls.map((c) => (c.a && c.b ? [a, b] : [c.a ? a : b]));
				const results = groups.map((ids, i) => wait(s, `call${i}/1`, ids));
				for (const id of [b, a]) procs.of(id).exit(0, { event: true, child: true });
				await Promise.all(results);
				await clock.tickMs(250);
				for (const [i, call] of calls.entries()) await observed(s, `call${i}`, !call.success);
				await clock.tickMs(250);
				const seen = new Set(groups.flatMap((ids, i) => (calls[i].success ? ids : [])));
				const delivered = s.sent.flatMap(({ message }) => {
					const detail = message.details as { id: string; tasks?: { id: string }[] };
					return (detail.tasks ?? [detail]).map((t) => t.id);
				});
				assert.deepEqual(
					delivered.sort(),
					[a, b].filter((id) => !seen.has(id)),
				);
				assert.ok([...s.registry.tasks.values()].every((t) => !t.waiters));
			},
		),
		{ seed: 41897, numRuns: 40 },
	);
});
