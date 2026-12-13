// Pi reloads extension modules without a module cache. Only the table of live
// sessions is shared. All callbacks keep the registry they were bound to.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CompletionWindow } from "./completion.ts";
import type { ForegroundRun } from "./foreground.ts";
import type { ProcessGroup } from "./kill.ts";
import type { ArchiveQueue } from "./logs.ts";
import type { Task } from "./registry.ts";
import type { Collection } from "./wait.ts";
import type { OutputState } from "./watch-events.ts";
import type { Widget } from "./widget.ts";

const KEY = Symbol.for("pi-bg-bash.sessions");
const LEGACY = Symbol.for("pi-bg-bash.registry");

export type Registry = {
	sessionId: string;
	ending?: boolean;
	tasks: Map<string, Task>;
	nextId: number;
	finishCount?: number;
	widget?: Widget;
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
	completions?: CompletionWindow;
	/** A terminal transition or, without an argument, session teardown. */
	subscribers?: Set<(task?: Task) => void>;
	collections?: Set<Collection>;
	archives?: ArchiveQueue;
	/** The reloaded implementation reconciles exits from wrappers launched before reload. */
	onExit?: (task: Task) => void;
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

export function sessions(): Map<string, Registry> {
	const holder = globalThis as unknown as Record<symbol, Map<string, Registry> | undefined>;
	holder[KEY] ??= new Map();
	return holder[KEY];
}

/** Adopt a pre-session-table registry only for its original owner. */
function takeLegacy(sessionId: string): Registry | undefined {
	const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
	const previous = holder[LEGACY];
	if (!previous) return undefined;
	const owner = previous.tasks.values().next().value?.ownerSessionId ?? previous.ctx?.sessionManager.getSessionId();
	if (owner !== sessionId) return undefined;
	delete holder[LEGACY];
	previous.sessionId = sessionId;
	if (!(previous.groups instanceof Map)) upgradeGroups(previous);
	previous.launching ??= new Set();
	previous.foreground ??= new Set();
	return previous;
}

export function getRegistry(sessionId: string): Registry {
	const all = sessions();
	const current = all.get(sessionId);
	if (current) {
		if (!(current.groups instanceof Map)) upgradeGroups(current);
		return current;
	}
	const registry: Registry = takeLegacy(sessionId) ?? {
		sessionId,
		tasks: new Map(),
		nextId: 1,
		groups: new Map(),
		launching: new Set(),
		foreground: new Set(),
	};
	all.set(sessionId, registry);
	return registry;
}

/** Retire a PID even when another session in this Pi process acquired it. */
export function registerGroup(registry: Registry, pid: number): ProcessGroup {
	for (const session of sessions().values()) {
		const previous = session.groups.get(pid);
		if (previous !== undefined) previous.empty = true;
	}
	const group = { pid, empty: false };
	registry.groups.set(pid, group);
	return group;
}

export function* liveTasks(): Iterable<Task> {
	for (const registry of sessions().values()) yield* registry.tasks.values();
}
