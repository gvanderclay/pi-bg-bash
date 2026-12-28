// Interruptible waits subscribe to task transitions. Only steering needs a timer.
import { observeTerminal, retryCompletions } from "./completion.ts";
import { type TaskData, taskData, taskLine, watchSummary } from "./notify.ts";
import { ensurePoller, type Registry, reconcile, refresh, type Task } from "./registry.ts";

export const WAIT_IDS = 32;
export const DEFAULT_WAIT = 30;
export const MAX_WAIT = 300;
const INPUT_MS = 250;

type WaitOptions = { ids: string[]; mode?: "any" | "all"; timeout?: number };
type Reason = "completed" | "timeout" | "message";
export type WaitResult = {
	reason: Reason;
	waited_ms: number;
	completed: (TaskData & { watch_summary?: string })[];
	running: TaskData[];
};
export type Collection = { call: string; finish(observed: boolean): void };
type ResultMessage = { role?: string; toolCallId?: string; isError?: boolean };

function validate(registry: Registry, { ids, mode = "all", timeout = DEFAULT_WAIT }: WaitOptions): Task[] {
	if (!Array.isArray(ids) || ids.length < 1 || ids.length > WAIT_IDS || new Set(ids).size !== ids.length)
		throw new Error(`bash_wait requires 1–${WAIT_IDS} distinct task ids.`);
	if (mode !== "any" && mode !== "all") throw new Error('bash_wait mode must be "any" or "all".');
	if (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_WAIT)
		throw new Error(`bash_wait timeout must be greater than zero and at most ${MAX_WAIT} seconds.`);
	return ids.map((id) => {
		const task = registry.tasks.get(id);
		if (!task || task.ownerSessionId !== registry.sessionId)
			throw new Error(`Unknown task id in this session: ${id}. bash_tasks lists tasks.`);
		return task;
	});
}

function satisfied(tasks: Task[], any: boolean): boolean {
	const done = (task: Task): boolean => task.state !== "running";
	return any ? tasks.some(done) : tasks.every(done);
}

function interrupted(): Error {
	return new Error("bash_wait aborted. Waiting does not stop background tasks.");
}

function listen(registry: Registry, tasks: Task[], any: boolean, ms: number, signal?: AbortSignal): Promise<Reason> {
	if (satisfied(tasks, any)) return Promise.resolve("completed");
	const subscribers = registry.subscribers ?? new Set<(task?: Task) => void>();
	registry.subscribers = subscribers;
	const result = Promise.withResolvers<Reason>();
	let done = false;
	const finish = (reason: Reason | Error): void => {
		if (done) return;
		done = true;
		subscribers.delete(changed);
		clearInterval(input);
		clearTimeout(deadline);
		signal?.removeEventListener("abort", abort);
		if (reason instanceof Error) result.reject(reason);
		else result.resolve(reason);
	};
	const abort = (): void => finish(interrupted());
	const changed = (task?: Task): void => {
		if (!task) abort();
		else if (tasks.includes(task) && satisfied(tasks, any)) finish("completed");
	};
	const checkInput = (): void => {
		if (done) return;
		try {
			if (registry.ctx?.hasPendingMessages()) finish("message");
		} catch (error) {
			finish(error instanceof Error ? error : interrupted());
		}
	};
	const deadline = setTimeout(() => finish("timeout"), ms);
	const input = setInterval(checkInput, INPUT_MS);
	subscribers.add(changed);
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted || registry.ending) abort();
	else checkInput();
	return result.promise;
}

/** Multiple active waits and successful but unobserved calls can overlap.
 * Held tasks always keep their own completion and observation protocol. */
function reserve(tasks: Task[]): Task[] {
	const ordinary = tasks.filter((task) => task.holdId === undefined && !task.terminalSeen);
	for (const task of ordinary) task.waiters = (task.waiters ?? 0) + 1;
	return ordinary;
}

function release(registry: Registry, tasks: Task[]): void {
	for (const task of tasks) task.waiters = (task.waiters ?? 1) - 1;
	if (registry.ending || !tasks.some((task) => !task.waiters && task.completion?.sent === false)) return;
	retryCompletions(registry, tasks);
	ensurePoller(registry);
}

/** The top-level result is the only witness Pi puts in request context, even
 * when the wait was nested inside codemode. Until then suppression is provisional. */
function collect(registry: Registry, id: string, tasks: Task[], signal?: AbortSignal): void {
	const ordinary = reserve(tasks);
	if (!ordinary.length) return;
	const collections = registry.collections ?? new Set<Collection>();
	registry.collections = collections;
	const abort = (): void => collection.finish(false);
	const collection: Collection = {
		call: id.split("/")[0],
		finish(observed: boolean): void {
			if (!collections.delete(collection)) return;
			signal?.removeEventListener("abort", abort);
			if (observed) for (const task of ordinary) observeTerminal(registry, task);
			release(registry, ordinary);
		},
	};
	collections.add(collection);
	signal?.addEventListener("abort", abort, { once: true });
}

export function observeWaits(registry: Registry, messages: readonly ResultMessage[]): void {
	if (!registry.collections?.size) return;
	const results = new Map(messages.filter((m) => m.role === "toolResult").map((m) => [m.toolCallId, m]));
	for (const collection of registry.collections) {
		const result = results.get(collection.call);
		if (result) collection.finish(!result.isError);
	}
}

export function releaseUnseenWaits(registry: Registry): void {
	for (const collection of registry.collections ?? []) collection.finish(false);
}

/** Validate every ID before subscribing. Reconcile again at the boundary so
 * a marker that arrived before a missing exit event counts in partial results. */
export async function waitForTasks(
	registry: Registry,
	call: string,
	options: WaitOptions,
	signal?: AbortSignal,
): Promise<{ data: WaitResult; text: string }> {
	const started = Date.now();
	const tasks = validate(registry, options);
	if (signal?.aborted || registry.ending) throw interrupted();
	const active = reserve(tasks);
	try {
		// Subscribe before yielding: an outstanding scan will notify the waiter on settlement.
		for (const task of tasks) refresh(registry, task, "slice");
		const any = options.mode === "any";
		const remaining = (options.timeout ?? DEFAULT_WAIT) * 1000 - (Date.now() - started);
		const reason = await listen(registry, tasks, any, Math.max(0, remaining), signal);
		if (signal?.aborted || registry.ending) throw interrupted();
		await reconcile(registry, tasks);
		if (signal?.aborted || registry.ending) throw interrupted();
		const completed = tasks.filter((task) => task.state !== "running");
		const running = tasks.filter((task) => task.state === "running");
		const data: WaitResult = {
			reason: satisfied(tasks, any) ? "completed" : reason,
			waited_ms: Math.max(0, Date.now() - started),
			completed: completed.map((task) => ({
				...taskData(task),
				...(task.watch ? { watch_summary: watchSummary(task).join("\n") } : {}),
			})),
			running: running.map(taskData),
		};
		const text = [
			`Wait ended (${data.reason}) after ${data.waited_ms} ms.`,
			...tasks.flatMap((task) =>
				task.state === "running" ? [taskLine(task)] : [taskLine(task), ...watchSummary(task)],
			),
		].join("\n");
		collect(registry, call, completed, signal);
		return { data, text };
	} finally {
		release(registry, active);
	}
}
