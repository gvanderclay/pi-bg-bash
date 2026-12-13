// Ordinary delivery, including transitions that happen before a poll tick.
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";
import { WINDOW_MS } from "../src/completion.ts";
import { MESSAGE_BYTES } from "../src/notify.ts";
import { end, host, observe, ready, settle } from "./agent.ts";
import { clock, procs, resetScenario } from "./behaviour.ts";
import { type Session, session, start, text } from "./harness.ts";

type Identity = { id: string; token: string; exitCode: number };
function identities(s: Session): Identity[] {
	return s.sent.flatMap(({ message }) => {
		const details = message.details as Identity & { tasks?: Identity[] };
		return details.tasks ?? [details];
	});
}

function assertDelivery(s: Session, expected: string[]): void {
	const ids = identities(s);
	assert.deepEqual(ids.map((item) => item.id).sort(), [...expected].sort());
	for (const item of ids) {
		const task = s.registry.tasks.get(item.id)!;
		assert.equal(item.token, task.terminalToken);
		assert.equal(item.exitCode, task.exitCode);
	}
	for (const [index, entry] of s.sent.entries()) {
		assert.ok(Buffer.byteLength(JSON.stringify(entry)) <= MESSAGE_BYTES);
		assert.deepEqual(entry.options, { deliverAs: "steer", triggerTurn: index === s.sent.length - 1 });
	}
}

it("opens a fixed 250 ms window from the first wrapper exit and freezes runtime immediately", async () => {
	const s = session();
	const [a, b, c] = await Promise.all(["a", "b", "c"].map((cmd) => start(s, cmd)));
	procs.of(a).exit(0, { event: true });
	const task = s.registry.tasks.get(a)!;
	assert.equal(task.endedAt, task.startedAt);
	assert.equal(s.statuses.at(-1)?.text, "bg: 2");
	await clock.tickMs(249);
	procs.of(b).exit(1, { event: true });
	assert.equal(s.sent.length, 0);
	await clock.tickMs(1);
	assert.equal(s.sent.length, 1);
	assertDelivery(s, [a, b]);
	assert.match(s.sent[0].message.content, /bg-1 \| exited \(code 0\) \| 0.0s \| a/);
	procs.of(c).exit(0, { event: true });
	await clock.tickMs(249);
	assert.equal(s.sent.length, 1);
	await clock.tickMs(1);
	assert.equal(s.sent.length, 2);
	assert.match(s.sent[1].message.content, /^Background task bg-3 finished/);
});

it("uses the same settlement if the wrapper exits before launch resolves, or the event repeats", async () => {
	const s = session();
	procs.duringLaunch = () => procs.all[0].exit(9, { event: true });
	const id = await start(s, "instant");
	procs.of(id).wrapperExit();
	await clock.tickMs(250);
	assertDelivery(s, [id]);
	await clock.tick(3);
	assert.equal(s.sent.length, 1);
});

it("reports eight outcomes and watch losses in one wake, saving tails for failures without moving cursors", async () => {
	const s = session();
	const ids = await Promise.all(Array.from({ length: 8 }, (_, i) => start(s, `build ${i}`)));
	await s.toolCall("bash_watch", { id: ids[0] });
	for (const [i, id] of ids.entries()) {
		procs.of(id).write(`progress-${i}\n\x1b[32mresult-${i}\x1b[0m\n`);
		procs.of(id).exit(i % 3, { event: true });
	}
	await clock.tickMs(250);
	assert.equal(s.sent.length, 1);
	assertDelivery(s, ids);
	assert.ok((s.registry.archives?.running ?? 0) <= 4);
	await clock.until(() => s.registry.archives?.running === 0);
	assert.ok([...s.registry.tasks.values()].every((task) => task.gzipIndex !== undefined));
	const content = s.sent[0].message.content;
	assert.match(content, /2 event lines after seq 0 were not delivered/);
	assert.ok(!content.includes("\x1b"));
	assert.doesNotMatch(content, /__PI_BG_/);
	for (const [i, id] of ids.entries()) {
		assert.equal(s.registry.tasks.get(id)?.readPosition, 0);
		assert.ok(content.includes(`${id} | exited (code ${i % 3}) | 0.0s | build ${i}`));
		assert.equal(content.includes(`result-${i}`), i % 3 !== 0);
		assert.ok(text(await s.toolCall("bash_output", { id })).includes(`result-${i}`));
	}
	await observe(s);
	await end(s);
	await settle(s);
	await clock.tick(2);
	assert.equal(s.sent.length, 1);
	assert.ok(
		[...s.registry.tasks.values()].every((task) => task.terminalSeen && task.terminalObserved && !task.completion),
	);
});

it("delivers held work at once and individually, even during an ordinary window", async () => {
	const s = session();
	host(s);
	const id = await start(s, "normal");
	const held = await start(s, "held", { hold: true });
	procs.of(id).exit(0, { event: true });
	procs.of(held).exit(1, { event: true });
	assertDelivery(s, [held]);
	assert.equal(ready(s), false);
	await observe(s);
	await end(s);
	await settle(s);
	assert.equal(ready(s), true);
	s.sent.splice(0);
	await clock.tickMs(250);
	assertDelivery(s, [id]);
});

