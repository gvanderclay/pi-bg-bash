// Presentation limits must never change ownership or any reader's cursor.
import assert from "node:assert/strict";
import { afterEach, it, mock } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as fc from "fast-check";
import type { TaskData } from "../src/notify.ts";
import { taskActivity, visibleTasks } from "../src/visibility.ts";
import { clock, procs, resetScenario } from "./behaviour.ts";
import { keys, type Session, session, start, text } from "./harness.ts";

afterEach(() => {
	delete process.env.PI_BG_BASH_WIDGET;
	delete process.env.PI_BG_BASH_HINT;
});

async function history(s: Session, count: number): Promise<string[]> {
	const ids: string[] = [];
	for (let n = 0; n < count; n++) {
		const id = await start(s, n === 0 ? "Axe Query" : `job-${n}`);
		const proc = procs.of(id);
		proc.write(`result-${n}\n`);
		proc.exit(n % 3, { event: true });
		ids.push(id);
	}
	return ids;
}

async function list(
	s: Session,
	options: object = {},
): Promise<{ tasks: TaskData[]; hidden_count: number; message: string }> {
	const result = await s.toolCall("bash_tasks", options);
	const data = result.structuredContent as { tasks: TaskData[]; hidden_count: number };
	return { ...data, message: text(result) };
}

it("a thousand completed jobs cost ten rows and every ID is still addressable", async () => {
	const s = session();
	const ids = await history(s, 1000);
	const live = await start(s, "still working");
	const compact = await list(s);
	assert.equal(compact.hidden_count, 990);
	assert.deepEqual(
		compact.tasks.map((t) => t.task_id),
		[live, ...ids.slice(-10).reverse()],
	);
	assert.equal(compact.message.split("\n").length, 12);
	assert.match(compact.message, /990 older finished tasks hidden.*all: true/);
	const all = await list(s, { all: true });
	assert.equal(all.hidden_count, 0);
	assert.equal(all.tasks.length, 1001);
	assert.equal(all.tasks.at(-1)?.task_id, ids[0]);
	assert.doesNotMatch(all.message, /tasks hidden/);
	assert.match(text(await s.toolCall("bash_output", { id: ids[0] })), /result-0/);
	assert.match(text(await s.toolCall("bash_wait", { ids: [ids[1]] })), /exited \(code 1\)/);
	assert.match(text(await s.toolCall("bash_kill", { id: ids[2] })), /already/);
	assert.equal(s.registry.tasks.size, 1001);
});

it("the latest finish takes precedence over the latest start", async () => {
	const s = session();
	const slow = await start(s, "long");
	await clock.tickMs(2);
	const ids = await history(s, 10);
	await clock.tickMs(1);
	procs.of(slow).exit(99, { event: true });
	const compact = await list(s);
	assert.equal(compact.tasks[0].task_id, slow);
	assert.equal(compact.hidden_count, 1);
	assert.ok(!compact.tasks.some((task) => task.task_id === ids[0]));
	assert.match(compact.message, /1 older finished task hidden/);
});

it("the list toggles all tasks, searches hidden commands without activating shortcuts and preserves the filter", async () => {
	const s = session();
	await history(s, 15);
	const frame = (): void => {};
	s.dialogs.keys = [
		["a", frame, "a", frame, "/", "a", "X", "e", " ", "q", frame, keys.enter, keys.enter],
		[keys.escape],
		["a", frame, "/", "z", frame, keys.escape, frame, "q"],
	];
	await s.command("bg");
	const screens = s.dialogs.screens.map((lines) => lines.join("\n"));
	assert.match(screens[0], /5 older hidden/);
	assert.doesNotMatch(screens[0], /Axe Query/);
	assert.match(screens[1], /bg-1 \| exited.*\n.*Watch off.*\nAxe Query\nresult-0/);
	assert.match(screens[2], /1 matching/);
	const frames = s.dialogs.frames.map((lines) => lines.join("\n"));
	assert.match(frames[0], /all 15/);
	assert.match(frames[1], /5 older hidden/);
	assert.match(frames[2], /Axe Query/);
	assert.match(frames[3], /5 older hidden/);
	assert.match(frames[4], /No matching commands/);
	assert.match(frames[5], /5 older hidden/);
	assert.deepEqual(s.dialogs.confirms, []);
	assert.equal(s.registry.tasks.get("bg-1")?.readPosition, 0);
});

