// Properties for the pre-release fixes and for the formatted and structured
// results that go to Pi, including callers through codemode.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { it } from "node:test";
import { stripTerminalSequences } from "@earendil-works/pi-tui";
import * as fc from "fast-check";
import { foregroundRuns } from "../src/foreground.ts";
import { OWNER_FILE } from "../src/launch.ts";
import { cleanupOldLogs } from "../src/logs.ts";
import { logTail, oneLine } from "../src/notify.ts";
import { clock, fixture, out, procs, resetScenario } from "./behaviour.ts";
import { getRegistry, gzipped, keys, session, start } from "./harness.ts";

const word = fc
	.array(fc.constantFrom("a", "7", "🌱", "α", "\t"), { minLength: 1, maxLength: 30 })
	.map((parts) => parts.join(""));

it("a deliberate promotion returns the original process and partitions the output without inventing an exit code", async () => {
	await fc.assert(
		fc
			.asyncProperty(
				fc.constantFrom("background", "shortcut", "waitFor"),
				word,
				fc.nat(128),
				fc.integer({ min: 1, max: 180000 }),
				async (how, prefix, split, ms) => {
					const s = session();
					const turn = new AbortController();
					const waitFor = how === "waitFor" ? "🌱ready" : undefined;
					const command = how === "shortcut" ? "sleep 300" : "producer";
					const call = s.toolCall("bash", { command, background: how === "background", waitFor }, turn.signal);
					const text = `${prefix}🌱ready`;
					const raw = Buffer.from(text);
					if (how !== "background") {
						await clock.until(() => foregroundRuns(getRegistry()).size === 1);
						const proc = procs.all.at(-1);
						assert.ok(proc);
						const at = split % raw.length;
						proc.write(raw.subarray(0, at));
						await clock.tickMs(ms);
						assert.equal(getRegistry().tasks.size, 0);
						proc.write(raw.subarray(at));
						if (how === "shortcut") s.shortcut("ctrl+shift+b");
					}
					const result = await clock.settle(call);
					const data = result.structuredContent as { task_id: string; output: string; truncated: boolean };
					assert.equal("exit_code" in data, false);
					assert.equal(data.truncated, false);
					assert.equal(data.output, how === "background" ? "" : text);
					const task = getRegistry().tasks.get(data.task_id);
					assert.ok(task);
					assert.equal(task.pid, procs.all.at(-1)?.pid);
					assert.equal(task.readPosition, Buffer.byteLength(data.output));
					turn.abort();
					const proc = procs.of(task.id);
					assert.deepEqual(proc.signals, []);
					if (how === "background") proc.write(raw);
					proc.write(" next\n");
					const remaining = await out(s, { id: task.id });
					assert.equal(data.output + (remaining.structuredContent as { output: string }).output, `${text} next`);
					proc.exit(4, { child: true });
					await clock.tick(2);
					assert.equal(s.sent.length, 1);
					assert.deepEqual(s.sent[0].options, { deliverAs: "steer", triggerTurn: true });
					assert.match(s.sent[0].message.content, /exited \(code 4\)/);
				},
			)
			.afterEach(resetScenario),
		{ seed: 22001, numRuns: 48 },
	);
});

it("one-line commands preserve up to 200 Unicode code points without cutting a surrogate pair", async () => {
	await fc.assert(
		fc.property(fc.integer({ min: 180, max: 205 }), word, (size, suffix) => {
			const command = `${"x".repeat(size)}🌱\n  ${suffix.trimStart()}`;
			const expected = Array.from(`${"x".repeat(size)}🌱 ⏎ ${suffix.trimStart()}`);
			const visible = expected.slice(0, 200).join("") + (expected.length > 200 ? "…" : "");
			assert.equal(oneLine(command), visible);
		}),
		{ seed: 9001, numRuns: 80 },
	);
});

/** Whole code points from the right, with no UTF-8 slice arithmetic from logTail. */
function suffixWithin(text: string, limit: number) {
	const kept: string[] = [];
	let left = limit;
	for (const unit of Array.from(text).reverse()) {
		left -= Buffer.byteLength(unit);
		if (left < 0) break;
		kept.push(unit);
	}
	return kept.reverse().join("");
}

it("completion tails respect both caps, preserve invalid input and leave the read cursor alone", async () => {
	await fc.assert(
		fc
			.asyncProperty(
				fc.integer({ min: 1, max: 27 }),
				fc.integer({ min: 1, max: 340 }),
				fc.boolean(),
				fc.boolean(),
				async (count, width, invalid, lf) => {
					const s = session();
					const id = await start(s, "command\n  continued");
					const task = getRegistry().tasks.get(id);
					assert.ok(task);
					const proc = procs.of(id);
					const text = "🌱x".repeat(width);
					const line = Buffer.concat([
						invalid ? Buffer.from([0x80, 0x81]) : Buffer.alloc(0),
						Buffer.from(`\x1b[32m${text}\x1b[0m\r`),
					]);
					const lines = Array.from({ length: count }, () => (invalid ? "��" : "") + text);
					for (let i = 0; i < count; i++) {
						proc.write(line);
						if (i + 1 < count || lf) proc.write("\n");
					}
					const expected = suffixWithin(lines.slice(-20).join("\n"), 4096);
					const cut = expected !== lines.join("\n");
					const before = task.readPosition;
					assert.deepEqual(logTail(task), { text: expected, cut });
					proc.exit(0);
					await clock.until(() => gzipped(s, id));
					assert.equal(s.sent.length, 1);
					const message = s.sent[0].message.content;
					assert.ok(message.includes("Command: command ⏎ continued\n"));
					assert.equal(message.includes("cut to the last 20 lines or 4 KiB"), cut);
					assert.ok(message.endsWith(`\n${expected}`));
					assert.equal(task.readPosition, before);
					assert.deepEqual(logTail(task), { text: expected, cut });
				},
			)
			.afterEach(resetScenario),
		{ seed: 5001, numRuns: 32 },
	);
});

