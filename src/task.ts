// Task construction and launch, shared by background calls and foreground promotion.
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Delivery } from "./completion.ts";
import { debugError } from "./debug.ts";
import type { GzipIndex } from "./gzip.ts";
import { removeHold, reserveHold } from "./holds.ts";
import { killGroup, type ProcessGroup } from "./kill.ts";
import { configuredCommand, sessionEnv, sessionLogDir } from "./launch.ts";
import type { Marker } from "./logview.ts";
import { adopt, forgetGroup, launchGroup, type Registry } from "./registry.ts";
import type { Watch } from "./watch.ts";

/** `killed` carries a `reason`; the rest end by themselves. */
export type TaskState = "running" | "exited" | "exit-unknown" | "killed";

/**
 * Why the registry killed a task. A kill takes the wrapper down with the group, so
 * no marker is written: the registry records the reason itself, and the log's
 * marker stays digits-only.
 */
export type KillReason = "killed by agent" | "killed by user" | "timed out" | "log limit passed";

export type StopResult = "killed" | "gone" | "stuck";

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
	scanPending?: Promise<void>;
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

/** A log, id and nonce reserved for a command about to launch. */
export type Reservation = { id: string; logPath: string; nonce: string };

/** Reserve the next free task id and its log under `sessionId`. Ids restart per session but logs belong to the session: skip any id an earlier run of it used. */
export function reserve(registry: Registry): Reservation {
	const dir = sessionLogDir(registry.sessionId);
	let id: string;
	do id = `bg-${registry.nextId++}`;
	while (existsSync(join(dir, `${id}.log`)) || existsSync(join(dir, `${id}.log.gz`)));
	return { id, logPath: join(dir, `${id}.log`), nonce: randomBytes(8).toString("hex") };
}

/** Give back the id of a reservation nothing came of, when it is the newest, so ids stay consecutive. */
export function release(registry: Registry, reservation: Reservation): void {
	if (reservation.id === `bg-${registry.nextId - 1}`) registry.nextId--;
}

/** A running task for a launched process; `startedAt` is when it really began. Not registered yet: see `adopt`. */
export function makeTask(
	reservation: Reservation,
	launched: {
		command: string;
		cwd: string;
		group: ProcessGroup;
		startedAt: number;
		ownerSessionId: string;
		timeout?: number;
		holdId?: string;
	},
): Task {
	const { id, logPath, nonce } = reservation;
	const { command, cwd, group, startedAt } = launched;
	return {
		id,
		ownerSessionId: launched.ownerSessionId,
		terminalToken: randomBytes(16).toString("hex"),
		terminalObserved: false,
		holdId: launched.holdId,
		command,
		cwd,
		logPath,
		pid: group.pid,
		group,
		nonce,
		scanFrom: 0,
		startedAt,
		deadline: launched.timeout !== undefined ? startedAt + launched.timeout * 1000 : undefined,
		state: "running",
		readPosition: 0,
		notified: false,
		readFailures: 0,
	};
}

/** Start `command` as a registered background task under `ctx`'s session. */
export async function startTask(
	registry: Registry,
	command: string,
	ctx: ExtensionContext,
	options: { timeout?: number; hold?: boolean; signal?: AbortSignal } = {},
): Promise<Task> {
	if (options.signal?.aborted) throw new Error("Command aborted");
	const ownerSessionId = registry.sessionId;
	const holdId = options.hold ? reserveHold(ownerSessionId) : undefined;
	let reservation: Reservation | undefined;
	let group: ProcessGroup | undefined;
	try {
		reservation = reserve(registry);
		const { logPath, nonce } = reservation;
		const launch = {
			...configuredCommand(registry.pi, command),
			cwd: ctx.cwd,
			logPath,
			nonce,
			sessionEnv: sessionEnv(ctx),
		};
		if (options.signal?.aborted) throw new Error("Command aborted");
		group = await launchGroup(registry, launch);
		if (options.signal?.aborted) throw new Error("Command aborted");
		return adopt(
			registry,
			makeTask(reservation, {
				command,
				cwd: ctx.cwd,
				group,
				startedAt: Date.now(),
				timeout: options.timeout,
				ownerSessionId,
				holdId,
			}),
		);
	} catch (error) {
		if (holdId !== undefined) {
			try {
				removeHold(ownerSessionId, holdId);
			} catch (cleanupError) {
				debugError("hold-refund", cleanupError);
			}
		}
		if (reservation) {
			if (group) await discardLaunch(registry, group, reservation.logPath);
			release(registry, reservation);
		}
		throw error;
	}
}

/** Only delete a log we created, and keep a stuck group tracked for shutdown. */
async function discardLaunch(registry: Registry, group: ProcessGroup, logPath: string): Promise<void> {
	try {
		await killGroup(group, "immediate");
		if (group.empty) {
			forgetGroup(registry, group);
			rmSync(logPath, { force: true });
		}
	} catch (error) {
		debugError("discard-launch", error, { pid: group.pid, logPath });
	}
}
