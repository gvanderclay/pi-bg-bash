// Settlement, delivery and observation are independent. A task's token stays
// with it if a retry is grouped with different neighbours after a queue clear.
import { debugError } from "./debug.ts";
import { archive } from "./logs.ts";
import { completionParts, MESSAGE_TYPE } from "./notify.ts";
import type { Registry, Task } from "./registry.ts";

export const WINDOW_MS = 250;
export type CompletionWindow = {
	tasks: Set<Task>;
	timer: ReturnType<typeof setTimeout>;
};

export type Delivery = {
	sent: boolean;
	/** Earlier multipart messages are appended to the transcript, outside the steering queue. */
	appended?: boolean;
	rearm?: boolean;
	content?: string;
	summary?: string;
};

function eligible(task: Task): boolean {
	return task.state !== "running" && !task.waiters && !task.terminalSeen && task.completion?.sent === false;
}

function markSending(tasks: Task[], triggerTurn: boolean): boolean[] {
	return tasks.map((task) => {
		const previous = task.notified;
		task.notified = true;
		if (task.completion) {
			task.completion.sent = true;
			task.completion.appended = !triggerTurn;
		}
		return previous;
	});
}

/** Mark before calling Pi, which may start a run synchronously. Only a
 * rejected part and the unsent suffix remain eligible after a throw. */
function send(registry: Registry, tasks: Task[]): void {
	const pi = registry.pi;
	if (!pi || registry.ending || registry.output?.paused) return;
	const parts = completionParts(tasks);
	for (const part of parts) {
		const triggerTurn = part === parts.at(-1);
		const previous = markSending(part.tasks, triggerTurn);
		try {
			pi.sendMessage(
				{ customType: MESSAGE_TYPE, content: part.content, display: true, details: part.details },
				{ deliverAs: "steer", triggerTurn },
			);
		} catch (error) {
			for (const [index, task] of part.tasks.entries()) {
				task.notified = previous[index];
				if (task.completion) task.completion.sent = false;
			}
			debugError("completion-send", error, { tasks: part.tasks.map((task) => task.id) });
			break;
		}
	}
}

function flush(registry: Registry, batch: CompletionWindow): void {
	if (registry.completions !== batch || registry.ending) return;
	registry.completions = undefined;
	const tasks = [...batch.tasks];
	try {
		send(registry, tasks.filter(eligible));
	} finally {
		for (const task of tasks) archive(registry, task);
	}
}

/** Start the fixed window on the first observed exit. Later exits never extend it. */
function offer(registry: Registry, task: Task): void {
	if (task.holdId !== undefined) {
		send(registry, [task]);
		archive(registry, task);
		return;
	}
	if (!registry.completions) {
		const batch: CompletionWindow = {
			tasks: new Set(),
			timer: setTimeout(() => flush(registry, batch), WINDOW_MS),
		};
		batch.timer.unref?.();
		registry.completions = batch;
	}
	registry.completions.tasks.add(task);
}

export function queueCompletion(registry: Registry, task: Task): void {
	if (registry.ending || task.notified || task.terminalSeen || task.completion) return;
	task.completion = { sent: false };
	offer(registry, task);
}

/** Recovery runs only after a known drain, a rejected send, or intentional resume. */
export function retryCompletions(registry: Registry, tasks: Iterable<Task> = registry.tasks.values()): void {
	if (registry.ending || registry.output?.paused || !registry.pi) return;
	for (const task of tasks) {
		if (eligible(task)) offer(registry, task);
	}
}

export function discardCompletions(registry: Registry): void {
	if (registry.completions) clearTimeout(registry.completions.timer);
	registry.completions = undefined;
}
