// Registry operations always target one session, including timer callbacks.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { type Delivery, discardCompletions, queueCompletion } from "./completion.ts";
import { debug, debugError, exitFields, taskFields } from "./debug.ts";
import type { GzipIndex } from "./gzip.ts";
import { removeHold } from "./holds.ts";
import { groupAlive, killGroup, type ProcessGroup } from "./kill.ts";
import type { LaunchOptions } from "./launch.ts";
import { appendLimitMarker, archive, overLogLimit } from "./logs.ts";
import { locateMarker, type Marker } from "./logview.ts";
import { processPort } from "./port.ts";
import { getRegistry, type Registry, registerGroup, sessions } from "./session.ts";
import { WATCH_POLL_BYTES, WATCH_POLL_MS, type Watch } from "./watch.ts";
import { finalizeOutput, outputPending, pumpOutput } from "./watch-events.ts";
import { scheduleWidget, stopWidget } from "./widget.ts";

export { getRegistry, type Registry } from "./session.ts";
/** How often the poller looks at running tasks. */
export const POLL_MS = 2000;
/** How often the stat-only log-limit check runs: fast enough that a runaway writes little past the limit. */
const LOG_LIMIT_MS = 250;
/** Failed log reads in a row, with the pid dead, after which the exit is called unknown. */
const READ_FAILURES_LIMIT = 5;

/** `killed` carries a `reason`; the rest end by themselves. */
export type TaskState = "running" | "exited" | "exit-unknown" | "killed";

/**
 * Why the registry killed a task. A kill takes the wrapper down with the group, so
 * no marker is written: the registry records the reason itself, and the log's
 * marker stays digits-only.
 */
export type KillReason = "killed by agent" | "killed by user" | "timed out" | "log limit passed";

type StopResult = "killed" | "gone" | "stuck";

export type Task = {
	id: string;
	ownerSessionId: string;
	terminalToken: string;
	terminalObserved: boolean;
	/** Included in any request, even one later aborted; distinct from committed observation. */
	terminalSeen?: boolean;
	/** Per-task delivery survives batching and reload until request observation. */
	completion?: Delivery;
	/** Active waits and unobserved wait results delay ordinary delivery. */
	waiters?: number;
	archiving?: boolean;
	archivedWriteMs?: number;
	finishOrder?: number;
	holdId?: string;
	killCallId?: string;
	/** Prior successful top-level results can arrive out of order while the hold is pending. */
	priorKillCalls?: Set<string>;
	watch?: Watch;
	command: string;
	cwd: string;
	logPath: string;
	gzipIndex?: GzipIndex;
	readonly pid: number;
	group: ProcessGroup;
	/** Random per task; only the wrapper knows it, so only its marker line counts. */
	nonce: string;
	/** Where the marker was found, once it has been. */
	marker?: Marker;
	/** Where the poller wrote the log-limit marker, so the view can cut it out. */
	limitMarker?: { start: number; end: number };
	/** Where the next marker search starts in the log. */
	scanFrom: number;
	startedAt: number;
	endedAt?: number;
	state: TaskState;
	exitCode?: number;
	/** Set when `state` is `killed`. */
	reason?: KillReason;
	/** When the poller kills the task: `startedAt` plus the background call's `timeout`. */
	deadline?: number;
	/** The group kill in progress, so a second request joins it. */
	killing?: Promise<StopResult>;
	/** Where `bash_output` will next read; the completion tail never moves it. */
	readPosition: number;
	/** Serialize cursor reads across asynchronous regex work and reloads. */
	cursorQueue?: Promise<void>;
	/** The last output page preceded discovery of the exit marker. */
	readBeforeMarker?: boolean;
	notified: boolean;
	/** Consecutive polls that failed to read the log for a reason other than it being missing. */
	readFailures: number;
	/** The `bash` call that started the task or was moved into it, whose row shows its timer. */
	toolCallId?: string;
};

/**
 * Start a task through the process port and remember its group for the session-end kill.
 * The gate lets `endSession` wait for a spawn under way and then kill it too.
 */
export async function launchGroup(registry: Registry, options: LaunchOptions): Promise<ProcessGroup> {
	if (registry.ending) throw new Error("Session is shutting down.");
	let open!: () => void;
	const gate = new Promise<void>((resolve) => (open = resolve));
	registry.launching.add(gate);
	try {
		let group: ProcessGroup | undefined;
		let exited = false;
		const onExit = () => {
			exited = true;
			if (!group) return;
			group.exited = true;
			const task = group.taskId && registry.tasks.get(group.taskId);
			if (task && task.group === group) registry.onExit?.(task);
		};
		const pid = await processPort().launch({ ...options, onExit });
		group = registerGroup(registry, pid);
		group.exited = exited;
		return group;
	} finally {
		registry.launching.delete(gate);
		open();
	}
}

