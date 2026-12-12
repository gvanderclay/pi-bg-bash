// Independent delivery model. The two bits stand for a queued output batch and
// a held terminal. "Seen" survives an abort, "ready" needs a normal run end.
import assert from "node:assert/strict";
import { it } from "node:test";
import * as fc from "fast-check";
import { getRegistry } from "../src/registry.ts";
import { end, host, observe, ready, settle } from "./agent.ts";
import { clock, procs } from "./behaviour.ts";
import { resetRegistry, session, start } from "./harness.ts";

const output = 1;
const terminal = 2;
const outcomes = ["stop", "aborted", "error"] as const;
type Step = {
	seen: number;
	result: (typeof outcomes)[number];
	reload?: boolean;
	failSend?: boolean;
	lateAbort?: boolean;
};

async function checkTrace(steps: Step[]) {
	let s = session();
	host(s);
	const id = await start(s, "producer", { hold: true });
	const task = getRegistry().tasks.get(id);
	assert.ok(task);
	await s.toolCall("bash_watch", { id });
	const proc = procs.of(id);
	proc.write("record\n");
	await clock.tick();
	proc.exit(7, { child: true }); // no gzip in this model
	await clock.tick();
	const sent = structuredClone(s.sent.splice(0));
	assert.deepEqual(
		sent.map(({ message }) => message.customType),
		["pi-bg-bash-output", "pi-bg-bash"],
	);
	for (const entry of sent) assert.deepEqual(entry.options, { deliverAs: "steer", triggerTurn: true });
	const original = sent.map(({ message }) => ({ role: "custom", ...message }));
	let seen = 0;
	let committed = false;
	for (const step of steps) {
		await observe(
			s,
			original.filter((_, i) => step.seen & (1 << i)),
		);
		assert.equal(ready(s), committed);
		await end(s, step.result);
		seen |= step.seen;
		committed ||= Boolean(step.seen & terminal) && step.result === "stop";
		s.faults.failSend = step.failSend ?? false;
		await settle(s, step.lateAbort || step.result === "aborted");
		await clock.tick();
		assert.equal(ready(s), committed);
		assert.equal(task.terminalSeen === true, Boolean(seen & terminal));
		if (step.result !== "stop" || step.failSend || step.lateAbort) assert.equal(s.sent.length, 0);
		const retries = s.sent.splice(0);
		if (step.reload) {
			await s.shutdown("reload");
			s = session({ id: s.id });
		}
		s.faults.failSend = false;
		await s.emit("before_agent_start", { messageType: "user" });
		await clock.tick();
		retries.push(...s.sent.splice(0));
		assert.deepEqual(
			retries,
			sent.filter((_, i) => !(seen & (1 << i))),
		);
		assert.equal(getRegistry().output?.outstanding !== undefined, !(seen & output));
		assert.equal(task.readPosition, 0);
	}
}

async function trace(steps: Step[]) {
	try {
		await checkTrace(steps);
	} finally {
		resetRegistry();
	}
}

it("exhausts all 288 two-run observation, outcome and reload combinations", async () => {
	const cases = outcomes.flatMap((result) =>
		[0, output, terminal, output | terminal].map((seen) => ({ result, seen })),
	);
	for (const reload of [false, true])
		for (const first of cases)
			for (const second of cases) {
				const steps = [{ ...first, reload }, second];
				try {
					await trace(steps);
				} catch (cause) {
					throw new Error(JSON.stringify(steps), { cause });
				}
			}
});

it("preserves notification identity and hold readiness across longer runs with failed sends and late aborts", async () => {
	const step = fc.record({
		seen: fc.integer({ min: 0, max: 3 }),
		result: fc.constantFrom(...outcomes),
		reload: fc.boolean(),
		failSend: fc.boolean(),
		lateAbort: fc.boolean(),
	});
	await fc.assert(fc.asyncProperty(fc.array(step, { minLength: 3, maxLength: 9 }), trace), {
		seed: 41001,
		numRuns: 48,
	});
});

it("any successful kill result counts, even when nested, repeated or followed by an outer tool error", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.boolean(),
			fc.boolean(),
			fc.boolean(),
			fc.boolean(),
			fc.constantFrom(...outcomes),
			async (leftover, stuck, first, isError, result) => {
				try {
					const s = session();
					host(s);
					const id = await start(s, "held", { hold: true });
					const proc = procs.of(id);
					if (leftover) proc.exit(0, { child: true });
					proc.ignoresTerm = stuck;
					proc.unkillable = stuck;
					const kill = (call: string) =>
						clock.settle(s.tool("bash_kill").execute(call, { id } as never, undefined, undefined, s.ctx));
					await kill("first/1");
					proc.unkillable = false;
					await kill("second/3");
					const toolCallId = first ? "first" : "second";
					const message = { role: "toolResult", toolCallId, isError };
					await observe(s, [{ ...message, toolCallId: first ? "first/1" : "second/3" }]);
					await end(s);
					assert.equal(ready(s), false);
					await observe(s, [message]);
					await end(s, result);
					assert.equal(ready(s), (!first || !stuck) && result === "stop");
					await observe(s, [{ ...message, toolCallId: "second" }]);
					await end(s);
					assert.equal(ready(s), true);
					assert.equal(getRegistry().tasks.get(id)?.priorKillCalls, undefined);
					assert.equal(s.sent.length, 0);
				} finally {
					resetRegistry();
				}
			},
		),
		{ seed: 41002, numRuns: 60 },
	);
});
