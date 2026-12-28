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

export type Registry = {
	sessionId: string;
	ending?: boolean;
	tasks: Map<string, Task>;
	running: Set<Task>;
	pending: Set<Task>;
	leftovers: Set<Task>;
	nextId: number;
	finishCount?: number;
	widget?: Widget;
	pi?: ExtensionAPI;
	ctx?: ExtensionContext;
	poller?: ReturnType<typeof setInterval>;
	/** The fast log-limit check; separate from the poller so the limit barely overshoots. */
	limitTimer?: ReturnType<typeof setInterval>;
	/** The fast watch scanner while any watch is active. */
	watchTimer?: ReturnType<typeof setInterval>;
	/** One immediate delivery after a watch starts. */
	watchKick?: ReturnType<typeof setTimeout>;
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

export function sessions(): Map<string, Registry> {
	const holder = globalThis as unknown as Record<symbol, Map<string, Registry> | undefined>;
	holder[KEY] ??= new Map();
	return holder[KEY];
}

export function getRegistry(sessionId: string): Registry {
	const all = sessions();
	const current = all.get(sessionId);
	if (current) return current;
	const registry: Registry = {
		sessionId,
		tasks: new Map(),
		running: new Set(),
		pending: new Set(),
		leftovers: new Set(),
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
