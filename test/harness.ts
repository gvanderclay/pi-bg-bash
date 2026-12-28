// The shared test harness: a temporary state directory, one fake Pi session
// that records tools, event handlers, sent messages and statuses, and the two
// tiers' tools. Behaviour tests run the extension over `fakeProcesses()` (a
// scripted process table behind the process port) and `fakeClock()` (mock
// timers); the logs stay real files. Contract tests use the real port on real
// time and never touch the clock. A test file uses one tier: fake time and real
// processes never meet.
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";

import { discardCompletions } from "../src/completion.ts";
import register from "../src/index.ts";
import type { LaunchOptions } from "../src/launch.ts";
import { type ProcessPort, processPort, realPort, setProcessPort } from "../src/port.ts";
import { attach, POLL_MS, type Registry } from "../src/registry.ts";

import { sessions } from "../src/session.ts";

/** A throwaway root for this test file; `XDG_STATE_HOME` points inside it. */
export const root = mkdtempSync(join(tmpdir(), "pi-bg-bash-test-"));
export const stateHome = join(root, "state");
process.env.XDG_STATE_HOME = stateHome;
/** Pi's agent dir, so `<agent dir>/bin` is a known, test-owned directory. */
export const agentDir = join(root, "agent");
process.env.PI_CODING_AGENT_DIR = agentDir;
// Set display preferences per test, independent of the developer’s shell.
delete process.env.PI_BG_BASH_WIDGET;
delete process.env.PI_BG_BASH_HINT;
// Pi puts `<agent dir>/bin` first on PATH unless it is already there: keep it
// out of the ambient PATH so a test sees whether the extension added it.
process.env.PATH = (process.env.PATH ?? "")
	.split(":")
	.filter((entry) => entry !== join(agentDir, "bin"))
	.join(":");
export const cleanup = () => rmSync(root, { recursive: true, force: true });

/** One tool result, the shape `execute` returns. */
export type ToolResult = {
	content: { type: string; text: string }[];
	details: unknown;
	isError?: boolean;
	structuredContent?: unknown;
};
type Tool = {
	name: string;
	description: string;
	parameters: unknown;
	outputSchema?: unknown;
	annotations?: unknown;
	exposure?: string;
	execute: (id: string, params: never, signal: unknown, onUpdate: unknown, ctx: unknown) => Promise<ToolResult>;
	renderResult?: (
		result: unknown,
		options: unknown,
		theme: unknown,
		context: never,
	) => { render: (width: number) => string[] };
};
type Handler = (event: unknown, ctx: unknown) => unknown;
type Command = { description?: string; handler: (args: string, ctx: unknown) => Promise<void> | void };
type Sent = {
	message: { customType: string; content: string; display?: boolean; details?: unknown };
	options: unknown;
};
type CustomOptions = Parameters<ExtensionContext["ui"]["custom"]>[1];
type CustomFactory = (
	tui: unknown,
	theme: unknown,
	keybindings: unknown,
	done: (result: unknown) => void,
) => { render: (width: number) => string[]; handleInput: (data: string) => void };
/** A scripted step of a `ui.custom` component: keys are typed; a function runs (advances mock time, writes output) and the component renders again into `dialogs.frames`. */
type Step = string | (() => void);
/** Terminal input for the scripted keys of `ui.custom` components. */
export const keys = { up: "\x1b[A", down: "\x1b[B", enter: "\r", escape: "\x1b", home: "\x1b[H" };

let counter = 0;
let latest: Registry;

/** Single-session tests use the last fixture. Multi-session tests use s.registry. */
export function getRegistry(): Registry {
	return latest;
}

