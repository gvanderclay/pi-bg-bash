// Ownership, cancellation and promotion over the scripted process port.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { it } from "node:test";
import * as fc from "fast-check";
import { streamSanitizer } from "../src/sanitize.ts";
import { sessions } from "../src/session.ts";
import { end, host, observe, ready } from "./agent.ts";
import { clock, procs } from "./behaviour.ts";
import { session, start, text } from "./harness.ts";

it("validates the same timeout range before foreground and held background execution", async () => {
	const s = session();
	const table = host(s);
	for (const timeout of [0, -1, Number.NaN, Infinity, -Infinity, 2147483.648]) {
		for (const background of [false, true]) {
			await assert.rejects(
				s.toolCall("bash", { command: "job", timeout, background, hold: background }),
				/Invalid timeout/,
			);
		}
	}
	assert.equal(procs.all.length, 0);
	assert.equal(s.registry.nextId, 1);
	assert.equal(table.holds.size, 0);
	const id = await start(s, "job", { timeout: 2147483.647 });
	const task = s.registry.tasks.get(id)!;
	assert.equal(task.deadline, task.startedAt + 2147483647);
});

it("refunds aborted launches and leaves a successfully detached task independent", async () => {
	const s = session();
	const table = host(s);
	const params = { command: "held", hold: true, background: true };
	await assert.rejects(s.toolCall("bash", params, AbortSignal.abort()), /aborted/);
	assert.equal(table.holds.size, 0);
	assert.equal(procs.all.length, 0);
	const during = new AbortController();
	procs.duringLaunch = () => {
		assert.equal(table.holds.get(s.id)?.size, 1);
		during.abort();
	};
	await assert.rejects(clock.settle(s.toolCall("bash", params, during.signal)), /aborted/);
	assert.equal(table.holds.size, 0);
	assert.equal(s.registry.tasks.size, 0);
	assert.equal(s.registry.groups.size, 0);
	assert.equal(s.registry.launching.size, 0);
	assert.equal(existsSync(procs.all[0].logPath), false);
	assert.deepEqual(procs.all[0].signals, ["SIGKILL"]);
	procs.duringLaunch = undefined;
	const detached = new AbortController();
	await s.toolCall("bash", params, detached.signal);
	detached.abort();
	assert.equal(procs.of("bg-1").groupAlive(), true);
	assert.equal(ready(s), false);
	assert.equal(s.sent.length, 0);
});

it("preserves the original deadline through keyboard promotion even without waitFor", async () => {
	const s = session();
	const call = s.toolCall("bash", { command: "build", timeout: 5 });
	await clock.until(() => s.registry.foreground.size === 1);
	await clock.advance(3500);
	s.shortcut("ctrl+shift+b");
	await clock.settle(call);
	const task = s.registry.tasks.get("bg-1")!;
	assert.equal(task.deadline, task.startedAt + 5000);
	await clock.until(() => task.state !== "running", 2600);
	assert.equal(task.reason, "timed out");
});

it("applies the latest prefix once while keeping display commands unchanged", async () => {
	const settings = { shellCommandPrefix: "export BUILD=first" };
	const s = session({ settings });
	const id = await start(s, "first");
	settings.shellCommandPrefix = "export BUILD=second";
	const call = s.toolCall("bash", { command: "second" });
	await clock.until(() => s.registry.foreground.size === 1);
	assert.deepEqual(
		procs.all.map((proc) => proc.command),
		["export BUILD=first\nfirst", "export BUILD=second\nsecond"],
	);
	s.shortcut("ctrl+shift+b");
	await clock.settle(call);
	assert.equal(s.registry.tasks.get(id)?.command, "first");
	assert.equal(s.registry.tasks.get("bg-2")?.command, "second");
	assert.doesNotMatch(text(await s.toolCall("bash_tasks", {})), /export BUILD/);
});

it("matches through split colors and ignores an OSC title containing the target", async () => {
	const s = session();
	const call = s.toolCall("bash", { command: "serve", waitFor: "ready" });
	await clock.until(() => s.registry.foreground.size === 1);
	for (const chunk of ["\x1b]", "0;ready", "\x1b", "\\re", "\x1b[3", "1m", "ad"]) {
		procs.all[0].write(chunk);
		await clock.advance(100);
		assert.equal(s.registry.tasks.size, 0);
	}
	procs.all[0].write("y");
	assert.match(text(await clock.settle(call)), /"ready" appeared/);
});

it("strips CSI and OSC sequences independently of the split points", async () => {
	const input = "a\x1b[1;31mb\x1b[0m\x1b]0;hidden\x07c\x1b]0;hidden again\x1b\\d\x9b32m\r\x00e";
	await fc.assert(
		fc.property(fc.array(fc.integer({ min: 0, max: input.length })), (cuts) => {
			const strip = streamSanitizer();
			let from = 0;
			let text = "";
			for (const to of [...cuts.sort((a, b) => a - b), input.length]) {
				text += strip(input.slice(from, to));
				from = to;
			}
			assert.equal(text, "abcde");
		}),
		{ seed: 74001, numRuns: 100 },
	);
});