/** Stop remembering a group for the session-end kill: the foreground call it led ended (leftovers, if any, are no longer tracked, as with Pi's own bash). */
export function forgetGroup({ groups }: Registry, group: ProcessGroup): void {
	if (groups.get(group.pid) === group) groups.delete(group.pid);
}

/**
 * The session is over (quit, new, resume, fork; not reload): kill the group of every task,
 * finished ones included since a `server &` outlives its command, and of every foreground
 * command in flight, after any spawn under way has resolved. The tasks are then forgotten:
 * they belonged to the session that ended, and their completion is never reported.
 */
export async function endSession(registry: Registry): Promise<void> {
	registry.ending = true;
	stopWidget(registry);
	for (const subscriber of registry.subscribers ?? []) subscriber();
	for (const collection of registry.collections ?? []) collection.finish(false);
	registry.onExit = undefined;
	discardCompletions(registry);
	stopTimers(registry);
	while (registry.launching.size > 0) await Promise.all(registry.launching);
	stopTimers(registry); // adoption of a pending launch can have restarted them
	const tasks = [...registry.tasks.values()];
	// No completion may leak into the next session from a kill still in flight
	// (a /bg pick or a deadline kill), so mark every task reported before clearing.
	for (const task of tasks) {
		task.notified = true;
		if (task.holdId !== undefined) {
			try {
				removeHold(task.ownerSessionId, task.holdId);
			} catch (error) {
				debugError("hold-cleanup", error, { task: task.id });
			}
		}
	}
	registry.output = undefined;
	const groups = [...registry.groups.values()].filter((group) => !group.empty);
	registry.tasks.clear();
	updateFooter(registry);
	debug("session-end", { tasks: tasks.length, groups: groups.map((group) => group.pid) });
	const killed = await Promise.allSettled(groups.map((group) => killGroup(group)));
	registry.groups.clear();
	if (sessions().get(registry.sessionId) === registry) sessions().delete(registry.sessionId);
	for (const result of killed) if (result.status === "rejected") debugError("session-end-kill", result.reason);
}

/** A fresh load: use this `pi` and context from now on, and replace the poller. */
export function attach(pi: ExtensionAPI, ctx: ExtensionContext): Registry {
	const registry = getRegistry(ctx.sessionManager.getSessionId());
	registry.ctx = ctx;
	if (registry.pi !== pi) {
		registry.pi = pi;
		registry.onExit = (task) => wrapperExited(registry, task);
		stopTimers(registry);
		ensurePoller(registry);
	}
	return registry;
}

/** Exit events only prompt reconciliation. The marker remains authoritative.
 * Explicit stops own their outcome, even if the wrapper exits during grace. */
function wrapperExited(registry: Registry, task: Task): void {
	if (registry.ending || task.killing) return;
	try {
		refresh(registry, task);
		if (task.notified && task.reason !== "killed by agent") archive(registry, task);
	} catch (error) {
		debugError("wrapper-exit", error, taskFields(task));
	}
}

export function runningCount(registry: Registry): number {
	let running = 0;
	for (const task of registry.tasks.values()) if (task.state === "running") running++;
	return running;
}

/** Footer: `bg: N` while N > 0 tasks run, cleared at 0. A stale context must not break the caller. */
export function updateFooter(registry: Registry): void {
	try {
		const running = runningCount(registry);
		if (running) scheduleWidget(registry);
		registry.ctx?.ui.setStatus("bg", running > 0 ? `bg: ${running}` : undefined);
	} catch (error) {
		debugError("footer", error);
		// the context went stale (session replaced or reloaded); the next update redraws
	}
}

export { makeTask, type Reservation, release, reserve, startTask } from "./task.ts";

/** Register a running task: it shows in the footer and the list, and the poller reports its end. */
export function adopt(registry: Registry, task: Task): Task {
	registry.tasks.set(task.id, task);
	task.group.taskId = task.id;
	debug("task-start", { ...taskFields(task), cwd: task.cwd, deadline: task.deadline });
	updateFooter(registry);
	ensurePoller(registry);
	if (task.group.exited) wrapperExited(registry, task);
	return task;
}

function stopTimers(registry: Registry): void {
	if (registry.poller !== undefined) clearInterval(registry.poller);
	registry.poller = undefined;
	stopLimitTimer(registry);
	stopWatchTimer(registry);
	if (registry.watchKick !== undefined) clearTimeout(registry.watchKick);
	registry.watchKick = undefined;
}