async function bigBatch(s: Session) {
	const ids = await Promise.all(Array.from({ length: 32 }, (_, i) => start(s, `compile-${i} ${"🌱".repeat(201)}`)));
	for (const [i, id] of ids.entries()) {
		const proc = procs.of(id);
		proc.write(`hidden prefix\n${'\t"\\'.repeat(1500)}failure-${i}\n`);
		proc.exit(7, { event: true, child: true });
	}
	await clock.tickMs(WINDOW_MS);
	return ids;
}

it("bounds each encoded part and appends every part before the final trigger", async () => {
	const s = session();
	const ids = await bigBatch(s);
	assert.ok(s.sent.length > 1);
	assertDelivery(s, ids);
	const all = s.sent.map((entry) => entry.message.content).join("\n");
	for (let i = 0; i < ids.length; i++) assert.ok(all.includes(`failure-${i}`));
	assert.doesNotMatch(all, /hidden prefix|�/);
	await end(s);
	await settle(s);
	const last = s.sent.at(-1);
	s.sent.splice(0);
	await clock.tickMs(250);
	assert.equal(s.sent.length, 1);
	assert.deepEqual(s.sent[0].message.details, last?.message.details, "only the steer can have been cleared");
	assert.deepEqual(s.sent[0].message.content.split("\n").slice(1), last?.message.content.split("\n").slice(1));
});

it("retries only an unaccepted suffix after a partial send failure and reload", async () => {
	const s = session();
	const pi = s.registry.pi!;
	const original = pi.sendMessage;
	pi.sendMessage = (message, options) => {
		if (s.sent.length === 1) throw new Error("part two rejected");
		original(message, options);
	};
	const ids = await bigBatch(s);
	assert.equal(s.sent.length, 1);
	await s.shutdown("reload");
	const fresh = session({ id: s.id });
	await clock.tick(2);
	assert.ok(fresh.sent.length > 0);
	fresh.sent.unshift(...s.sent);
	assertDelivery(fresh, ids);
});

it("keeps the original deadline and delivers to the new registration on reload, discarding on shutdown", async () => {
	const old = session();
	const id = await start(old, "one");
	procs.of(id).exit(0, { event: true });
	await clock.tickMs(220);
	await old.shutdown("reload");
	const fresh = session({ id: old.id });
	await clock.tickMs(30);
	assert.equal(old.sent.length, 0);
	assertDelivery(fresh, [id]);
	const other = await start(fresh, "two");
	procs.of(other).exit(0, { event: true });
	await fresh.shutdown("quit");
	await clock.tick(3);
	assert.equal(fresh.sent.length, 1);
});

it("a user or provider stop pauses both a pending window and an unseen retry until intentional resume", async () => {
	for (const reason of ["aborted", "error"]) {
		const s = session();
		const id = await start(s, "first");
		const other = await start(s, "other");
		procs.of(id).exit(7, { event: true });
		await clock.tickMs(250);
		assertDelivery(s, [id]);
		s.sent.splice(0);
		procs.of(other).exit(4, { event: true });
		await end(s, reason);
		await settle(s, reason === "aborted");
		await clock.tick(3);
		assert.equal(s.sent.length, 0);
		await s.emit("before_agent_start", { messageType: "custom", message: { customType: "pi-bg-bash" } });
		await clock.tick(2);
		assert.equal(s.sent.length, 0);
		await s.emit("before_agent_start", { messageType: "user" });
		await clock.until(() => s.sent.length > 0);
		assertDelivery(s, [id, other]);
		assert.equal(s.sent.length, 1);
		await observe(s);
		await end(s, "aborted");
		await settle(s, true);
		await s.emit("before_agent_start", { messageType: "user" });
		await clock.tick(2);
		assert.equal(s.sent.length, 1);
	}
});

it("generated partial observations never replay an observed task or change token identity", async () => {
	await fc.assert(
		fc
			.asyncProperty(
				fc.array(fc.boolean(), { minLength: 2, maxLength: 16 }),
				fc.boolean(),
				fc.boolean(),
				async (observed, reload, fail) => {
					let s = session();
					const ids = await Promise.all(observed.map((_, i) => start(s, `job-${i}`)));
					for (const id of ids) procs.of(id).exit(7, { event: true, child: true });
					await clock.tickMs(250);
					const seen = identities(s).filter((_, i) => observed[i]);
					await observe(s, [{ role: "custom", customType: "pi-bg-bash", details: { tasks: seen } }]);
					s.sent.splice(0);
					s.faults.failSend = fail;
					await end(s);
					await settle(s);
					await clock.tickMs(250);
					if (fail) assert.equal(s.sent.length, 0);
					const original = s.sent.splice(0);
					if (reload) {
						await s.shutdown("reload");
						s = session({ id: s.id });
					}
					s.faults.failSend = false;
					await clock.tick(3);
					s.sent.unshift(...original);
					assertDelivery(
						s,
						ids.filter((_, i) => !observed[i]),
					);
				},
			)
			.afterEach(resetScenario),
		{ seed: 75002, numRuns: 40 },
	);
});
