// Behaviour tier: the bash row's timer for a call that started a background task.
import assert from "node:assert/strict";
import { beforeEach, it } from "node:test";

import { initTheme } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import * as fc from "fast-check";
import { clock, procs, resetScenario } from "./behaviour.ts";
import { getRegistry, type Session, session, start } from "./harness.ts";

/** The theme Pi passes; its own renderer draws through the global one `initTheme` sets up. */
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
beforeEach(() => {
	initTheme();
});

/** The bash row's result as plain lines, drawn by the tool's renderer with the context fields it reads. */
function rowLines(
	s: Session,
	text: string,
	context: { toolCallId: string; state: object; invalidate: () => void },
	isPartial = false,
) {
	const renderResult = s.tool("bash").renderResult;
	assert.ok(renderResult);
	const result = { content: [{ type: "text", text }], details: undefined };
	return renderResult(result, { expanded: false, isPartial }, theme, { durationMs: 1200, ...context } as never)
		.render(80)
		.map((line) => stripTerminalSequences(line).trim())
		.filter(Boolean);
}

it("a background call's row shows when the task started instead of Pi's Took, and redraws once, when the task ends", async () => {
	const s = session();
	const id = await start(s, "sleep 300");
	const task = getRegistry().tasks.get(id);
	assert.ok(task?.toolCallId);
	let invalidations = 0;
	const context = { toolCallId: task.toolCallId, state: {}, invalidate: () => invalidations++ };
	const lines = () => rowLines(s, `Started background task ${id}.`, context);

	const since = `Running since ${new Date(task.startedAt).toLocaleTimeString()}`;
	assert.deepEqual(lines(), [`Started background task ${id}.`, since]);
	// A redraw of a row scrolled off screen repaints Pi's whole screen, so a running row never redraws.
	await clock.advance(61_000);
	assert.equal(invalidations, 0);
	assert.equal(lines().at(-1), since);
	procs.of(id).exit(0);
	await clock.until(() => task.state !== "running");
	assert.match(lines().at(-1) ?? "", /^Exited \(code 0\) after 1m \ds$/);
	await clock.advance(5_000);
	assert.equal(invalidations, 1, "one redraw, when the task ends");
});

it("promotion stops the partial row clock and redraws only once at exit", async () => {
	const s = session();
	let draws = 0;
	const context = { toolCallId: "call-1", state: { startedAt: Date.now() }, invalidate: () => draws++ };
	const call = s.toolCall("bash", { command: "server", waitFor: "ready" });
	await clock.until(() => procs.all.length === 1);
	assert.match(rowLines(s, "starting", context, true).join("\n"), /Elapsed/);
	procs.all[0].write("ready\n");
	const result = await clock.settle(call);
	assert.match(rowLines(s, result.content[0].text, context).join("\n"), /Running since/);
	await clock.advance(2000);
	assert.equal(draws, 0);
	procs.all[0].exit(0, { event: true });
	await clock.advance(4000);
	assert.equal(draws, 1);
});

it("a row whose call started no task keeps Pi's own rendering", () => {
	const lines = rowLines(session(), "hi", { toolCallId: "other", state: {}, invalidate: () => {} });
	assert.ok(!lines.some((line) => line.startsWith("Running")), lines.join("\n"));
});

it("repeated renders never tick a running row and request exactly one refresh at the end", async () => {
	await fc.assert(
		fc
			.asyncProperty(
				fc.array(fc.integer({ min: 1, max: 61000 }), { minLength: 1, maxLength: 6 }),
				fc.nat(255),
				async (steps, code) => {
					const s = session();
					const id = await start(s, "job");
					const task = getRegistry().tasks.get(id);
					assert.ok(task?.toolCallId);
					let invalidations = 0;
					const context = { toolCallId: task.toolCallId, state: {}, invalidate: () => invalidations++ };
					const render = () => rowLines(s, "Started", context);
					const original = render();
					for (const elapsed of steps) {
						await clock.tickMs(elapsed);
						assert.deepEqual(render(), original);
						assert.equal(invalidations, 0);
					}
					procs.of(id).exit(code, { child: true });
					await clock.until(() => task.state === "exited");
					const finished = render();
					assert.ok(finished.at(-1)?.startsWith(`Exited (code ${code}) after `));
					await clock.tick(3);
					assert.deepEqual(render(), finished);
					assert.equal(invalidations, 1);
				},
			)
			.afterEach(resetScenario),
		{ seed: 33001, numRuns: 24 },
	);
});
