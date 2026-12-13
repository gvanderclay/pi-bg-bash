// The completion message: what the agent hears when a task ends.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { debugError } from "./debug.ts";
import { openView } from "./logview.ts";
import type { KillReason, Task, TaskState } from "./registry.ts";
import { sanitize } from "./sanitize.ts";
import { watchGaps } from "./watch.ts";

export const MESSAGE_TYPE = "pi-bg-bash";
/** How many lines of the log's end the message carries. */
const TAIL_LINES = 20;
/** The byte cap on that tail. */
const TAIL_BYTES = 4096;
/** How much of the log's end is read to find those lines. */
const READ_WINDOW = 64 * 1024;

/** `1.2s`, or `2m 5s` from a minute on. */
export function formatRuntime(ms: number): string {
	const seconds = ms / 1000;
	if (seconds < 60) return `${seconds.toFixed(1)}s`;
	return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
}

/** Drop leading continuation bytes so the buffer does not start inside a multi-byte character. */
function fromCharacterBoundary(buffer: Buffer): Buffer {
	let start = 0;
	while (start < buffer.length && start < 3 && (buffer[start] & 0xc0) === 0x80) start++;
	return buffer.subarray(start);
}

/** The last lines of the log, marker removed, stripped for the agent (the log stays raw), capped in lines and bytes, and whether the cap cut anything. Never moves the read position. `maxBytes` must stay below the 64 KiB read window. */
export function logTail(task: Task, maxLines = TAIL_LINES, maxBytes = TAIL_BYTES): { text: string; cut: boolean } {
	let buffer: Buffer;
	let size: number;
	try {
		const view = openView(task);
		try {
			size = view.size;
			buffer = view.read(Math.max(0, size - READ_WINDOW), size);
		} finally {
			view.close();
		}
	} catch (error) {
		debugError("log-tail", error, { task: task.id, log: task.logPath });
		return { text: "(log unavailable)", cut: false };
	}
	// At offset zero a leading continuation byte is invalid input, not a cut character.
	if (size > READ_WINDOW) buffer = fromCharacterBoundary(buffer);
	const lines = sanitize(buffer.toString("utf8")).replace(/\n$/, "").split("\n");
	const tail = lines.slice(-maxLines).join("\n");
	const bytes = Buffer.from(tail, "utf8");
	const cut = size > READ_WINDOW || lines.length > maxLines || bytes.length > maxBytes;
	if (bytes.length <= maxBytes) return { text: tail, cut };
	return { text: fromCharacterBoundary(bytes.subarray(bytes.length - maxBytes)).toString("utf8"), cut };
}

/**
 * The one wording of a task's state, for `bash_tasks`, `/bg`, `bash_output` and the
 * completion message: `running`, `exited (code 0)`, `killed (timed out)`, `exit unknown`.
 * `markerCode` is a marker the caller has read that the registry has not yet settled.
 */
export function stateText(task: Task, markerCode?: number): string {
	const data = stateData(task, markerCode);
	if (data.state === "killed") return `killed (${data.reason})`;
	if (data.state === "exited") return `exited (code ${data.exit_code})`;
	if (data.state === "running") return data.state;
	return "exit unknown";
}

export type StateData = { state: TaskState; exit_code?: number; reason?: KillReason };
export type TaskData = StateData & {
	task_id: string;
	command: string;
	started_at_ms: number;
	ended_at_ms?: number;
	runtime_ms: number;
};

/** A marker can settle a running task for this read, but cannot override a recorded outcome. */
export function stateData(task: Task, markerCode?: number): StateData {
	if (task.state === "killed") return { state: "killed", reason: task.reason };
	if (task.state === "exited") return { state: "exited", exit_code: task.exitCode };
	if (task.state === "running" && !task.killing && markerCode !== undefined)
		return { state: "exited", exit_code: markerCode };
	return { state: task.state };
}

/** Running time freezes when the task ends. */
function runtimeMs(task: Task): number {
	return (task.endedAt ?? Date.now()) - task.startedAt;
}

/** One task for `bash_tasks` and `bash_kill`, the data `taskLine` prints, with the full command. */
export function taskData(task: Task): TaskData {
	return {
		task_id: task.id,
		command: task.command,
		...stateData(task),
		started_at_ms: task.startedAt,
		...(task.endedAt === undefined ? {} : { ended_at_ms: task.endedAt }),
		runtime_ms: runtimeMs(task),
	};
}

export function runtimeText(task: Task): string {
	return formatRuntime(runtimeMs(task));
}

/** One line per task for `bash_tasks` and `/bg`: `id | state | runtime | command`, the command on one line. */
export function taskLine(task: Task): string {
	return `${statusLine(task)} | ${oneLine(task.command)}`;
}

/** `id | state | runtime`: `taskLine` without the command. */
export function statusLine(task: Task): string {
	return `${task.id} | ${stateText(task)} | ${runtimeText(task)}`;
}

/** A command with its newlines shown as ⏎. */
export function joinLines(command: string): string {
	return command.replace(/\s*\n\s*/g, " ⏎ ");
}

/** A command on one line (newlines shown as ⏎), cut to 200 characters. */
export function oneLine(command: string): string {
	const line = joinLines(command);
	// Unicode mode counts code points. Only append an ellipsis if there is a 201st.
	const prefix = /^(.{200})./su.exec(line);
	return prefix === null ? line : `${prefix[1]}…`;
}

/** The completion text: id, command, state, runtime and the output's last lines. */
export function completionText(task: Task): string {
	const { text: tail, cut } = logTail(task);
	const label = cut
		? `Last output, cut to the last ${TAIL_LINES} lines or ${TAIL_BYTES / 1024} KiB; \`bash_output ${task.id}\` reads it all:`
		: "Last output:";
	return [
		`Background task ${task.id} finished: ${stateText(task)}, ran ${runtimeText(task)}.`,
		`Command: ${oneLine(task.command)}`,
		tail === "" ? "(no output)" : `${label}\n${tail}`,
		...(task.watch === undefined
			? []
			: [
					`Watch: ${task.watch.undelivered} event lines after seq ${task.watch.lastSentSeq} were not delivered; ${watchGaps(task.watch)}.${task.watch.finalReadFailed ? " Final scan unavailable." : ""} bash_output reads the log.`,
				]),
	].join("\n");
}

/** Send the completion as a steering message, which a busy agent gets when its current turn ends, and which starts a turn when the agent is idle. */
export function sendCompletion(pi: ExtensionAPI, task: Task): void {
	if (task.holdId !== undefined) task.completion ??= { content: completionText(task), sent: false };
	pi.sendMessage(
		{
			customType: MESSAGE_TYPE,
			content: task.completion?.content ?? completionText(task),
			display: true,
			details: { id: task.id, exitCode: task.exitCode, state: task.state, token: task.terminalToken },
		},
		{ deliverAs: "steer", triggerTurn: true },
	);
	if (task.completion !== undefined) task.completion.sent = true;
}
