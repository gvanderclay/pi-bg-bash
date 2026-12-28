// The `/bg` command. In the terminal UI it lists the tasks: enter shows a task's
// output, x kills the task after a confirmation, q or esc closes the list. In RPC mode,
// which has no custom components, a picked task is killed after a confirmation.
// Without a UI it prints the list.
import type { ExtensionCommandContext } from "@earendil-works/pi-coding-agent";

import { oneLine, taskLine } from "./notify.ts";
import { type Pick, type Selection, taskList } from "./picker.ts";
import { killTask, type Registry, refreshedTasks, type Task } from "./registry.ts";
import { outputView } from "./viewer.ts";
import { type Listing, listingText, visibleTasks } from "./visibility.ts";

// The editor shares its height with widgets and the footer. An overlay
// can use the terminal's dimensions even with a busy task widget below it.
// Pi centers overlays by default; anchor this one where /bg was typed.
const overlay = { overlay: true, overlayOptions: { width: "100%", anchor: "bottom-center" } } as const;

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
			{ ...overlay, blocked: { kind: "question", message: "Choose a background task" } },
		);
		if (!pick) return;
		state.id = pick.task.id;
		if (pick.action === "kill") await confirmKill(registry, pick.task, ctx);
		else await ctx.ui.custom<void>((tui, theme, _keys, done) => outputView(pick.task, tui, theme, done), overlay);
	}
}

async function confirmKill(registry: Registry, task: Task, ctx: ExtensionCommandContext): Promise<void> {
	const title = task.state === "running" ? `Kill ${task.id}?` : `Stop what ${task.id} left running?`;
	if (!(await ctx.ui.confirm(title, oneLine(task.command)))) return;
	const outcome = await killTask(registry, task, "killed by user", { notify: true });
	if (outcome === "finished" || outcome === "gone")
		ctx.ui.notify(`Task ${task.id} had already finished; nothing was left running.`, "info");
	if (outcome === "cleared") ctx.ui.notify(`Task ${task.id}: stopped the processes it left running.`, "info");
	if (outcome === "stuck") ctx.ui.notify(`Task ${task.id}: process group survived SIGKILL.`, "warning");
	if (outcome === "leftover-stuck")
		ctx.ui.notify(`Task ${task.id}: the processes it left running survived SIGKILL and are still running.`, "warning");
}