/** One fake Pi session running the extension. */
export function session(
	options: {
		id?: string;
		settings?: { shellPath?: string; shellCommandPrefix?: string };
		hasUI?: boolean;
		/** Other extensions' tools, such as `codemode` or `tool_search`, registered and active from the start. */
		builtins?: string[];
		reachesTools?: boolean;
		model?: unknown;
	} = {},
) {
	const id = options.id ?? `session-${process.pid}-${++counter}`;
	/** The tools declared to the model; registering a direct tool activates it, as Pi does. */
	let active = new Set(options.builtins ?? []);
	let uiEnabled = options.hasUI ?? true;
	const tools: Record<string, Tool> = {};
	const handlers: Record<string, Handler[]> = {};
	const commands: Record<string, Command> = {};
	const sent: Sent[] = [];
	const statuses: { key: string; text: string | undefined }[] = [];
	const widgets: { key: string; content: string[] | undefined; placement: string | undefined }[] = [];
	const shortcuts: Record<string, { description?: string; handler: (ctx: unknown) => unknown }> = {};
	/**
	 * What the user sees and does: `ui.select` prompts and the script that answers
	 * them, `ui.confirm` titles and the answer, `ui.notify` texts, and for each
	 * `ui.custom` component its first render (80 columns, 24 rows, theme colors
	 * dropped) and the keys typed into it, one list per component, in order.
	 */
	const dialogs = {
		width: 80,
		selects: [] as { title: string; options: string[] }[],
		notices: [] as string[],
		answer: (_options: string[]) => undefined as string | undefined,
		confirms: [] as string[],
		confirmMessages: [] as string[],
		confirm: true,
		screens: [] as string[][],
		customOptions: [] as CustomOptions[],
		keys: [] as Step[][],
		frames: [] as string[][],
		/** Count of `tui.requestRender()` calls, to show a closed component stopped refreshing. */
		renderRequests: 0,
	};
	/** Switches for a stale context: `sendMessage`, `setStatus` or the UI getters throwing. */
	const faults = { failSend: false, failFooter: false, staleUI: false, sendAttempts: 0 };
	const pi = {
		getSettings: () => options.settings ?? {},
		on: (name: string, handler: Handler) => (handlers[name] ??= []).push(handler),
		registerCommand: (name: string, command: Command) => {
			commands[name] = command;
		},
		registerTool: (tool: Tool) => {
			tools[tool.name] = tool;
			if (tool.exposure === undefined || tool.exposure === "direct" || tool.exposure === "model-only")
				active.add(tool.name);
		},
		getAllTools: () => [
			...(options.builtins ?? []).map((name) => ({
				name,
				reachesTools: options.reachesTools === false ? undefined : () => [],
			})),
			...Object.keys(tools).map((name) => ({ name })),
		],
		getActiveTools: () => [...active],
		setActiveTools: (names: string[]) => {
			active = new Set(names);
		},
		registerShortcut: (shortcut: string, options: { description?: string; handler: (ctx: unknown) => unknown }) => {
			shortcuts[shortcut] = options;
		},
		sendMessage: (message: Sent["message"], opts: unknown) => {
			faults.sendAttempts++;
			if (faults.failSend) throw new Error("Extension runtime not initialized");
			sent.push({ message, options: opts });
		},
	};
	const ui = {
		select: async (title: string, options: string[]) => {
			dialogs.selects.push({ title, options });
			return dialogs.answer(options);
		},
		notify: (message: string) => {
			dialogs.notices.push(message);
		},
		confirm: async (title: string, message?: string) => {
			dialogs.confirms.push(title);
			dialogs.confirmMessages.push(message ?? "");
			return dialogs.confirm;
		},
		custom: (factory: CustomFactory, options?: CustomOptions) =>
			new Promise((resolve, reject) => {
				dialogs.customOptions.push(options);
				let open = true;
				const tui = {
					terminal: { rows: 24, columns: 80 },
					requestRender: () => {
						dialogs.renderRequests++;
					},
				};
				const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
				const component = factory(tui, theme, undefined, (result) => {
					open = false;
					resolve(result);
				});
				dialogs.screens.push(component.render(dialogs.width));
				for (const step of dialogs.keys.shift() ?? []) {
					if (!open) break;
					if (typeof step === "string") component.handleInput(step);
					else {
						step();
						dialogs.frames.push(component.render(dialogs.width));
					}
				}
				if (open) reject(new Error("a custom component was left open: script its keys in dialogs.keys"));
			}),
		setStatus: (key: string, text: string | undefined) => {
			if (faults.failFooter) throw new Error("This extension ctx is stale");
			statuses.push({ key, text });
		},
		setWidget: (
			key: string,
			content: string[] | undefined | ((tui: unknown, theme: unknown) => { render(width: number): string[] }),
			options?: { placement?: string },
		) => {
			const theme = { fg: (_color: string, value: string) => value, bold: (value: string) => value };
			const lines = typeof content === "function" ? content({}, theme).render(dialogs.width) : content;
			widgets.push({ key, content: lines, placement: options?.placement });
		},
	};
	const ctx = {
		isIdle: () => true,
		hasPendingMessages: () => false,
		cwd: root,
		mode: "tui" as ExtensionContext["mode"],
		get hasUI() {
			if (faults.staleUI) throw new Error("This extension ctx is stale");
			return uiEnabled;
		},
		set hasUI(value: boolean) {
			uiEnabled = value;
		},
		model: (options.model ?? { provider: "test-provider", id: "test-model" }) as
			| { provider: string; id: string }
			| undefined,
		thinkingLevel: "high" as string | undefined,
		sessionManager: { getSessionId: () => id, getSessionFile: () => join(root, "sessions", `${id}.jsonl`) },
		get ui() {
			if (faults.staleUI) throw new Error("This extension ctx is stale");
			return ui;
		},
	};
	register(pi as never);
	// Most fixtures skip session_start housekeeping. Bind the new runtime as Pi would.
	const registry = attach(pi as never, ctx as never);
	latest = registry;
	let calls = 0;
	return {
		id,
		registry,
		/** Dispatch a lifecycle or observation event without a model/provider. */
		emit: async (name: string, event: object) => {
			const results = [];
			for (const handler of handlers[name] ?? []) results.push(await handler({ type: name, ...event }, ctx));
			return results;
		},
		faults,
		dialogs,
		/** Emit `session_shutdown` with `reason` and wait for the handlers, as Pi does. */
		shutdown: async (reason: "quit" | "reload" | "new" | "resume" | "fork") => {
			for (const handler of handlers.session_shutdown ?? []) await handler({ type: "session_shutdown", reason }, ctx);
		},
		/** Emit `session_start` and wait for the handlers, as Pi does. */
		sessionStart: async () => {
			for (const handler of handlers.session_start ?? []) await handler({ type: "session_start" }, ctx);
		},
		/** Run a slash command the way Pi does, with this session's context. */
		command: async (name: string, args = "") => commands[name].handler(args, ctx),
		hasCommand: (name: string) => name in commands,
		/** The context Pi passes to tools, for calling another tool the same way. */
		ctx,
		sent,
		statuses,
		widgets,
		shortcuts,
		/** Fire a registered shortcut the way the TUI does, with this session's context. */
		shortcut: (name: string) => {
			const registered = shortcuts[name];
			if (registered === undefined) throw new Error(`no shortcut registered for ${name}`);
			return registered.handler(ctx);
		},
		/** One registered tool's definition. */
		tool: (name: string) => tools[name],
		/** The tools declared to the model now, sorted. */
		activeTools: () => [...active].sort(),
		/** Call a tool the way Pi does, with this session's context. */
		toolCall: async (name: string, params: unknown, signal?: AbortSignal): Promise<ToolResult> => {
			const result = await tools[name].execute(`call-${++calls}`, params as never, signal, undefined, ctx);
			assertMatchesSchema(tools[name], result);
			return result;
		},
		/** The session's log directory under the temporary state home. */
		logDir: () => join(stateHome, "pi-bg", id),
	};
}

