// A PID can refer to different launches over time. All reuse is scripted on the fake port.
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";
import { processPort, setProcessPort } from "../src/port.ts";
import { getRegistry } from "../src/registry.ts";
import { clock, fixture, procs } from "./behaviour.ts";
import { resetRegistry, session, start } from "./harness.ts";

const shutdown = fc.constantFrom(...(["quit", "new", "fork", "resume"] as const));

function assertEmpty() {
	const registry = getRegistry();
	assert.equal(registry.tasks.size, 0);
	assert.equal(registry.groups.size, 0);
	assert.equal(registry.launching.size, 0);
	assert.equal(registry.poller, undefined);
	assert.equal(registry.limitTimer, undefined);
	assert.equal(registry.output, undefined);
}

it("only the current launch owns a reused PID, across every exit path and reload", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.constantFrom("exit", "leftover", "unknown", "kill"),
			fc.boolean(),
			fc.boolean(),
			shutdown,
			async (how, reload, own, reason) => {
				try {
					const { s, task, proc } = await fixture();
					if (how === "exit" || how === "leftover") proc.exit(7, { child: how === "leftover" });
					if (how === "unknown") proc.die();
					await clock.settle(s.toolCall("bash_kill", { id: task.id }));
					assert.equal(proc.groupAlive(), false);
					const sent = [...proc.signals];
					if (reload) await s.shutdown("reload");
					const current = reload ? session({ id: s.id }) : s;
					procs.nextPid = proc.pid;
					if (!own) proc.spawnChild(); // unrelated process now holds this PID
					const replacement = own ? procs.of(await start(current, "replacement")) : undefined;
					const again = await clock.settle(current.toolCall("bash_kill", { id: task.id }));
					assert.equal((again.structuredContent as { outcome: string }).outcome, "finished");
					assert.deepEqual(replacement?.signals ?? [], []);
					await clock.settle(current.shutdown(reason));
					assert.deepEqual(proc.signals, sent);
					if (replacement) {
						assert.deepEqual(replacement.signals, ["SIGTERM"]);
						assert.equal(replacement.groupAlive(), false);
					}
					assertEmpty();
				} finally {
					resetRegistry();
				}
			},
		),
		{ seed: 47001, numRuns: 64 },
	);
});

it("overlapping kills and shutdown share one escalation, including for leftover children", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.boolean(),
			fc.boolean(),
			fc.boolean(),
			fc.integer({ min: 1, max: 5 }),
			shutdown,
			async (left, ignores, stuck, count, reason) => {
				try {
					const { s, task, proc } = await fixture();
					proc.ignoresTerm = ignores;
					proc.unkillable = stuck;
					if (left) proc.exit(5, { child: true });
					const requests = Array.from({ length: count }, () => s.toolCall("bash_kill", { id: task.id }));
					const [results] = await clock.settle(Promise.all([Promise.all(requests), s.shutdown(reason)]));
					assert.deepEqual(proc.signals, ignores ? ["SIGTERM", "SIGKILL"] : ["SIGTERM"]);
					const successful = left ? "cleared" : "killed";
					const failed = left ? "leftover-stuck" : "stuck";
					for (const result of results) {
						const { outcome } = result.structuredContent as { outcome: string };
						assert.equal(outcome, ignores && stuck ? failed : successful);
					}
					assert.equal(proc.groupAlive(), ignores && stuck);
					assert.equal(s.sent.length, 0);
					assertEmpty();
				} finally {
					resetRegistry();
				}
			},
		),
		{ seed: 47002, numRuns: 48 },
	);
});

