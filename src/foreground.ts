// A foreground `bash` call. Pi's own `bash` runs unchanged, over a custom
// `exec` (its `BashOperations`) that starts the command through the same
// detached wrapper background tasks use and feeds the log back through `onData`.
// Only an explicit `waitFor` match or the user’s shortcut promotes a foreground
// call: the same live process becomes a registered task, and `exec` ends as if
// the command had finished, so the delegate closes
// its own output and returns what it has. The call then answers with that output
// and the task id. Nothing in the delegate is left pending or leaked, the turn's
// abort signal stops reaching the process, and no more output flows to the call.
// Every running call is in `foregroundRuns()` with a `promote` handle: that is
// the one promotion path, for the shortcut and an explicit waitFor match.
import { StringDecoder } from "node:string_decoder";

import {
	type BashOperations,
	type BashToolDetails,
	createBashToolDefinition,
	type ExtensionContext,
	type ExtensionToolContext,
} from "@earendil-works/pi-coding-agent";

import { debug, debugError, taskFields } from "./debug.ts";
import { groupAlive, killGroup, type ProcessGroup } from "./kill.ts";
import { resolveShell } from "./launch.ts";
import { removeTemporary } from "./logs.ts";
import { type ForegroundSlice, foregroundSlice, markerNeedle } from "./logview.ts";
import { processPort } from "./port.ts";
import { adopt, forgetGroup, launchGroup, type Registry, superviseLeftovers, type Task } from "./registry.ts";
import { sanitize, streamSanitizer } from "./sanitize.ts";
import { makeTask, release, reserve } from "./task.ts";

/** Told whenever a command goes on as a task, so the model ends its turn instead of sleeping to wait. */
export function completionGuidance(ctx: ExtensionContext): string {
	if (ctx.mode === "print" || ctx.mode === "json")
		return "Collect the result with bash_wait in this run. The session may exit after the final response.";
	return "Continue independent work or end your turn for automatic completion. Use bash_wait for dependent work instead of sleeping or polling.";
}
/** How long before the hint below the editor teaches the shortcut. */
const HINT_MS = 2000;
/** The hint widget's key and text; cleared when the call ends or is promoted. */
const HINT_KEY = "pi-bg-bash-hint";
const HINT_TEXT = "(ctrl+shift+b to background)";
/** How often the log is read for new output and the marker. */
const LOG_POLL_MS = 50;
/** How long the log must stay idle after the exit marker before the call ends, so a late child's output is kept. */
const LATE_GRACE_MS = 100;
/** Pi's longest `timeout`, in milliseconds (`MAX_TIMEOUT_MS` in its bash tool). */
const MAX_TIMEOUT_MS = 2_147_483_647;

/** A foreground call in flight: what a trigger needs to see it and to promote it. */
export type ForegroundRun = {
	command: string;
	/** When the command started, in `Date.now()` terms. */
	startedAt: number;
	/** Turn the command into a background task and end the call. Does nothing once the call is over. `by` is only for the debug log. */
	promote(by?: "shortcut" | "waitFor"): void;
};

/** The foreground calls running now, not yet promoted or ended. Kept in the registry so a reloaded copy of this module sees them. */
export function foregroundRuns(registry: Registry): ReadonlySet<ForegroundRun> {
	return registry.foreground;
}