it("refreshes a filtered picker and shows live watch, deadline and output activity", async () => {
	const s = session();
	const id = await start(s, "compile", { timeout: 120 });
	await s.toolCall("bash_watch", { id });
	procs.of(id).write("hi\n");
	s.dialogs.keys = [
		["/", "c", keys.enter, () => mock.timers.tick(1000), keys.enter],
		[
			() => {
				procs.of(id).write("more\n");
				mock.timers.tick(1000);
			},
			keys.escape,
		],
		["q"],
	];
	await s.command("bg");
	assert.match(s.dialogs.frames[0].join("\n"), /1 matching/);
	assert.match(s.dialogs.screens[1][2], /Watch active .*deadline in 1m 59s .*3 B .*log updated/);
	assert.match(s.dialogs.frames[1][2], /Watch active .*deadline in 1m 58s .*8 B/);
	assert.equal(s.registry.tasks.get(id)?.readPosition, 0);
});

it("an archived log reports its original output size without the wrapper marker", async () => {
	const s = session();
	const [id] = await history(s, 1);
	const task = s.registry.tasks.get(id)!;
	await clock.until(() => !!task.gzipIndex);
	assert.match(taskActivity(task), /Watch off .*no deadline .*9 B .*log updated/);
	assert.equal(task.readPosition, 0);
});

it("RPC can expand the list and select an older task, while a headless list stays compact", async () => {
	const s = session();
	await history(s, 12);
	s.ctx.mode = "rpc";
	s.dialogs.confirm = false;
	s.dialogs.answer = (options) => options.at(-1);
	await s.command("bg");
	assert.equal(s.dialogs.selects[0].options.length, 11);
	assert.equal(s.dialogs.selects[1].options.length, 12);
	assert.deepEqual(s.dialogs.confirms, ["Stop what bg-1 left running?"]);
	s.ctx.hasUI = false;
	await s.command("bg");
	assert.match(s.dialogs.notices[0], /2 older finished tasks hidden/);
	assert.doesNotMatch(s.dialogs.notices[0], /Axe Query/);
});

it("the opt-in widget coalesces bursts, renders four sanitized previews, and clears once", async () => {
	process.env.PI_BG_BASH_WIDGET = "1";
	const s = session();
	const ids = await Promise.all(Array.from({ length: 6 }, (_, i) => start(s, `build ${i}`)));
	procs.of(ids[0]).write("old\n\x1b[31m318 tests passed\x1b[0m\r\n\n");
	procs.of(ids[1]).write("progress\t✓");
	procs.of(ids[2]).write("🌱".repeat(220));
	await clock.tickMs(999);
	assert.equal(s.widgets.length, 0);
	await clock.tickMs(1);
	assert.equal(s.widgets.length, 1);
	const widget = s.widgets[0];
	assert.equal(widget.placement, "belowEditor");
	const message = widget.content!.join("\n");
	assert.match(message, /Background tasks +6 running/);
	assert.match(message, /bg-1 +1\.0s +build 0\n +└ 318 tests passed/);
	assert.match(message, /progress +✓/);
	assert.match(message, /\(no output yet\)/);
	assert.match(message, /\+2 more running/);
	assert.doesNotMatch(message, /old|bg-5|\r|\t/);
	assert.ok(!message.includes("\x1b[31m"));
	assert.ok(widget.content!.every((line) => visibleWidth(line) <= 80));
	for (const id of ids.slice(0, 5)) procs.of(id).exit(0, { event: true, child: true });
	s.dialogs.width = 34;
	await clock.tickMs(999);
	assert.equal(s.widgets.length, 1);
	await clock.tickMs(1);
	assert.equal(s.widgets.length, 2);
	assert.match(s.widgets[1].content!.join("\n"), /bg-6/);
	assert.ok(s.widgets[1].content!.every((line) => visibleWidth(line) <= 34));
	procs.of(ids[5]).exit(0, { event: true, child: true });
	await clock.tick(2);
	assert.equal(s.widgets.length, 3);
	assert.equal(s.widgets[2].content, undefined);
	assert.equal(s.registry.widget, undefined);
	assert.ok([...s.registry.tasks.values()].every((t) => t.readPosition === 0));
	assert.match(text(await s.toolCall("bash_output", { id: ids[0] })), /old\n318 tests passed/);
});