/**
 * Pi passes `structuredContent` on without checking it, so every result of a tool
 * with an `outputSchema` is checked here: present, valid, and with no undeclared fields.
 */
export function assertMatchesSchema(tool: Tool, result: ToolResult): void {
	const schema = tool.outputSchema as TSchema | undefined;
	if (schema === undefined) return;
	const data = result.structuredContent;
	if (data === undefined) throw new Error(`${tool.name} returned no structuredContent`);
	if (!Value.Check(schema, data) || !Value.Equal(Value.Clean(schema, structuredClone(data)), data))
		throw new Error(
			`${tool.name} structuredContent does not match its outputSchema: ${JSON.stringify(data)} ${JSON.stringify([...Value.Errors(schema, data)])}`,
		);
}

const realSetTimeout = globalThis.setTimeout;
/** Real time, for contract tests only. */
export const realSleep = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));
/** Wait, in real time, until `done` holds: for a real event, never a fixed guess. */
export async function waitFor(done: () => boolean, what: string, ms = 5000): Promise<void> {
	for (let waited = 0; waited < ms && !done(); waited += 10) await realSleep(10);
	if (!done()) throw new Error(`${what} did not happen within ${ms} ms`);
}

// --- helpers shared by every test file ---

/** The id in "Started background task <id>." */
export const taskId = (text: string) => /task (bg-\d+)/.exec(text)?.[1] as string;
export const text = (r: { content: { text: string }[] }) => r.content[0].text;
export type Session = ReturnType<typeof session>;
/** Start a background command and return its id. */
export async function start(s: Session, command: string, extra: object = {}): Promise<string> {
	return taskId(text(await s.toolCall("bash", { command, background: true, ...extra })));
}
const logPath = (s: Session, id: string) => join(s.logDir(), `${id}.log`);
/** The task's log as it is on disk, marker included. */
export const logText = (s: Session, id: string) => readFileSync(logPath(s, id), "utf8");
/** Whether the task's log has finished gzipping: the `.gz` exists and the plain file is gone (the gzip is asynchronous). */
export const gzipped = (s: Session, id: string) =>
	existsSync(join(s.logDir(), `${id}.log.gz`)) && !existsSync(logPath(s, id));