it("cleanup removes only expired unregistered logs without a live owner", async () => {
	await fc.assert(
		fc
			.asyncProperty(
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.boolean(),
				fc.constantFrom(1, 6, 8, 30),
				async (live, tracked, compressed, foreign, days) => {
					const { s, task, proc } = await fixture();
					const owner = join(s.logDir(), OWNER_FILE);
					writeFileSync(owner, String(proc.pid));
					if (!live) proc.die();
					const name = foreign ? "foreign.log" : `${task.id}.log`;
					const path = join(s.logDir(), name + (compressed ? ".gz" : ""));
					writeFileSync(path, "payload");
					const mtime = new Date(Date.now() - days * 86400000);
					utimesSync(path, mtime, mtime);
					cleanupOldLogs(tracked ? [task] : []);
					const keep = live || foreign || tracked || days <= 7;
					assert.equal(existsSync(path), keep);
					if (keep) assert.equal(readFileSync(path, "utf8"), "payload");
					assert.equal(existsSync(owner), live);
				},
			)
			.afterEach(resetScenario),
		{ seed: 7001, numRuns: 64 },
	);
});

it("only crossing the byte limit triggers the fast check, and a concurrent exit wins even if gzip fails", async () => {
	const setting = process.env.PI_BG_BASH_LOG_LIMIT_BYTES;
	try {
		await fc.assert(
			fc
				.asyncProperty(
					fc.integer({ min: 1, max: 8192 }),
					fc.integer({ min: 1, max: 3000 }),
					fc.option(fc.nat(255)),
					fc.boolean(),
					async (limit, excess, exitCode, failGzip) => {
						process.env.PI_BG_BASH_LOG_LIMIT_BYTES = String(limit);
						const { s, task, proc } = await fixture();
						const archive = `${task.logPath}.gz`;
						if (failGzip) mkdirSync(archive);
						proc.write("x".repeat(limit));
						await clock.tickMs(250);
						assert.deepEqual(proc.signals, []);
						if (exitCode !== null) proc.onSignal = () => proc.exit(exitCode);
						proc.write("y".repeat(excess));
						await clock.tickMs(249);
						assert.deepEqual(proc.signals, []);
						await clock.tickMs(1);
						assert.deepEqual(proc.signals, ["SIGKILL"]);
						await clock.until(() => s.sent.length > 0, 1000);
						assert.equal(task.state, exitCode === null ? "killed" : "exited");
						assert.equal(task.exitCode, exitCode ?? undefined);
						await clock.until(() => s.registry.archives?.running === 0);
						assert.equal(existsSync(archive), true);
						assert.equal(gzipped(s, task.id), !failGzip);
						const result = await out(s, { id: task.id });
						assert.equal(
							(result.structuredContent as { output: string }).output,
							"x".repeat(limit) + "y".repeat(excess),
						);
						assert.doesNotMatch(s.sent[0].message.content, /__PI_BG_/);
						await clock.tick();
						assert.equal(s.sent.length, 1);
					},
				)
				.afterEach(resetScenario),
			{ seed: 7002, numRuns: 24 },
		);
	} finally {
		if (setting === undefined) delete process.env.PI_BG_BASH_LOG_LIMIT_BYTES;
		else process.env.PI_BG_BASH_LOG_LIMIT_BYTES = setting;
	}
});

it("unknown IDs always name bash_tasks and cannot move a live task's cursor or signal it", async () => {
	const { s, task, proc } = await fixture();
	proc.write("unread\n");
	await fc.assert(
		fc.asyncProperty(fc.nat(), async (n) => {
			const id = `missing-${n}`;
			for (const tool of ["bash_kill", "bash_output", "bash_watch"]) {
				await assert.rejects(s.toolCall(tool, { id }), new RegExp(`${id}.*bash_tasks`));
			}
			assert.equal(task.readPosition, 0);
			assert.deepEqual(proc.signals, []);
		}),
		{ seed: 5002, numRuns: 24 },
	);
});

it("/bg task selection, wrapped command rows and view-only reads stay independent of the log cursor", async () => {
	await fc.assert(
		fc
			.asyncProperty(fc.integer({ min: 1, max: 600 }), fc.boolean(), async (length, done) => {
				const s = session();
				const command = "x".repeat(length);
				const id = await start(s, command);
				const proc = procs.of(id);
				proc.write("body\n");
				if (done) proc.exit(0, { child: true });
				await clock.tick();
				s.dialogs.keys = [[keys.enter], ["q"], ["q"]];
				await s.command("bg");
				const screen = s.dialogs.screens[1];
				const rows = screen.slice(3, screen.indexOf("body"));
				assert.ok(screen[1].includes(id));
				assert.equal(rows.length, Math.min(4, Math.ceil(length / 80)));
				assert.equal(stripTerminalSequences(rows.join("")), length > 320 ? `${"x".repeat(319)}…` : command);
				assert.deepEqual(
					s.dialogs.customOptions.map((opt) => opt?.blocked?.kind),
					["question", undefined, "question"],
				);
				assert.equal(getRegistry().tasks.get(id)?.readPosition, 0);
				assert.deepEqual(proc.signals, []);
			})
			.afterEach(resetScenario),
		{ seed: 62001, numRuns: 24 },
	);
});