it("the widget remains absent by default, outside the terminal, and for short jobs", async () => {
	for (const mode of ["tui", "rpc", "json", "print"] as const) {
		if (mode !== "tui") process.env.PI_BG_BASH_WIDGET = "1";
		const s = session();
		s.ctx.mode = mode;
		await start(s, "job");
		await clock.tickMs(1100);
		assert.deepEqual(s.widgets, []);
		assert.equal(s.registry.widget, undefined);
	}
	const ui = session();
	const id = await start(ui, "fast");
	procs.of(id).exit(0, { event: true });
	await clock.tickMs(1100);
	assert.deepEqual(ui.widgets, []);
	assert.equal(ui.registry.widget, undefined);
	const headless = session({ hasUI: false });
	await start(headless, "job");
	await clock.tickMs(1100);
	assert.deepEqual(headless.widgets, []);
});

it("the widget follows the owning session on reload and stops on shutdown", async () => {
	process.env.PI_BG_BASH_WIDGET = "1";
	const old = session();
	await start(old, "first job");
	const other = session();
	await start(other, "unrelated");
	await clock.tickMs(1000);
	await old.shutdown("reload");
	const fresh = session({ id: old.id });
	await fresh.emit("session_start", { reason: "reload" });
	await clock.tickMs(1000);
	assert.equal(old.widgets.length, 2);
	assert.equal(old.widgets.at(-1)?.content, undefined);
	assert.match(fresh.widgets[0].content!.join("\n"), /first job/);
	assert.doesNotMatch(other.widgets[1].content!.join("\n"), /first job/);
	await clock.settle(fresh.shutdown("quit"));
	assert.equal(fresh.widgets.at(-1)?.content, undefined);
	const oldCount = fresh.widgets.length;
	await clock.tick(2);
	assert.equal(fresh.widgets.length, oldCount);
	assert.ok(other.widgets.length > oldCount);
});

it("a stale widget context cannot prevent completion", async () => {
	process.env.PI_BG_BASH_WIDGET = "1";
	const s = session();
	const id = await start(s, "job");
	s.faults.staleUI = true;
	await clock.tickMs(1000);
	assert.equal(s.registry.widget, undefined);
	procs.of(id).exit(0, { event: true });
	await clock.tickMs(250);
	assert.equal(s.sent.length, 1);
});

it("PI_BG_BASH_HINT=0 hides only the shortcut hint", async () => {
	process.env.PI_BG_BASH_HINT = "0";
	process.env.PI_BG_BASH_WIDGET = "1";
	const s = session();
	const call = s.toolCall("bash", { command: "slow" });
	await clock.until(() => procs.all.length === 1);
	await clock.tick(2);
	assert.equal(s.widgets.length, 0);
	s.shortcut("ctrl+shift+b");
	await clock.settle(call);
	await clock.tickMs(1000);
	assert.equal(s.widgets.length, 1);
	assert.match(s.widgets[0].content!.join("\n"), /slow/);
});

it("selection always partitions running jobs and the newest ten terminal states", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(fc.option(fc.nat(64)), { minLength: 1, maxLength: 110 }), async (ends) => {
			resetScenario();
			const s = session();
			const id = await start(s, "seed");
			const task = s.registry.tasks.get(id)!;
			const tasks = ends.map((at, i) => ({
				...task,
				id: `id-${i}`,
				state: at === null ? ("running" as const) : ("exited" as const),
				endedAt: at ?? undefined,
				finishOrder: i,
			}));
			const { tasks: page, hidden } = visibleTasks(tasks);
			const running = tasks.filter((t) => t.state === "running");
			const ended = tasks
				.filter((t) => t.state === "exited")
				.reverse()
				.sort((a, b) => Number(b.endedAt) - Number(a.endedAt));
			assert.deepEqual(page, [...running, ...ended.slice(0, 10)]);
			assert.equal(hidden + page.length, tasks.length);
			assert.equal(visibleTasks(tasks, true).tasks.length, tasks.length);
		}),
		{ seed: 21304, numRuns: 45 },
	);
});
