// Registry operations always target one session, including timer callbacks.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { discardCompletions, queueCompletion, suppressCompletion } from "./completion.ts";
import { debug, debugError, exitFields, taskFields } from "./debug.ts";
import { removeHold } from "./holds.ts";
import { groupAlive, killGroup, type ProcessGroup } from "./kill.ts";
import type { LaunchOptions } from "./launch.ts";
import { appendLimitMarker, archive, overLogLimit, removeTemporary } from "./logs.ts";
import { locateMarker, type Marker } from "./logview.ts";
import { processPort } from "./port.ts";
import { getRegistry, type Registry, registerGroup, sessions } from "./session.ts";
import type { KillReason, StopResult, Task } from "./task.ts";
import { WATCH_POLL_BYTES, WATCH_POLL_MS } from "./watch.ts";
import { finalizeOutput, outputPending, pumpOutput } from "./watch-events.ts";
import { scheduleWidget, stopWidget } from "./widget.ts";

export { getRegistry, type Registry } from "./session.ts";
export type { KillReason, Task, TaskState } from "./task.ts";
/** How often the poller looks at running tasks. */
export const POLL_MS = 2000;
/** Cadence for log limits and surviving process groups. */
const LOG_LIMIT_MS = 250;
/** Failed log reads in a row, with the pid dead, after which the exit is called unknown. */
const READ_FAILURES_LIMIT = 5;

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
			group.foregroundExit?.();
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

/** A reused PID may already refer to a different launch. */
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
	for (const task of tasks) retireTask(task);
	registry.output = undefined;
	const groups = [...registry.groups.values()].filter((group) => !group.empty);
	registry.tasks.clear();
	registry.running.clear();
	updateFooter(registry);
	debug("session-end", { tasks: tasks.length, groups: groups.map((group) => group.pid) });
	const killed = await Promise.allSettled(groups.map((group) => killGroup(group)));
	for (const task of registry.leftovers) if (!task.group.taskId && task.group.empty) removeTemporary(task.logPath);
	registry.leftovers.clear();
	registry.groups.clear();
	if (sessions().get(registry.sessionId) === registry) sessions().delete(registry.sessionId);
	for (const result of killed) if (result.status === "rejected") debugError("session-end-kill", result.reason);
}

