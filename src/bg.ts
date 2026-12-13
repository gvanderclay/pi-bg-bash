// The `/bg` command. In the terminal UI it lists the tasks: enter shows a task's
// output, x kills the task after a confirmation, q or esc closes the list. In RPC mode,
// which has no custom components, a picked task is killed after a confirmation.
// Without a UI it prints the list.
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionCommandContext,
	type Theme,
} from "@earendil-works/pi-coding-agent";
import { type Component, matchesKey, type TUI, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

import { joinLines, logTail, oneLine, statusLine, taskLine } from "./notify.ts";
import { type Pick, type Selection, taskList } from "./picker.ts";
import { killTask, type Registry, refreshedTasks, type Task } from "./registry.ts";
import { type Listing, listingText, taskActivity, visibleTasks } from "./visibility.ts";

/** How often the open list and output view re-read the registry and the log. */
const REFRESH_MS = 1000;

async function rpcPick(registry: Registry, ctx: ExtensionCommandContext, result: Listing): Promise<void> {
	const lines = result.tasks.map(taskLine);
	const more = `Show ${result.hidden} older finished ${result.hidden === 1 ? "task" : "tasks"}`;
	if (result.hidden) lines.push(more);
	const choice = await ctx.ui.select("Background tasks (pick one to kill it)", lines);
	if (result.hidden && choice === more) {
		await rpcPick(registry, ctx, visibleTasks(refreshedTasks(registry), true));
		return;
	}
	const task = choice === undefined ? undefined : result.tasks[lines.indexOf(choice)];
	if (task) await confirmKill(registry, task, ctx);
}

export async function bgCommand(registry: Registry, ctx: ExtensionCommandContext): Promise<void> {
	const result = visibleTasks(refreshedTasks(registry));
	if (!result.tasks.length || !ctx.hasUI) return ctx.ui.notify(listingText(result), "info");
	if (ctx.mode !== "tui") {
		await rpcPick(registry, ctx, result);
		return;
	}
	const state: Selection = { all: false, query: "" };
	while (registry.tasks.size > 0) {
		const pick = await ctx.ui.custom<Pick | undefined>(
			(tui, theme, _keys, done) => taskList(registry, state, tui, theme, done),
			{ blocked: { kind: "question", message: "Choose a background task" } },
		);
		if (!pick) return;
		state.id = pick.task.id;
		if (pick.action === "kill") await confirmKill(registry, pick.task, ctx);
		else await ctx.ui.custom<void>((tui, theme, _keys, done) => outputView(pick.task, tui, theme, done));
	}
}

async function confirmKill(registry: Registry, task: Task, ctx: ExtensionCommandContext): Promise<void> {
	const title = task.state === "running" ? `Kill ${task.id}?` : `Stop what ${task.id} left running?`;
	if (!(await ctx.ui.confirm(title, oneLine(task.command)))) return;
	const outcome = await killTask(registry, task, "killed by user", { notify: true });
	if (outcome === "finished" || outcome === "gone")
		ctx.ui.notify(`Task ${task.id} had already finished; nothing was left running.`, "info");
	if (outcome === "cleared") ctx.ui.notify(`Task ${task.id}: stopped the processes it left running.`, "info");
	if (outcome === "leftover-stuck")
		ctx.ui.notify(`Task ${task.id}: the processes it left running survived SIGKILL and are still running.`, "warning");
}

/** Lines of chrome around the output besides the command: two borders, status, activity and hint. */
const CHROME = 5;

/** Most rows the command takes in the output view; a longer one is cut with …. */
const COMMAND_ROWS = 4;

/** The command wrapped to `width`, newlines shown as ⏎, cut to `COMMAND_ROWS` rows. */
function commandRows(command: string, width: number): string[] {
	const rows = wrapTextWithAnsi(joinLines(command), width);
	if (rows.length <= COMMAND_ROWS) return rows;
	return [...rows.slice(0, COMMAND_ROWS - 1), `${truncateToWidth(rows[COMMAND_ROWS - 1], width - 1, "")}…`];
}

/** The end of the task's log, scrollable, opened at the bottom and following the log while it is there. Never moves the read position. */
function outputView(task: Task, tui: TUI, theme: Theme, done: () => void): Component & { dispose(): void } {
	const read = (): { lines: string[]; cut: boolean } => {
		const { text, cut } = logTail(task, DEFAULT_MAX_LINES, DEFAULT_MAX_BYTES);
		return { lines: (text === "" ? "(no output)" : text).replace(/\t/g, "    ").split("\n"), cut };
	};
	let { lines, cut } = read();
	let activity = taskActivity(task);
	let rows: string[] = [];
	let command: string[] = [];
	let wrappedAt = 0;
	let top = Number.POSITIVE_INFINITY;
	// ponytail: fills the terminal less a little room for Pi's own rows; an overlay if that crowds them.
	const height = (): number => Math.max(3, tui.terminal.rows - CHROME - command.length - 2);
	const clamp = (): void => {
		top = Math.max(0, Math.min(top, rows.length - height()));
	};
	const timer = setInterval(() => {
		clamp();
		const atBottom = top >= rows.length - height();
		({ lines, cut } = read());
		activity = taskActivity(task);
		wrappedAt = 0; // render wraps the new lines
		if (atBottom) top = Number.POSITIVE_INFINITY;
		tui.requestRender();
	}, REFRESH_MS);
	return {
		capturesViewportInput: true,
		dispose: (): void => clearInterval(timer),
		render(width: number): string[] {
			if (width !== wrappedAt) {
				rows = lines.flatMap((line) => wrapTextWithAnsi(line, width));
				command = commandRows(task.command, width);
				wrappedAt = width;
			}
			clamp();
			const body = rows.slice(top, top + height());
			const where = `lines ${top + 1}–${top + body.length} of ${rows.length}${cut ? ", earlier output not shown" : ""}`;
			const border = theme.fg("accent", "─".repeat(width));
			return [
				border,
				truncateToWidth(theme.fg("accent", theme.bold(statusLine(task))), width),
				truncateToWidth(theme.fg("dim", activity), width),
				...command.map((row) => theme.fg("muted", row)),
				...body,
				truncateToWidth(theme.fg("dim", `${where} • ↑↓ pgup pgdn home end scroll • esc back`), width),
				border,
			];
		},
		invalidate(): void {
			wrappedAt = 0;
		},
		handleInput(data: string): void {
			clamp();
			if (matchesKey(data, "escape") || matchesKey(data, "enter") || matchesKey(data, "q")) {
				clearInterval(timer);
				done();
			} else if (matchesKey(data, "up")) top -= 1;
			else if (matchesKey(data, "down")) top += 1;
			else if (matchesKey(data, "pageUp")) top -= height();
			else if (matchesKey(data, "pageDown")) top += height();
			else if (matchesKey(data, "home")) top = 0;
			else if (matchesKey(data, "end")) top = Number.POSITIVE_INFINITY;
			tui.requestRender();
		},
	};
}
