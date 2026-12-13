// The task registry, kept on `globalThis` because Pi loads extensions with
// `moduleCache: false`: module state does not survive `/reload`, this does.
// It holds the 2 s poller, the 250 ms log-limit check, and the current `pi` and
// context, which each load refreshes.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { debug, debugError, exitFields, taskFields } from "./debug.ts";
import type { ForegroundRun } from "./foreground.ts";
import type { GzipIndex } from "./gzip.ts";
import { removeHold } from "./holds.ts";
import { groupAlive, killGroup, type ProcessGroup } from "./kill.ts";
import type { LaunchOptions } from "./launch.ts";
import { appendLimitMarker, gzipLog, overLogLimit } from "./logs.ts";
import { locateMarker, type Marker } from "./logview.ts";
import { sendCompletion } from "./notify.ts";
import { processPort } from "./port.ts";
import type { Watch } from "./watch.ts";
import { finalizeOutput, type OutputState, outputPending, pumpOutput } from "./watch-events.ts";

const KEY = Symbol.for("pi-bg-bash.registry");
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
	/** Held-only, bounded immutable completion payload for a lost custom-steer retry. */
	completion?: { content: string; sent: boolean; rearm?: boolean };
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
	/** The last output page preceded discovery of the exit marker. */
	readBeforeMarker?: boolean;
	notified: boolean;
	/** Consecutive polls that failed to read the log for a reason other than it being missing. */
	readFailures: number;
	/** The `bash` call that started the task or was moved into it, whose row shows its timer. */
	toolCallId?: string;
};

type Registry = {
	tasks: Map<string, Task>;
	nextId: number;
	pi?: ExtensionAPI;
	ctx?: ExtensionContext;
	poller?: ReturnType<typeof setInterval>;
	/** The fast log-limit check; separate from the poller so the limit barely overshoots. */
	limitTimer?: ReturnType<typeof setInterval>;
	/** The current launch for each PID. Old tasks retain their own retired group. */
	groups: Map<number, ProcessGroup>;
	/** One gate per spawn under way; it opens once the spawn's pid is in `groups`. */
	launching: Set<Promise<void>>;
	/** Foreground calls in flight. Here, not in `foreground.ts`, so a reloaded copy of it sees them. */
	foreground: Set<ForegroundRun>;
	output?: OutputState;
};

/** A /reload from the PID-only registry must keep its recorded empty groups retired. */
function upgradeGroups(registry: Registry): void {
	const previous = registry as unknown as { groups?: Set<number>; emptyGroups?: Set<number> };
	const groups = new Map<number, ProcessGroup>();
	for (const pid of previous.groups ?? []) groups.set(pid, { pid, empty: previous.emptyGroups?.has(pid) ?? false });
	for (const task of registry.tasks.values()) {
		const { pid } = task;
		task.group = groups.get(pid) ?? { pid, empty: previous.emptyGroups?.has(pid) ?? false };
		groups.set(pid, task.group);
	}
	registry.groups = groups;
}

/** The one registry of this Pi process. */
export function getRegistry(): Registry {
	const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
	const registry = (holder[KEY] ??= {
		tasks: new Map(),
		nextId: 1,
		groups: new Map(),
		launching: new Set(),
		foreground: new Set(),
	});
	// A registry left by an older copy of the extension may lack later fields.
	if (!(registry.groups instanceof Map)) upgradeGroups(registry);
	registry.launching ??= new Set();
	registry.foreground ??= new Set();
	return registry;
}

/**
 * Start a task through the process port and remember its group for the session-end kill.
 * The gate lets `endSession` wait for a spawn under way and then kill it too.
 */
export async function launchGroup(options: LaunchOptions): Promise<ProcessGroup> {
	const registry = getRegistry();
	let open!: () => void;
	const gate = new Promise<void>((resolve) => (open = resolve));
	registry.launching.add(gate);
	try {
		const pid = await processPort().launch(options);
		const previous = registry.groups.get(pid);
		if (previous !== undefined) previous.empty = true;
		const group = { pid, empty: false };
		registry.groups.set(pid, group);
		return group;
	} finally {
		registry.launching.delete(gate);
		open();
	}
}

