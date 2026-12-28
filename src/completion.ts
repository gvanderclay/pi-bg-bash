// Settlement, delivery and observation are independent. A task's token stays
// with it if a retry is grouped with different neighbours after a queue clear.
import { debugError } from "./debug.ts";
import { completeHold } from "./holds.ts";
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
	registry.pending.add(task);
	offer(registry, task);
}

/** Recovery runs only after a known drain, a rejected send, or intentional resume. */
export function retryCompletions(registry: Registry, tasks: Iterable<Task> = registry.pending): void {
	if (registry.ending || registry.output?.paused || !registry.pi) return;
	for (const task of tasks) {
		if (eligible(task)) offer(registry, task);
	}
}

export function discardCompletions(registry: Registry): void {
	if (registry.completions) clearTimeout(registry.completions.timer);
	registry.completions = undefined;
	registry.pending.clear();
}

/** A kill result takes the place of the notification unless the tool fails. */
export function suppressCompletion(registry: Registry, task: Task): () => void {
	const previous = task.completion;
	task.notified = true;
	task.completion = undefined;
	registry.pending.delete(task);
	return () => {
		if (registry.tasks.get(task.id) !== task) return;
		task.notified = false;
		task.completion = previous;
		if (previous) registry.pending.add(task);
		else if (task.state !== "running") queueCompletion(registry, task);
	};
}

/** Nested results aren't in context. Observe the successful TOP-LEVEL codemode result. */
export function recordKill(registry: Registry, task: Task, toolCallId: string, outcome: string): void {
	// Agent-requested kills report through their tool result, never a later completion retry.
	task.completion = undefined;
	if (!["killed", "finished", "gone", "cleared"].includes(outcome)) return;
	const id = toolCallId.split("/")[0];
	if (task.holdId !== undefined && !task.terminalObserved && task.killCallId !== undefined && task.killCallId !== id) {
		task.priorKillCalls ??= new Set();
		task.priorKillCalls.add(task.killCallId);
	}
	task.killCallId = id;
	if (!task.terminalObserved) registry.pending.add(task);
}

function sawKill(task: Task, results: Set<string | undefined>): boolean {
	if (task.killCallId !== undefined && results.has(task.killCallId)) return true;
	for (const id of task.priorKillCalls ?? []) if (results.has(id)) return true;
	return false;
}

/** Observed results cannot replay, but holds still require a normal run end. */
export function observeTerminal(registry: Registry, task: Task): void {
	task.notified = true;
	task.terminalSeen = true;
	task.completion = undefined;
	registry.output?.candidates.add(task.terminalToken);
}

export function observeCompletions(registry: Registry, tokens: Set<string>, results: Set<string | undefined>): void {
	for (const task of registry.pending) {
		if (tokens.has(task.terminalToken) || sawKill(task, results)) observeTerminal(registry, task);
	}
}

export function finishCompletions(registry: Registry, candidates: Set<string>, normal: boolean): void {
	for (const task of registry.pending) {
		if (task.completion !== undefined) task.completion.rearm = task.completion.sent && !task.completion.appended;
		if (!normal || !candidates.has(task.terminalToken)) continue;
		try {
			if (task.holdId !== undefined) completeHold(task.ownerSessionId, task.holdId);
			task.terminalObserved = true;
			task.priorKillCalls = undefined;
			registry.pending.delete(task);
		} catch (error) {
			debugError("hold-complete", error, { task: task.id });
		}
	}
	candidates.clear();
}

export function rearmCompletions(registry: Registry): void {
	for (const task of registry.pending) {
		if (!task.completion?.rearm) continue;
		task.completion.sent = false;
		task.completion.rearm = false;
	}
}

export function completionPending(registry: Registry): boolean {
	for (const task of registry.pending) if (eligible(task)) return true;
	return false;
}