function stopLimitTimer(registry: Registry): void {
	if (registry.limitTimer !== undefined) clearInterval(registry.limitTimer);
	registry.limitTimer = undefined;
}

function stopWatchTimer(registry: Registry): void {
	if (registry.watchTimer !== undefined) clearInterval(registry.watchTimer);
	registry.watchTimer = undefined;
}

function hasActiveWatch(registry: Registry): boolean {
	for (const task of registry.tasks.values()) if (task.watch?.state === "active") return true;
	return false;
}

/** Reconcile watched tasks, scan within the per-tick budget, and deliver one batch. */
function checkWatches(registry: Registry): void {
	for (const task of registry.tasks.values()) {
		if (task.watch?.state !== "active") continue;
		try {
			refresh(registry, task);
		} catch (error) {
			debugError("refresh", error, taskFields(task));
		}
	}
	try {
		pumpOutput(registry, WATCH_POLL_BYTES);
	} catch (error) {
		debugError("watch-delivery", error);
	}
	if (!hasActiveWatch(registry)) stopWatchTimer(registry);
}

function ensureWatchTimer(registry: Registry): void {
	if (!hasActiveWatch(registry)) {
		stopWatchTimer(registry);
		return;
	}
	if (registry.watchTimer !== undefined) return;
	registry.watchTimer = setInterval(() => checkWatches(registry), WATCH_POLL_MS);
	registry.watchTimer.unref();
}

export function ensurePoller(registry: Registry): void {
	if (registry.ending) return;
	if (registry.poller === undefined && hasPending(registry)) {
		registry.poller = setInterval(() => poll(registry), POLL_MS);
		registry.poller.unref();
	}
	if (registry.limitTimer === undefined && runningCount(registry) > 0) {
		registry.limitTimer = setInterval(() => checkLogLimits(registry), LOG_LIMIT_MS);
		registry.limitTimer.unref();
	}
	ensureWatchTimer(registry);
}

/** A stat-only check, faster than the poller, so a runaway is killed just past the limit instead of a whole tick past it. */
function checkLogLimits(registry: Registry): void {
	for (const task of registry.tasks.values()) {
		if (task.state !== "running" || task.killing !== undefined) continue;
		checkLimit(registry, task);
	}
	if (runningCount(registry) === 0) stopLimitTimer(registry);
}

/** A task the poller still has work for: running, or ended and not yet reported. */
function hasPending(registry: Registry): boolean {
	for (const task of registry.tasks.values())
		if (task.state === "running" || (!task.notified && !registry.output?.paused && !task.waiters)) return true;
	return outputPending(registry);
}

/** Settle a running task if its marker appeared or its pid is gone. Every observer uses the same settlement path. */
export function refresh(registry: Registry, task: Task): void {
	if (task.state !== "running" || task.killing !== undefined) return;
	// Liveness first: the wrapper writes the marker before it exits, so a
	// dead pid with no marker after this read really is an unknown exit.
	const alive = !task.group.exited && !task.group.empty && processPort().pidAlive(task.pid);
	let marker: Marker | undefined;
	let unreadable = false;
	try {
		marker = locateMarker(task);
		task.readFailures = 0;
	} catch (error) {
		debugError("locate-marker", error, { ...taskFields(task), alive, failures: task.readFailures + 1 });
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			// A missing log means the exit can no longer be known. Any other failure may pass:
			// wait it out while the pid lives, and give up only after several in a row with it dead.
			task.readFailures++;
			if (alive || task.readFailures < READ_FAILURES_LIMIT) return;
		}
		unreadable = true;
	}
	if (marker === undefined && alive && !unreadable) return;
	settleTask(registry, task, marker);
	// Remember the first observation of an empty group, including exits without a marker.
	groupAlive(task.group);
	debug("task-exit", { ...exitFields(task), by: "refresh" });
}

/** Record the first outcome once, whichever observer found it. */
function settleTask(registry: Registry, task: Task, marker?: Marker, reason?: KillReason): void {
	if (task.state !== "running") return;
	task.endedAt = Date.now();
	task.finishOrder = registry.finishCount = (registry.finishCount ?? 0) + 1;
	if (marker !== undefined) {
		task.state = "exited";
		task.exitCode = marker.code;
	} else if (reason !== undefined) {
		task.state = "killed";
		task.reason = reason;
	} else {
		task.state = "exit-unknown";
	}
	updateFooter(registry);
	if (registry.ending) return;
	finalizeOutput(registry, task);
	queueCompletion(registry, task);
	for (const subscriber of registry.subscribers ?? []) subscriber(task);
}