/** Stop remembering a group for the session-end kill: the foreground call it led ended (leftovers, if any, are no longer tracked, as with Pi's own bash). */
export function forgetGroup(group: ProcessGroup): void {
	const { groups } = getRegistry();
	if (groups.get(group.pid) === group) groups.delete(group.pid);
}

/**
 * The session is over (quit, new, resume, fork; not reload): kill the group of every task,
 * finished ones included since a `server &` outlives its command, and of every foreground
 * command in flight, after any spawn under way has resolved. The tasks are then forgotten:
 * they belonged to the session that ended, and their completion is never reported.
 */
export async function endSession(): Promise<void> {
	const registry = getRegistry();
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
	registry.groups.clear();
	registry.tasks.clear();
	updateFooter(registry);
	debug("session-end", { tasks: tasks.length, groups: groups.map((group) => group.pid) });
	const killed = await Promise.allSettled(groups.map((group) => killGroup(group)));
	for (const result of killed) if (result.status === "rejected") debugError("session-end-kill", result.reason);
}

/** A fresh load: use this `pi` and context from now on, and replace the poller. */
export function attach(pi: ExtensionAPI): void {
	const registry = getRegistry();
	registry.pi = pi;
	stopTimers(registry);
	startPollerIfNeeded(registry);
}

/** The context the footer is drawn through. */
export function setContext(ctx: ExtensionContext): void {
	getRegistry().ctx = ctx;
}

/** Recovery may create pending delivery after the last running task stopped its timer. */
export function ensurePoller(): void {
	startPollerIfNeeded(getRegistry());
}

export function runningCount(registry = getRegistry()): number {
	let running = 0;
	for (const task of registry.tasks.values()) if (task.state === "running") running++;
	return running;
}

/** Footer: `bg: N` while N > 0 tasks run, cleared at 0. A stale context must not break the caller. */
export function updateFooter(registry: Registry = getRegistry()): void {
	try {
		const running = runningCount(registry);
		registry.ctx?.ui.setStatus("bg", running > 0 ? `bg: ${running}` : undefined);
	} catch (error) {
		debugError("footer", error);
		// the context went stale (session replaced or reloaded); the next update redraws
	}
}

export { makeTask, type Reservation, release, reserve, startTask } from "./task.ts";

/** Register a running task: it shows in the footer and the list, and the poller reports its end. */
export function adopt(task: Task): Task {
	const registry = getRegistry();
	registry.tasks.set(task.id, task);
	debug("task-start", { ...taskFields(task), cwd: task.cwd, deadline: task.deadline });
	updateFooter(registry);
	startPollerIfNeeded(registry);
	return task;
}

function stopTimers(registry: Registry): void {
	if (registry.poller !== undefined) clearInterval(registry.poller);
	registry.poller = undefined;
	stopLimitTimer(registry);
}

function stopLimitTimer(registry: Registry): void {
	if (registry.limitTimer !== undefined) clearInterval(registry.limitTimer);
	registry.limitTimer = undefined;
}

function startPollerIfNeeded(registry: Registry): void {
	if (registry.poller === undefined && hasPending(registry)) {
		registry.poller = setInterval(() => poll(registry), POLL_MS);
		registry.poller.unref();
	}
	if (registry.limitTimer === undefined && runningCount(registry) > 0) {
		registry.limitTimer = setInterval(() => checkLogLimits(registry), LOG_LIMIT_MS);
		registry.limitTimer.unref();
	}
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
	for (const task of registry.tasks.values()) if (task.state === "running" || !task.notified) return true;
	return outputPending();
}