function retireTask(task: Task): void {
	task.notified = true;
	if (task.holdId === undefined) return;
	try {
		removeHold(task.ownerSessionId, task.holdId);
	} catch (error) {
		debugError("hold-cleanup", error, { task: task.id });
	}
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
function wrapperExited(registry: Registry, task: Task, through?: number): void {
	if (registry.ending || task.killing) return;
	try {
		refresh(registry, task, "slice", through);
		if (task.scanPending) return;
		if (task.notified && task.reason !== "killed by agent") archive(registry, task);
	} catch (error) {
		debugError("wrapper-exit", error, taskFields(task));
	}
}

export function runningCount(registry: Registry): number {
	return registry.running.size;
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

/** Register a running task: it shows in the footer and the list, and the poller reports its end. */
export function adopt(registry: Registry, task: Task): Task {
	registry.tasks.set(task.id, task);
	registry.running.add(task);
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
	for (const task of registry.running) if (task.watch?.state === "active") return true;
	return false;
}

/** Reconcile watched tasks, scan within the per-tick budget, and deliver one batch. */
function checkWatches(registry: Registry): void {
	for (const task of registry.running) {
		if (task.watch?.state !== "active") continue;
		try {
			refresh(registry, task, "watch");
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
	if (registry.limitTimer === undefined && (registry.running.size || registry.leftovers.size)) {
		registry.limitTimer = setInterval(() => checkLogLimits(registry), LOG_LIMIT_MS);
		registry.limitTimer.unref();
	}
	ensureWatchTimer(registry);
}

/** An inherited log descriptor can keep growing after the shell reports its exit. */
export function superviseLeftovers(registry: Registry, task: Task): void {
	if (registry.ending || task.group.empty) return;
	registry.leftovers.add(task);
	ensurePoller(registry);
}

function checkLeftovers(registry: Registry, task: Task): void {
	const { group } = task;
	if (group.stopping) return;
	if (!groupAlive(group)) {
		registry.leftovers.delete(task);
		forgetGroup(registry, group);
		if (!group.taskId) removeTemporary(task.logPath);
		else if (task.reason !== "killed by agent" && !registry.completions?.tasks.has(task)) archive(registry, task);
	} else if (!group.stuck && !task.limitMarker && overLogLimit(task)) {
		void killGroup(group, "immediate")
			.then(() => {
				if (group.taskId) appendLimitMarker(task);
			})
			.catch((error) => debugError("leftover-limit", error, taskFields(task)));
	}
}

function checkLogLimits(registry: Registry): void {
	for (const task of registry.running) if (!task.killing) checkLimit(registry, task);
	for (const task of registry.leftovers) {
		try {
			checkLeftovers(registry, task);
		} catch (error) {
			debugError("leftovers", error, taskFields(task));
		}
	}
	if (!registry.running.size && !registry.leftovers.size) stopLimitTimer(registry);
}

/** A task the poller still has work for: running, or ended and not yet reported. */
function hasPending(registry: Registry): boolean {
	return registry.running.size > 0 || outputPending(registry);
}

function continueScan(registry: Registry, task: Task, through: number): void {
	task.scanPending = new Promise<void>((resume) => setImmediate(resume)).then(() => {
		task.scanPending = undefined;
		if (task.state === "running") wrapperExited(registry, task, through);
	});
}

/** Settle a running task if its marker appeared or its pid is gone. Every observer uses the same settlement path. */
export function refresh(
	registry: Registry,
	task: Task,
	mode: "full" | "slice" | "watch" = "full",
	through?: number,
): void {
	if (task.state !== "running" || task.killing !== undefined) return;
	// Liveness first: the wrapper writes the marker before it exits, so a
	// dead pid with no marker after this read really is an unknown exit.
	const alive = !task.group.exited && !task.group.empty && processPort().pidAlive(task.pid);
	// A live watch scans through its own next page. Do not pre-read its entire backlog.
	if (mode === "watch" && alive && !task.marker) return;
	const sliced = mode !== "full";
	if (sliced && task.scanPending) return;
	// Freeze a live snapshot, but include newer bytes if the wrapper exited between slices.
	const more = sliced ? (end: number) => continueScan(registry, task, end) : undefined;
	const marker = readExit(task, alive, more, alive ? through : undefined);
	if (marker === "pending" || (sliced && task.scanPending)) return;
	settleTask(registry, task, marker);
	debug("task-exit", { ...exitFields(task), by: "refresh" });
}

function readExit(
	task: Task,
	alive: boolean,
	onMore?: (size: number) => void,
	through?: number,
): Marker | "pending" | undefined {
	try {
		const marker = locateMarker(task, onMore, through);
		task.readFailures = 0;
		return marker ?? (alive ? "pending" : undefined);
	} catch (error) {
		debugError("locate-marker", error, { ...taskFields(task), alive, failures: task.readFailures + 1 });
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			// A missing log means the exit can no longer be known. Any other failure may pass:
			// wait it out while the pid lives, and give up only after several in a row with it dead.
			task.readFailures++;
			if (alive || task.readFailures < READ_FAILURES_LIMIT) return "pending";
		}
		return undefined;
	}
}

/** Record the first outcome once, whichever observer found it. */
function settleTask(registry: Registry, task: Task, marker?: Marker, reason?: KillReason): void {
	if (task.state !== "running") return;
	registry.running.delete(task);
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
	if (groupAlive(task.group)) superviseLeftovers(registry, task);
}

/** Tools can wait for the marker search without blocking Pi on a cold log. */
export async function reconcile(registry: Registry, tasks: Iterable<Task>): Promise<void> {
	for (const task of tasks) {
		refresh(registry, task, "slice");
		while (task.scanPending) await task.scanPending;
	}
}

/** All task views reconcile a snapshot before displaying it. */
export function refreshedTasks(registry: Registry): Task[] {
	const tasks = [...registry.tasks.values()];
	for (const task of registry.running) {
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
	refresh(registry, task, "slice");
	if (task.state === "running") {
		if (checkLimit(registry, task)) return;
		if (task.deadline !== undefined && Date.now() >= task.deadline) {
			debug("deadline", { ...taskFields(task), deadline: task.deadline });
			// still running: the next tick asks again
			killTask(registry, task, "timed out", { notify: true }).catch((error) =>
				debugError("deadline-kill", error, taskFields(task)),
			);
		}
	}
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
	const restore = !options.notify && !task.notified ? suppressCompletion(registry, task) : undefined;
	try {
		refresh(registry, task);
		if (task.killing !== undefined) return await task.killing;
		if (task.state === "running") return await stopOnce(registry, task, reason);
		const how = await killGroup(task.group, "leftovers");
		debug("kill", { ...exitFields(task), reason, leftovers: how === "gone" ? "none" : how });
		return how === "gone" ? "finished" : how === "stopped" ? "cleared" : "leftover-stuck";
	} catch (error) {
		// A failed tool call returned no terminal result. Still deliver a later exit.
		if (restore) {
			restore();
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
	for (const task of registry.running) {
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
	if (!hasPending(registry)) {
		clearInterval(registry.poller);
		registry.poller = undefined;
		if (!registry.leftovers.size) stopLimitTimer(registry);
		stopWatchTimer(registry);
	}
}