/** All task views reconcile a snapshot before displaying it. */
export function refreshedTasks(registry: Registry): Task[] {
	const tasks = [...registry.tasks.values()];
	for (const task of tasks) {
		try {
			refresh(registry, task);
		} catch (error) {
			debugError("refresh", error, taskFields(task));
		}
	}
	return tasks;
}

/** One task's tick: settle it, enforce its deadline and the log limit, then report it if it ended and is unreported. */
function pollTask(registry: Registry, task: Task): void {
	if (task.killing !== undefined) return; // the kill reports it
	refresh(registry, task);
	if (task.state === "running") {
		if (checkLimit(registry, task)) return;
		if (task.deadline !== undefined && Date.now() >= task.deadline) {
			debug("deadline", { ...taskFields(task), deadline: task.deadline });
			// still running: the next tick asks again
			killTask(registry, task, "timed out", { notify: true }).catch((error) =>
				debugError("deadline-kill", error, taskFields(task)),
			);
		}
		return;
	}
	queueCompletion(registry, task);
}

/**
 * Stop a task's process group and record why. Resolves `finished` when the task had
 * already ended and left nothing (a marker the poller had not yet seen counts),
 * `gone` when its group was already gone with no marker, `killed` once it is gone,
 * `stuck` when it survived SIGKILL, `cleared` when what an ended task left running
 * was stopped, and `leftover-stuck` when that survived SIGKILL. With `notify` false
 * (the agent asked, so it knows) no completion message is sent; otherwise the normal
 * one is, once the group is gone.
 */
export async function killTask(
	registry: Registry,
	task: Task,
	reason: KillReason,
	options: { notify: boolean },
): Promise<StopResult | "finished" | "cleared" | "leftover-stuck"> {
	debug("kill-request", { ...taskFields(task), reason, notify: options.notify, joined: task.killing !== undefined });
	const suppress = !options.notify && !task.notified;
	const previous = task.completion;
	if (suppress) {
		task.notified = true;
		task.completion = undefined;
	}
	try {
		refresh(registry, task);
		if (task.killing !== undefined) return await task.killing;
		if (task.state === "running") return await stopOnce(registry, task, reason);
		const how = await killGroup(task.group, "leftovers");
		debug("kill", { ...exitFields(task), reason, leftovers: how === "gone" ? "none" : how });
		return how === "gone" ? "finished" : how === "stopped" ? "cleared" : "leftover-stuck";
	} catch (error) {
		// A failed tool call returned no terminal result. Still deliver a later exit.
		if (suppress && registry.tasks.get(task.id) === task) {
			task.notified = false;
			task.completion = previous;
			ensurePoller(registry);
		}
		throw error;
	}
}

/** The fast check and the poller must join the same stop as an explicit kill. */
function checkLimit(registry: Registry, task: Task): boolean {
	if (!overLogLimit(task)) return false;
	stopOnce(registry, task, "log limit passed").catch((error) => debugError("log-limit-kill", error, taskFields(task)));
	return true;
}

function stopOnce(registry: Registry, task: Task, reason: KillReason): Promise<StopResult> {
	task.killing ??= stopGroup(registry, task, reason).finally(() => {
		task.killing = undefined;
	});
	return task.killing;
}

/** Write the limit marker after the kill. A concurrent natural exit wins over the limit. */
function recordLimit(task: Task): Marker | undefined {
	try {
		appendLimitMarker(task);
	} catch (error) {
		debugError("limit-marker", error, taskFields(task));
	}
	try {
		return locateMarker(task);
	} catch (error) {
		debugError("locate-marker", error, taskFields(task));
		return undefined;
	}
}

/** Only a runaway log skips the grace period. All stops share settlement and notification. */
async function stopGroup(registry: Registry, task: Task, reason: KillReason): Promise<StopResult> {
	const limited = reason === "log limit passed";
	const how = await killGroup(task.group, limited ? "immediate" : "normal");
	const marker = limited ? recordLimit(task) : undefined;
	settleTask(registry, task, marker, how === "gone" ? undefined : reason);
	debug("kill", { ...exitFields(task), reason, outcome: how });
	return how === "stopped" ? "killed" : how;
}

/** One poller tick. A failure in one task never stops the others or the timer. */
function poll(registry: Registry): void {
	for (const task of registry.tasks.values()) {
		try {
			pollTask(registry, task);
		} catch (error) {
			debugError("poll", error, taskFields(task));
			// try again next tick
		}
	}
	try {
		pumpOutput(registry, 0);
	} catch (error) {
		debugError("watch-delivery", error);
	}
	if (!hasPending(registry)) stopTimers(registry);
}
