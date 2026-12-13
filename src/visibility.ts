// A presentation limit only. Every task stays addressable by ID.
import { statSync } from "node:fs";
import { formatRuntime, taskLine } from "./notify.ts";
import type { Task } from "./registry.ts";

export const RECENT = 10;
export type Listing = { tasks: Task[]; hidden: number };

function newestExit(a: Task, b: Task): number {
	return (b.endedAt ?? 0) - (a.endedAt ?? 0) || (b.finishOrder ?? 0) - (a.finishOrder ?? 0);
}

/** Filter the full history so even a single old match remains discoverable. */
export function visibleTasks(source: Iterable<Task>, all = false, filter = ""): Listing {
	const running: Task[] = [];
	const finished: Task[] = [];
	const needle = filter.toLowerCase();
	for (const task of source) {
		if (needle && !task.command.toLowerCase().includes(needle)) continue;
		if (task.state === "running") running.push(task);
		else finished.push(task);
	}
	running.sort((a, b) => b.startedAt - a.startedAt);
	finished.sort(newestExit);
	const recent = all || needle ? finished : finished.slice(0, RECENT);
	return { tasks: running.concat(recent), hidden: finished.length - recent.length };
}

export function listingText({ tasks, hidden }: Listing): string {
	if (tasks.length === 0) return "No background tasks.";
	const lines = tasks.map(taskLine);
	if (hidden)
		lines.push(
			`… ${hidden} older finished ${hidden === 1 ? "task" : "tasks"} hidden. Use bash_tasks({ all: true }) to list everything.`,
		);
	return lines.join("\n");
}

function activity(task: Task): string {
	try {
		const file = statSync(task.logPath);
		const physical = task.gzipIndex?.size ?? file.size;
		const cut = (marker?: { start: number; end: number }): number => (marker ? marker.end - marker.start : 0);
		const bytes = Math.max(0, physical - cut(task.marker) - cut(task.limitMarker));
		if (!bytes) return "no output";
		const written = task.archivedWriteMs ?? file.mtimeMs;
		const age = formatRuntime(Math.max(0, Date.now() - written));
		return `${bytes} B • log updated ${age} ago`;
	} catch {
		return "log unavailable";
	}
}

/** The log's last write can include the wrapper's final marker. */
export function taskActivity(task: Task): string {
	const watch = task.watch?.state ?? "off";
	const deadline = task.deadline === undefined ? "no deadline" : deadlineText(task.deadline, task.state === "running");
	return `Watch ${watch} • ${deadline} • ${activity(task)}`;
}

function deadlineText(deadline: number, running: boolean): string {
	if (!running) return `deadline ${new Date(deadline).toLocaleTimeString()}`;
	const remaining = deadline - Date.now();
	return remaining > 0 ? `deadline in ${formatRuntime(remaining)}` : "deadline passed";
}
