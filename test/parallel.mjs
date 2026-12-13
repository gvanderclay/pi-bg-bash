// Release real wrappers together after all their handles are known. The
// deterministic provider counts actual requests and verifies their context.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fixture, toolCall, until } from "./runtime.mjs";

function command(index, large) {
	const code = large || index % 3 === 0 ? index + 1 : 0;
	const extra = large ? "printf '%02060d' 0; " : "";
	return `while [ ! -e go ]; do sleep 0.02; done; ${extra}echo result-${index}; exit ${code}`;
}

function blocker(pi, gate) {
	pi.registerTool({
		name: "probe_native", label: "blocked", description: "deterministic tool gap",
		exposure: "model-only", parameters: { type: "object", properties: {} },
		async execute() {
			await gate;
			return { content: [{ type: "text", text: "released" }], details: undefined };
		}
	});
}

function verifyContext(f, commands) {
	const messages = f.session.messages.filter(m => m.customType === "pi-bg-bash");
	const normalized = f.requests.at(-1).messages.flatMap(m => typeof m.content === "string" ? [m.content] :
		(m.content ?? []).map(part => part.text ?? "")).join("\n");
	for (const message of messages) assert.ok(normalized.includes(message.content), "all parts reached the model");
	const contents = messages.map(m => m.content).join("\n");
	const items = messages.flatMap(m => m.details.tasks ?? [m.details]);
	assert.equal(items.length, commands.length);
	assert.equal(new Set(items.map(item => item.token)).size, commands.length);
	for (const task of f.registry.tasks.values()) {
		const code = Number(/exit (\d+)$/.exec(task.command)[1]);
		const item = items.find(entry => entry.id === task.id);
		assert.equal(item.token, task.terminalToken);
		assert.equal(item.exitCode, code);
		assert.equal(task.exitCode, code);
		assert.ok(contents.includes(`${task.id} | exited (code ${code}) |`));
		assert.ok(contents.includes(task.command));
	}
	assert.deepEqual(f.errors, []);
	return messages.length;
}

export async function parallelJobs(count, { busy = false, clear = false, large = false } = {}) {
	const commands = Array.from({length: count}, (_, i) => command(i, large));
	const gate = Promise.withResolvers();
	const code = `const jobs = await Promise.all(${JSON.stringify(commands)}.map(command => tools.bash({command, background:true}))); text(jobs.map(j => j.task_id));`;
	const f = await fixture(pi => blocker(pi, gate.promise), n => {
		if (n === 1) return [toolCall("codemode", "parallel", { code })];
		if (busy && n === 2) return [toolCall("probe_native", "blocking", {})];
		return [];
	});
	const run = f.session.prompt("parallel builds");
	try {
		await until(() => f.requests.length >= 2, "parallel launch", 15000);
		if (!busy) await run;
		assert.equal(f.registry.tasks.size, count, JSON.stringify(f.session.messages.at(-2)).slice(0, 500));
		const before = f.requests.length;
		const start = Date.now();
		writeFileSync(join(f.directory, "go"), "");
		const tasks = [...f.registry.tasks.values()];
		await until(() => tasks.every(task => task.notified), "accepted completions", 10000);
		if (clear) f.session.clearQueue();
		gate.resolve();
		await run;
		await until(() => tasks.every(task => task.terminalSeen), "all tokens observed", 10000);
		await f.session.agent.waitForIdle();
		await delay(300);
		const parts = verifyContext(f, commands);
		const requests = f.requests.length - before;
		// Clearing the queue while a tool runs first gives Pi an ordinary tool-result turn.
		assert.equal(requests, clear ? 2 : 1, "one request containing all completions");
		if (!large) assert.equal(parts, 1);
		else assert.ok(parts > 1, "exercise multipart delivery");
		const ends = tasks.map(t => t.endedAt);
		return {
			jobs: count, parts, requests, release_to_request_ms: f.requestTimes.at(-1) - start,
			first_exit_to_request_ms: f.requestTimes.at(-1) - Math.min(...ends),
			exit_spread_ms: Math.max(...ends) - Math.min(...ends)
		};
	} finally {
		gate.resolve();
		await run;
		await f.close();
	}
}