/** Settle a running task if its marker appeared or its pid is gone. Updates the footer; never reports. */
function refresh(registry: Registry, task: Task): void {
	if (task.state !== "running") return;
	// Liveness first: the wrapper writes the marker before it exits, so a
	// dead pid with no marker after this read really is an unknown exit.
	const alive = !task.group.empty && processPort().pidAlive(task.pid);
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
	task.endedAt = Date.now();
	task.state = marker === undefined ? "exit-unknown" : "exited";
	task.exitCode = marker?.code;
	// Remember the first observation of an empty group, including exits without a marker.
	groupAlive(task.group);
	updateFooter(registry);
	debug("task-exit", { ...exitFields(task), by: "poller" });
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
			killTask(task, "timed out", { notify: true }).catch((error) =>
				debugError("deadline-kill", error, taskFields(task)),
			);
		}
		return;
	}
	notifyOnce(registry, task);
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
	task: Task,
	reason: KillReason,
	options: { notify: boolean },
): Promise<StopResult | "finished" | "cleared" | "leftover-stuck"> {
	const registry = getRegistry();
	debug("kill-request", { ...taskFields(task), reason, notify: options.notify, joined: task.killing !== undefined });
	if (task.killing === undefined) refresh(registry, task);
	const suppress = !options.notify && !task.notified;
	if (suppress) task.notified = true;
	try {
		if (task.killing !== undefined) return await task.killing;
		if (task.state === "running") return await stopOnce(registry, task, reason, options.notify);
		const how = await killGroup(task.group, "leftovers");
		debug("kill", { ...exitFields(task), reason, leftovers: how === "gone" ? "none" : how });
		return how === "gone" ? "finished" : how === "stopped" ? "cleared" : "leftover-stuck";
	} catch (error) {
		// A failed tool call returned no terminal result. Still deliver a later exit.
		if (suppress && registry.tasks.get(task.id) === task) {
			task.notified = false;
			startPollerIfNeeded(registry);
		}
		throw error;
	}
}

/** The fast check and the poller must join the same stop as an explicit kill. */
function checkLimit(registry: Registry, task: Task): boolean {
	if (!overLogLimit(task)) return false;
	stopOnce(registry, task, "log limit passed", true).catch((error) =>
		debugError("log-limit-kill", error, taskFields(task)),
	);
	return true;
}

function stopOnce(registry: Registry, task: Task, reason: KillReason, notify: boolean): Promise<StopResult> {
	task.killing ??= stopGroup(registry, task, reason, notify).finally(() => {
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
async function stopGroup(registry: Registry, task: Task, reason: KillReason, notify: boolean): Promise<StopResult> {
	const limited = reason === "log limit passed";
	const how = await killGroup(task.group, limited ? "immediate" : "normal");
	const marker = limited ? recordLimit(task) : undefined;
	task.endedAt = Date.now();
	if (marker !== undefined) {
		task.state = "exited";
		task.exitCode = marker.code;
	} else if (how === "gone") {
		task.state = "exit-unknown";
	} else {
		task.state = "killed";
		task.reason = reason;
	}
	updateFooter(registry);
	debug("kill", { ...exitFields(task), reason, outcome: how });
	if (notify) {
		try {
			notifyOnce(registry, task);
		} catch (error) {
			debugError("notify", error, taskFields(task));
			// a later tick retries the message
		}
	}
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
		pumpOutput();
	} catch (error) {
		debugError("watch-delivery", error);
	}
	if (!hasPending(registry)) stopTimers(registry);
}

/** Report the task's end once: the flag is set before the send, and reset when the send throws so a later tick retries. The log is gzipped only after the message really went out (Q21); a gzip failure leaves the plain log and must not resend the message. */
function notifyOnce(registry: Registry, task: Task): void {
	if (task.notified || registry.pi === undefined) return;
	task.notified = true;
	try {
		finalizeOutput(task);
		sendCompletion(registry.pi, task);
	} catch (error) {
		task.notified = false;
		throw error;
	}
	// Gzip only after the message is out (Q21). A group that is still alive (a
	// `stuck` group, or a child the command left) may still write to the log, so
	// leave it plain; the 7-day cleanup handles it.
	if (!groupAlive(task.group)) void gzipLog(task).catch((error) => debugError("gzip", error, taskFields(task)));
}