it("uses one terminal state and runtime when output or listing finds the marker before the poller", async () => {
	const s = session();
	for (const first of ["bash_tasks", "bash_output"]) {
		const id = await start(s, first);
		procs.of(id).exit(7);
		await s.toolCall(first, { id });
		const task = s.registry.tasks.get(id)!;
		assert.equal(task.state, "exited");
		assert.equal(task.exitCode, 7);
		const ended = task.endedAt;
		assert.ok(ended);
		await clock.tickMs(120);
		assert.match(text(await s.toolCall("bash_output", { id })), /exited \(code 7\)/);
		assert.match(text(await s.toolCall("bash_tasks", {})), new RegExp(`${id} .*exited`));
		assert.match(text(await s.toolCall("bash_kill", { id })), /already finished/);
		assert.equal(task.endedAt, ended);
	}
});

it("keeps simultaneous sessions, foreground promotions, output, holds and shutdown independent", async () => {
	const a = session();
	const b = session();
	host(a);
	const aId = await start(a, "alpha", { hold: true });
	await assert.rejects(b.toolCall("bash_output", { id: aId }), /Unknown task/);
	await assert.rejects(b.toolCall("bash_kill", { id: aId }), /Unknown task/);
	await assert.rejects(b.toolCall("bash_watch", { id: aId }), /Unknown task/);
	assert.equal(text(await b.toolCall("bash_tasks", {})), "No background tasks.");
	const bId = await start(b, "bravo");
	assert.equal(aId, bId, "same local id");
	const alpha = procs.of(aId, a);
	const bravo = procs.of(bId, b);
	const calls = [a.toolCall("bash", { command: "first" }), b.toolCall("bash", { command: "second" })];
	await clock.until(() => a.registry.foreground.size + b.registry.foreground.size === 2);
	a.shortcut("ctrl+shift+b");
	await clock.settle(calls[0]);
	assert.equal(b.registry.foreground.size, 1);
	b.shortcut("ctrl+shift+b");
	await clock.settle(calls[1]);
	assert.doesNotMatch(text(await a.toolCall("bash_tasks", {})), /bravo|second/);
	assert.doesNotMatch(text(await b.toolCall("bash_tasks", {})), /alpha|first/);
	await b.toolCall("bash_watch", { id: bId });
	bravo.write("from bravo\n");
	alpha.write("from alpha\n");
	alpha.exit(6);
	await clock.until(() => a.sent.length > 0 && b.sent.length > 0);
	assert.match(a.sent[0].message.content, /from alpha/);
	assert.match(b.sent[0].message.content, /from bravo/);
	assert.equal(a.statuses.at(-1)?.text, "bg: 1");
	assert.equal(b.statuses.at(-1)?.text, "bg: 2");
	await observe(
		b,
		a.sent.map(({ message }) => ({ role: "custom", ...message })),
	);
	await end(b);
	assert.equal(ready(a), false);
	await observe(a);
	await end(a);
	assert.equal(ready(a), true);
	await clock.settle(a.shutdown("fork"));
	assert.equal(sessions().has(a.id), false);
	assert.equal(bravo.groupAlive(), true);
	assert.equal(b.registry.tasks.size, 2);
	assert.match(text(await b.toolCall("bash_output", { id: aId })), /from bravo/);
});

it("retires a reused group across live session boundaries", async () => {
	const a = session();
	const first = procs.of(await start(a, "first"), a);
	first.die();
	procs.nextPid = first.pid;
	const b = session();
	const other = procs.of(await start(b, "replacement"), b);
	await clock.settle(a.shutdown("quit"));
	assert.deepEqual(other.signals, []);
	await clock.settle(b.shutdown("quit"));
	assert.deepEqual(other.signals, ["SIGTERM"]);
});

it("hands an older single registry to its owner during reload", async () => {
	const owner = session();
	const id = await start(owner, "legacy");
	const proc = procs.of(id);
	sessions().delete(owner.id);
	const globals = globalThis as unknown as Record<symbol, unknown>;
	const key = Symbol.for("pi-bg-bash.registry");
	globals[key] = owner.registry;
	try {
		const other = session();
		assert.equal(other.registry.tasks.size, 0);
		const reloaded = session({ id: owner.id });
		assert.equal(reloaded.registry, owner.registry);
		assert.equal(globals[key], undefined);
		proc.exit(0);
		await clock.until(() => reloaded.sent.length === 1);
		assert.equal(owner.sent.length, 0);
		assert.equal(other.sent.length, 0);
	} finally {
		delete globals[key];
	}
});

it("a replacement in another session is safe during an old shutdown's grace period", async () => {
	const a = session();
	const first = procs.of(await start(a, "first"), a);
	first.ignoresTerm = true;
	const closing = a.shutdown("new");
	await clock.until(() => first.signals.length > 0);
	first.die();
	procs.nextPid = first.pid;
	const b = session();
	const replacement = procs.of(await start(b, "replacement"), b);
	await clock.settle(closing);
	assert.deepEqual(replacement.signals, []);
	await clock.settle(b.shutdown("quit"));
	assert.deepEqual(replacement.signals, ["SIGTERM"]);
});