/** Wait, in real time, until the task's log holds `needle` (contract tests). */
export const logHas = (s: Session, id: string, needle: string) =>
	waitFor(
		() => existsSync(logPath(s, id)) && logText(s, id).includes(needle),
		`log ${id} holding ${JSON.stringify(needle)}`,
	);

// --- behaviour tier: fake processes and fake time ---

/** One task the fake process table runs. The test scripts what it does. */
export type FakeProc = {
	pid: number;
	command: string;
	cwd: string;
	logPath: string;
	nonce: string;
	sessionEnv: NodeJS.ProcessEnv | undefined;
	/** Every signal the group received (probes with signal 0 are not recorded). */
	signals: string[];
	/** The command traps SIGTERM: the wrapper dies of it, but the command lingers in the group. */
	ignoresTerm: boolean;
	/** Even SIGKILL leaves the group in place. */
	unkillable: boolean;
	/** Runs when the group receives a signal, before the signal's usual effect: a test can write while the command is dying. */
	onSignal: ((signal: string) => void) | undefined;
	/** Append output to the log. */
	write(data: string | Buffer): void;
	/** The command exits: the wrapper appends the marker with this task's nonce. `child` leaves a group member behind. */
	exit(code: number, options?: { child?: boolean; event?: boolean }): void;
	/** Emit a real wrapper's exit hint. Most tests deliberately exercise the fallback poller. */
	wrapperExit(): void;
	/** The whole group vanishes with no marker (`kill -9`, a crash). */
	die(): void;
	/** A background child of the command is running in the group. */
	spawnChild(): void;
	/** Only zombies are left: the leader still exists but signalling the group answers EPERM. */
	zombie(): void;
	groupAlive(): boolean;
	pidAlive(): boolean;
};

/** The scripted process table behind the process port. Fake pids start at 1000. */
export type FakeProcesses = {
	/** The next pid `launch` hands out. */
	nextPid: number;
	/** The next `launch` rejects with this error, creating nothing. */
	failNextLaunch: Error | undefined;
	/** Runs inside `launch`, before it resolves: a test acts while the spawn is under way. */
	duringLaunch: (() => void) | undefined;
	/** The process a task runs as. */
	of(id: string, owner?: Session): FakeProc;
	all: FakeProc[];
};

/** Install a fake process port; `restoreProcesses` puts the real one back. */
export function fakeProcesses(): FakeProcesses {
	const table = new Map<number, FakeProc>();
	const receivers = new Map<number, (signal: string) => void>();
	const fake: FakeProcesses = {
		nextPid: 1000,
		failNextLaunch: undefined,
		duringLaunch: undefined,
		all: [],
		of: (id, owner) => {
			const proc = table.get((owner?.registry ?? getRegistry()).tasks.get(id)!.pid);
			if (proc === undefined) throw new Error(`no fake process for ${id}`);
			return proc;
		},
	};
	const port: ProcessPort = {
		async launch(options: LaunchOptions) {
			if (fake.failNextLaunch !== undefined) {
				const error = fake.failNextLaunch;
				fake.failNextLaunch = undefined;
				throw error;
			}
			// Exclusive, as the real launch: a log that exists belongs to an earlier run.
			closeSync(openSync(options.logPath, "wx", 0o600));
			let leader = true;
			let child = false;
			let zombie = false;
			const pid = fake.nextPid++;
			const proc: FakeProc = {
				pid,
				command: options.command,
				cwd: options.cwd,
				logPath: options.logPath,
				nonce: options.nonce,
				sessionEnv: options.sessionEnv ?? options.shell?.env,
				signals: [],
				ignoresTerm: false,
				unkillable: false,
				onSignal: undefined,
				write: (data) => appendFileSync(options.logPath, data),
				exit(code, opts = {}) {
					appendFileSync(options.logPath, `\n__PI_BG_EXIT__:${options.nonce}:${code}\n`);
					leader = false;
					child = child || opts.child === true;
					if (opts.event) options.onExit?.();
				},
				wrapperExit: () => options.onExit?.(),
				die() {
					leader = false;
					child = false;
				},
				spawnChild: () => {
					child = true;
				},
				zombie: () => {
					zombie = true;
				},
				groupAlive: () => !zombie && (leader || child),
				pidAlive: () => leader,
			};
			receivers.set(pid, (signal) => {
				proc.signals.push(signal);
				proc.onSignal?.(signal);
				if (signal === "SIGTERM") {
					leader = false;
					child = proc.ignoresTerm;
				} else if (signal === "SIGKILL" && !proc.unkillable) {
					leader = false;
					child = false;
				}
			});
			table.set(pid, proc);
			fake.all.push(proc);
			fake.duringLaunch?.();
			return pid;
		},
		signalGroup(pid, signal) {
			const proc = table.get(pid);
			if (proc === undefined || !proc.groupAlive()) return false;
			receivers.get(pid)!(signal);
			return true;
		},
		groupAlive: (pid) => table.get(pid)?.groupAlive() ?? false,
		pidAlive: (pid) => table.get(pid)?.pidAlive() ?? false,
	};
	setProcessPort(port);
	return fake;
}

