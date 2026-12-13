// Task construction and launch, shared by background calls and foreground promotion.
import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { debugError } from "./debug.ts";
import { removeHold, reserveHold } from "./holds.ts";
import { killGroup, type ProcessGroup } from "./kill.ts";
import { configuredCommand, sessionLogDir } from "./launch.ts";
import { adopt, forgetGroup, launchGroup, type Registry, type Task } from "./registry.ts";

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

/**
 * What Pi's `resolveSpawnContext` exports from the session, as far as `ctx`
 * reaches: id, session file, model provider and id, and the reasoning level.
 */
function sessionEnv(ctx: ExtensionContext): Record<string, string> {
	const env: Record<string, string> = { PI_SESSION_ID: ctx.sessionManager.getSessionId() };
	const file = ctx.sessionManager.getSessionFile();
	if (file) env.PI_SESSION_FILE = file;
	if (ctx.model) {
		env.PI_PROVIDER = ctx.model.provider;
		env.PI_MODEL = ctx.model.id;
	}
	if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
	return env;
}