it("a replacement launched during the old TERM grace period never receives its escalation", async () => {
	const { s, task, proc } = await fixture();
	const killing = s.toolCall("bash_kill", { id: task.id });
	assert.deepEqual(proc.signals, ["SIGTERM"]);
	assert.equal(proc.groupAlive(), false);
	procs.nextPid = proc.pid;
	const replacement = procs.of(await start(s, "new owner"));
	await clock.settle(killing);
	assert.deepEqual(replacement.signals, []);
	assert.equal(replacement.groupAlive(), true);
	await clock.settle(s.shutdown("quit"));
	assert.deepEqual(replacement.signals, ["SIGTERM"]);
});

it("a spawn resolving during shutdown leaves no live group, timer or pending output", async () => {
	for (const reason of ["quit", "new", "resume", "fork"] as const) {
		const s = session();
		let ending: Promise<void> | undefined;
		procs.duringLaunch = () => {
			ending = s.shutdown(reason);
		};
		await clock.settle(start(s, "late"));
		assert.ok(ending);
		await clock.settle(ending);
		assertEmpty();
		assert.deepEqual(procs.all.at(-1)?.signals, ["SIGTERM"]);
	}
});

it("an exiting wrapper is never mistaken for a leftover during the 200 ms wait", async () => {
	await fc.assert(
		fc.asyncProperty(fc.integer({ min: 1, max: 199 }), async (delay) => {
			const { s, task, proc } = await fixture();
			proc.write(`\n__PI_BG_EXIT__:${task.nonce}:0\n`);
			setTimeout(() => proc.die(), delay);
			const call = s.toolCall("bash_kill", { id: task.id });
			// Step through every probe. A single large jump masks an early signal.
			for (let t = 0; t < 200; t += 10) await clock.tickMs(10);
			const result = await clock.settle(call);
			assert.equal((result.structuredContent as { outcome: string }).outcome, "finished");
			assert.deepEqual(proc.signals, []);
			await clock.settle(s.shutdown("quit"));
		}),
		{ seed: 47003, numRuns: 24 },
	);
});

it("a failed kill does not suppress a later natural completion", async () => {
	const { s, task, proc } = await fixture();
	const port = processPort();
	setProcessPort({
		...port,
		signalGroup: () => {
			throw new Error("signal failed");
		},
	});
	try {
		await assert.rejects(clock.settle(s.toolCall("bash_kill", { id: task.id })), /signal failed/);
	} finally {
		setProcessPort(port);
	}
	proc.exit(8, { child: true });
	await clock.tick(2);
	assert.equal(s.sent.length, 1);
	assert.match(s.sent[0].message.content, /exited \(code 8\)/);
});

it("reloading the PID-only registry preserves live groups and the old empty group guard", async () => {
	const { s, task, proc } = await fixture();
	proc.exit(0);
	await clock.settle(s.toolCall("bash_kill", { id: task.id }));
	const live = procs.of(await start(s, "live"));
	const registry = getRegistry();
	// Model a registry handed over by the previous extension. All task fields except group survive.
	for (const entry of registry.tasks.values()) Reflect.deleteProperty(entry, "group");
	Object.assign(registry, { groups: new Set([proc.pid, live.pid]), emptyGroups: new Set([proc.pid]) });
	proc.spawnChild();
	const fresh = session({ id: s.id });
	await clock.settle(fresh.shutdown("quit"));
	assert.deepEqual(proc.signals, []);
	assert.deepEqual(live.signals, ["SIGTERM"]);
	assertEmpty();
});

it("aborting an old foreground call cannot forget or stop a newer launch with the same PID", async () => {
	const s = session();
	const turn = new AbortController();
	const call = s.toolCall("bash", { command: "foreground" }, turn.signal);
	await clock.until(() => getRegistry().foreground.size === 1);
	const previous = procs.all[0];
	previous.die();
	procs.nextPid = previous.pid;
	const replacement = procs.of(await start(s, "replacement"));
	turn.abort();
	await assert.rejects(clock.settle(call), /aborted/);
	assert.deepEqual(replacement.signals, []);
	await clock.settle(s.shutdown("new"));
	assert.deepEqual(replacement.signals, ["SIGTERM"]);
});