/** Put the real process port back. */
export function restoreProcesses(): void {
	setProcessPort(realPort);
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Wait up to 5 s of real time for `done`. Fake time can run out before real I/O
 * (a file stream, a gzip) finishes on a loaded machine; this gives it time to.
 */
async function realGrace(done: () => boolean): Promise<void> {
	const end = performance.now() + 5000;
	while (!done() && performance.now() < end) await flush();
}

/**
 * Fake time: `setInterval`, `setTimeout` and `Date` are mocked, starting at the real
 * now so file ages compare with real mtimes. Nothing waits on a real event here.
 */
export function fakeClock() {
	if (processPort() === realPort)
		throw new Error("fakeClock() needs fakeProcesses() installed first: fake time must never meet a real process");
	mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.now() });
	/** Move the clock `ms` forward in 100 ms steps, letting timer-driven work run after each. */
	const advance = async (ms: number) => {
		for (let t = 0; t < ms; t += 100) {
			mock.timers.tick(100);
			await flush();
		}
	};
	return {
		advance,
		/** Run `count` poller ticks. */
		tick: (count = 1) => advance(count * POLL_MS),
		/** Advance exactly `ms`, firing whatever falls inside, without the 100 ms step (for near-threshold assertions). */
		tickMs: async (ms: number) => {
			mock.timers.tick(ms);
			await flush();
		},
		/** Advance until `done` holds; throws when it has not within `maxMs` of fake time. */
		until: async (done: () => boolean, maxMs = 120_000) => {
			for (let t = 0; t < maxMs && !done(); t += 100) await advance(100);
			await realGrace(done);
			if (!done()) throw new Error(`condition not reached in ${maxMs} ms of fake time`);
		},
		/** Advance until the call settles and return its result; a call that never settles fails the test. */
		settle: async <T>(call: Promise<T>, maxMs = 120_000): Promise<T> => {
			let state: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
			call.then(
				(value) => (state = { ok: true, value }),
				(error) => (state = { ok: false, error }),
			);
			for (let t = 0; t < maxMs && state === undefined; t += 100) await advance(100);
			await realGrace(() => state !== undefined);
			if (state === undefined) throw new Error(`call did not settle in ${maxMs} ms of fake time`);
			if (!state.ok) throw state.error;
			return state.value;
		},
		restore: () => mock.timers.reset(),
	};
}

/** Forget every task and the poller between tests, signalling any group left. */
export function resetRegistry(): void {
	for (const registry of sessions().values()) clearRegistry(registry);
	sessions().clear();
}

function clearRegistry(registry: Registry): void {
	discardCompletions(registry);
	if (registry.poller !== undefined) clearInterval(registry.poller);
	registry.poller = undefined;
	if (registry.limitTimer !== undefined) clearInterval(registry.limitTimer);
	registry.limitTimer = undefined;
	if (registry.watchTimer !== undefined) clearInterval(registry.watchTimer);
	registry.watchTimer = undefined;
	if (registry.watchKick !== undefined) clearTimeout(registry.watchKick);
	registry.watchKick = undefined;
	// The port maps ESRCH and the macOS zombie-only-group EPERM to "gone".
	for (const group of registry.groups.values()) if (!group.empty) processPort().signalGroup(group.pid, "SIGKILL");
	registry.tasks.clear();
	registry.groups.clear();
	registry.launching.clear();
	registry.foreground.clear();
	registry.nextId = 1;
	registry.output = undefined;
	registry.ctx = undefined;
}