/** Pi's `resolveTimeoutMs`: the same bounds and the same error text. */
export function checkTimeout(timeout: number | undefined): void {
	if (timeout === undefined) return;
	if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("Invalid timeout: must be a finite number of seconds");
	if (timeout * 1000 > MAX_TIMEOUT_MS) throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_MS / 1000} seconds`);
}

/**
 * The bytes of `data` that cannot yet be told from the start of the exit marker: a
 * trailing partial `\n__PI_BG_EXIT__:<nonce>:<digits>`. A lone newline waits for the next
 * read while the command runs, but is output once no more is coming (`last`).
 */
function heldBack(data: Buffer, nonce: string, last: boolean): number {
	const needle = markerNeedle(nonce).toString("latin1");
	const from = data.lastIndexOf(0x0a);
	if (from < 0 || (last && from === data.length - 1)) return 0;
	const tail = data.toString("latin1", from);
	const incomplete =
		needle.startsWith(tail) || (tail.startsWith(needle) && /^\d{0,15}$/.test(tail.slice(needle.length)));
	return incomplete ? data.length - from : 0;
}

/** What a promotion leaves for the call's answer: the task and how long the command had run. */
type Run = {
	task: Task | undefined;
	elapsedMs: number;
	waitFor?: string;
	matched: boolean;
	exitBeforeTimeout?: number;
};

/** The `exec` of one foreground call. `run.task` is set when the command was promoted. */
function operations(registry: Registry, ctx: ExtensionContext, run: Run, originalCommand: string, shellPath?: string) {
	return {
		exec: async (command, cwd, { onData, signal, timeout, env }) => {
			if (signal?.aborted) throw new Error("aborted");
			const port = processPort();
			const reservation = reserve(registry);
			const { logPath, nonce } = reservation;
			let group: ProcessGroup;
			try {
				group = await launchGroup(registry, {
					command,
					cwd,
					logPath,
					nonce,
					shell: resolveShell(shellPath, env),
				});
			} catch (error) {
				debugError("foreground-launch", error, { command });
				release(registry, reservation);
				throw error;
			}
			const startedAt = Date.now();
			const task = makeTask(reservation, {
				command: originalCommand,
				cwd,
				group,
				startedAt,
				ownerSessionId: registry.sessionId,
				timeout,
			});
			let position = 0;
			// `waitFor` is matched on the stripped output as it arrives. `tail` is the last
			// `waitFor.length - 1` stripped characters, so a match can span two reads.
			const strip = streamSanitizer();
			const decoder = new StringDecoder("utf8");
			let tail = "";
			const scan = (chunk: Buffer) => {
				const { waitFor } = run;
				if (waitFor === undefined || run.matched) return;
				const text = tail + strip(decoder.write(chunk));
				if (text.includes(waitFor)) run.matched = true;
				else tail = text.slice(Math.max(0, text.length - (waitFor.length - 1)));
			};
			/** Drain one bounded piece of a fixed snapshot, preserving partial markers at the live edge. */
			const pump = (mode: "live" | "promote" | "exit", through?: number): ForegroundSlice | undefined => {
				let slice: ForegroundSlice;
				try {
					slice = foregroundSlice(task, position, through);
				} catch (error) {
					debugError("foreground-view", error, taskFields(task));
					return undefined;
				}
				const { data, marker, more } = slice;
				// A wrapper that exited between slices can have finished a
				// marker just beyond this snapshot. Reconcile before flushing LF.
				const final = !more && !(mode === "exit" && slice.newer);
				const keep = marker ? 0 : heldBack(data, nonce, mode !== "live" && final);
				const chunk = data.subarray(0, data.length - keep);
				if (chunk.length) {
					scan(chunk);
					onData(chunk);
					position += chunk.length;
				}
				// Promotion flushes a final LF. The background cursor can later
				// reconcile it if it turns out to start the marker.
				if (final && keep === 1 && run.waitFor?.endsWith("\n") && tail + strip("\n", true) === run.waitFor)
					run.matched = true;
				if (run.matched && final && keep === 1) {
					onData(data.subarray(-1));
					position++;
				}
				return slice;
			};
			const drainStopped = async (): Promise<void> => {
				let slice = pump("exit");
				while (slice?.more) {
					await new Promise<void>((resume) => setImmediate(resume));
					slice = pump("exit", slice.end);
				}
			};
			return new Promise((resolve, reject) => {
				let done = false;
				const handle: ForegroundRun = { command, startedAt, promote };
				let timer: ReturnType<typeof setTimeout> | undefined;
				let lateTimer: ReturnType<typeof setTimeout> | undefined;
				let hintTimer: ReturnType<typeof setTimeout> | undefined;
				let hintShown = false;
				let exitCode: number | null = null;
				let requested: "shortcut" | "waitFor" | undefined;
				let drain: ReturnType<typeof setImmediate> | undefined;
				const poll: ReturnType<typeof setInterval> = setInterval(() => check(), LOG_POLL_MS);
				/** Drop the hint now: cancel its timer and clear a shown widget, without letting a stale context's UI getters escape. */
				const clearHint = () => {
					clearTimeout(hintTimer);
					hintTimer = undefined;
					if (!hintShown) return;
					hintShown = false;
					try {
						if (ctx.hasUI) ctx.ui.setWidget(HINT_KEY, undefined);
					} catch (error) {
						debugError("hint-clear", error);
						// the context went stale (session replaced or reloaded); the widget is gone with it
					}
				};
				const finish = (settle: () => void) => {
					if (done) return;
					done = true;
					group.foregroundExit = undefined;
					clearInterval(poll);
					clearImmediate(drain);
					clearTimeout(timer);
					clearTimeout(lateTimer);
					clearHint();
					registry.foreground.delete(handle);
					signal?.removeEventListener("abort", onAbort);
					settle();
				};
				const cleanup = () => {
					if (!group.empty && !registry.ending) superviseLeftovers(registry, task);
					else {
						forgetGroup(registry, group);
						removeTemporary(logPath);
					}
					release(registry, reservation);
				};
				const ended = (settle: () => void) =>
					finish(() => {
						cleanup();
						settle();
					});
				function check(through?: number) {
					if (done || drain) return;
					try {
						// Liveness first: the wrapper writes the marker before it exits.
						const alive = !group.empty && !group.exited && port.pidAlive(group.pid);
						if (!alive && !groupAlive(group)) clearTimeout(timer);
						const before = position;
						const liveMode = requested ? "promote" : "live";
						const slice = pump(alive ? liveMode : "exit", through);
						if (slice?.marker) {
							exitCode = slice.marker.code;
							clearHint();
						}
						// Keep the poll interval from racing a scheduled continuation.
						// If the wrapper died since the snapshot, reconcile new bytes
						// before deciding it left no marker.
						if (slice?.more || (slice?.newer && !alive)) {
							clearTimeout(lateTimer);
							lateTimer = undefined;
							drain = setImmediate(() => {
								drain = undefined;
								check(slice.more ? slice.end : undefined);
							});
							return;
						}
						if (exitCode !== null) {
							if (group.empty) {
								ended(() => resolve({ exitCode }));
								return;
							}
							// The idle grace starts only once all the backlog is delivered.
							if (position > before || lateTimer === undefined) {
								clearTimeout(lateTimer);
								lateTimer = setTimeout(() => ended(() => resolve({ exitCode })), LATE_GRACE_MS);
							}
						} else if (!alive) {
							ended(() => resolve({ exitCode: null }));
						} else if (requested || run.matched) {
							detach(requested ?? "waitFor");
						}
					} catch (error) {
						ended(() => reject(error));
					}
				}
				/** Stop the command's group at once, as Pi's own bash does, then settle with `error`. */
				const stop = (error: Error) => {
					if (done) return;
					finish(() => {
						killGroup(group, "immediate").then(
							async () => {
								try {
									await drainStopped();
								} catch (error) {
									debugError("foreground-stop-pump", error, taskFields(task));
									// the log is gone: nothing more to show
								}
								cleanup();
								reject(error);
							},
							(killError) => {
								debugError("foreground-stop-kill", killError, taskFields(task));
								cleanup();
								reject(killError);
							},
						);
					});
				};
				function onAbort() {
					stop(new Error("aborted"));
				}
				/** The one promotion path: register the live process as a task and end `exec` so the delegate returns. */
				function promote(by: "shortcut" | "waitFor" = "shortcut") {
					if (done || exitCode !== null) return;
					requested = by;
					check(); // a command that just ended ends normally
				}
				function detach(by: "shortcut" | "waitFor") {
					if (done) return;
					debug("promote", { ...taskFields(task), by, elapsedMs: Date.now() - startedAt });
					finish(() => {
						// The call shows the output up to here; `bash_output` goes on after it.
						task.readPosition = position;
						task.readBeforeMarker = task.marker === undefined;
						run.elapsedMs = Date.now() - startedAt;
						run.task = adopt(registry, task);
						resolve({ exitCode: 0 });
					});
				}
				registry.foreground.add(handle);
				group.foregroundExit = check;
				if (timeout !== undefined)
					timer = setTimeout(() => {
						// An exit hint may be lost or arrive during a multi-slice drain.
						try {
							if (!groupAlive(group)) return check();
						} catch (error) {
							debugError("foreground-deadline", error, taskFields(task));
						}
						if (exitCode !== null) run.exitBeforeTimeout = exitCode;
						stop(new Error(`timeout:${timeout}`));
					}, timeout * 1000);
				if (process.env.PI_BG_BASH_HINT !== "0" && ctx.hasUI)
					hintTimer = setTimeout(() => {
						try {
							if (!ctx.hasUI) return;
							hintShown = true;
							ctx.ui.setWidget(HINT_KEY, [HINT_TEXT], { placement: "belowEditor" });
						} catch (error) {
							debugError("hint-show", error);
							// the context went stale before the hint fired; no widget, and the run still ends
						}
					}, HINT_MS);
				// An abort that came while the process was being spawned is still an abort.
				if (signal?.aborted) onAbort();
				else {
					signal?.addEventListener("abort", onAbort, { once: true });
					if (group.exited) check();
				}
			});
		},
	} satisfies BashOperations;
}

/** Pi's "Full output: <temp file>" footer names a file that stops growing at promotion; point at the task's log instead, noting that gzip renames it on completion. */
function retarget(text: string, details: BashToolDetails | undefined, task: Task): string {
	const file = details?.fullOutputPath;
	const failure = details?.fullOutputError;
	if (file === undefined && failure === undefined) return text;
	if (file !== undefined) removeTemporary(file);
	const footer = sanitize(file === undefined ? `Could not save the full output: ${failure}]` : `Full output: ${file}]`);
	if (!text.endsWith(footer)) return text;
	return (
		text.slice(0, -footer.length) +
		`Full output so far: ${task.logPath}; it is gzipped to ${task.logPath}.gz once the task ends. bash_output ${task.id} continues after this.]`
	);
}

/** The text a promoted call answers with. */
function promotedText(task: Task, run: Run, output: string, ctx: ExtensionContext): string {
	const seconds = Math.round(run.elapsedMs / 100) / 10;
	// Told no reason for the move, the model tends to rerun the command or sleep again.
	const head = run.matched
		? `"${run.waitFor}" appeared after ${seconds} s; the command keeps running as background task ${task.id}. `
		: `The user pressed ctrl+shift+b after ${seconds} s: this command was deliberately moved to the background as task ${task.id}, so you are not blocked on it. Do not run it again or start a sleep in its place. `;
	return (
		head +
		completionGuidance(ctx) +
		(run.waitFor !== undefined && !run.matched ? ` "${run.waitFor}" never appeared in the output.` : "") +
		"\n\n" +
		`Output so far:\n${output === "(no output)" ? "" : output}`
	);
}

/** Run foreground bash until exit/timeout/abort, unless waitFor or the user deliberately promotes it. */
export async function runForeground(
	registry: Registry,
	toolCallId: string,
	params: { command: string; timeout?: number; waitFor?: string },
	signal: AbortSignal | undefined,
	onUpdate: Parameters<ReturnType<typeof createBashToolDefinition>["execute"]>[3],
	ctx: ExtensionToolContext,
) {
	const { waitFor, ...piParams } = params;
	if (waitFor === "") throw new Error("waitFor must not be empty.");
	const run: Run = { task: undefined, elapsedMs: 0, waitFor, matched: false };
	const neverAppeared = `"${waitFor}" never appeared in the output.`;
	const settings = registry.pi?.getSettings();
	const delegate = createBashToolDefinition(ctx.cwd, {
		operations: operations(registry, ctx, run, params.command, settings?.shellPath),
		shellPath: settings?.shellPath,
		commandPrefix: settings?.shellCommandPrefix,
	});
	let result: Awaited<ReturnType<typeof delegate.execute>>;
	try {
		result = await delegate.execute(toolCallId, piParams, signal, onUpdate, ctx);
	} catch (error) {
		// Pi's bash throws its output with the status (aborted, timed out, no exit code).
		if (error instanceof Error) {
			error.message = sanitize(error.message);
			if (run.exitBeforeTimeout !== undefined)
				error.message += `. The shell exited with code ${run.exitBeforeTimeout}, but its process group was still running at the deadline.`;
			if (waitFor !== undefined && !run.matched) error.message += `\n\n${neverAppeared}`;
		}
		throw error;
	}
	// Pi's bash hands the agent the output as the command wrote it; strip it as Pi does
	// for the user's `!` commands. Its own temp file and the task's log stay raw.
	result = {
		...result,
		content: result.content.map((part) => (part.type === "text" ? { ...part, text: sanitize(part.text) } : part)),
	};
	// The full output programmatic callers (codemode scripts) receive.
	const structured = (result as { structuredContent?: { output?: unknown } }).structuredContent;
	if (typeof structured?.output === "string")
		result = { ...result, structuredContent: { ...structured, output: sanitize(structured.output) } } as typeof result;
	if (run.task === undefined) {
		if (waitFor === undefined || run.matched) return result;
		const last = result.content.findLastIndex((part) => part.type === "text");
		const content = result.content.map((part, i) =>
			i === last && part.type === "text" ? { ...part, text: `${part.text}\n\n${neverAppeared}` } : part,
		);
		return { ...result, content };
	}
	run.task.toolCallId = toolCallId;
	const output = retarget(result.content[0]?.type === "text" ? result.content[0].text : "", result.details, run.task);
	const content = [{ type: "text" as const, text: promotedText(run.task, run, output, ctx) }];
	const sanitized = (result as { structuredContent?: Record<string, unknown> }).structuredContent;
	if (sanitized === undefined) throw new Error(`Pi returned no structured output for promoted task ${run.task.id}.`);
	// Pi's exit code is the 0 `exec` resolved with at promotion, not the command's: drop it.
	const { exit_code: _, full_output_error: _tempError, ...rest } = sanitized;
	return {
		content,
		details: undefined,
		structuredContent: {
			...rest,
			...(rest.truncated ? { full_output_path: run.task.logPath } : {}),
			wall_time_seconds: Math.round(run.elapsedMs / 100) / 10,
			task_id: run.task.id,
		},
	};
}
