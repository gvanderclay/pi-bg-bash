// The log reader behind `bash_output`: pages forward from a task's read
// position, never returns the exit marker (the log is read through `logview`,
// which cuts it out wherever it sits), and moves the position only past what it
// returned. A running task's half-written last line is withheld until
// its newline arrives.
import { isUtf8 } from "node:buffer";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } from "@earendil-works/pi-coding-agent";

import { type Filtered, filterLines } from "./filter.ts";
import { openView, type View } from "./logview.ts";
import { type StateData, stateData, stateText } from "./notify.ts";
import type { Task } from "./registry.ts";
import { sanitize } from "./sanitize.ts";

const NEWLINE = 0x0a;

type ReadOptions = { latest?: boolean; offset?: number };
export type OutputOptions = ReadOptions & { filter?: string };

/**
 * The raw byte offset of a cut between decoded characters. Invalid bytes
 * can each become a three-byte replacement character. In that case find the
 * longest raw prefix of the requested UTF-16 length. Extending a prefix never
 * reduces that length, even as an incomplete character becomes a complete one.
 */
function rawOffset(bytes: Buffer, text: string, units: number): number {
	if (units === 0) return 0;
	if (isUtf8(bytes)) return Buffer.byteLength(text.slice(0, units));
	let low = units;
	let high = bytes.length;
	while (low < high) {
		const mid = Math.ceil((low + high) / 2);
		if (bytes.toString("utf8", 0, mid).length <= units) low = mid;
		else high = mid - 1;
	}
	return low;
}

/** Withhold only a possible unfinished UTF-8 character on a live stream. */
function wholeCharacters(bytes: Buffer): Buffer {
	const tail = bytes.subarray(-3);
	const complete = new TextDecoder("utf-8", { ignoreBOM: true }).decode(tail, { stream: true });
	const length = rawOffset(tail, tail.toString("utf8"), complete.length);
	return bytes.subarray(0, bytes.length - tail.length + length);
}

type Snapshot = {
	body: string;
	note?: string;
	next: number;
	unread: number;
	beforeMarker: boolean;
	status: string;
	state: StateData;
};
type Output = {
	text: string;
	data: StateData & { task_id: string; output: string; truncated: boolean; unread_bytes: number; next_offset: number };
};

function missingLogSnapshot(task: Task, offset: number | undefined): Snapshot {
	return {
		body: "(log unavailable)",
		next: offset ?? task.readPosition,
		unread: 0,
		beforeMarker: task.marker === undefined,
		status: stateText(task),
		state: stateData(task),
	};
}

function snapshot(task: Task, { latest, offset }: ReadOptions): Snapshot {
	if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0))
		throw new Error("offset must be a nonnegative safe integer in bytes.");
	let view: View;
	try {
		view = openView(task);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return missingLogSnapshot(task, offset);
		throw error;
	}
	try {
		const end = view.size;
		const finished = view.marker !== undefined || task.state !== "running";
		// Only the shared cursor carries history across a split exit marker.
		// An explicit offset always addresses the current marker-free snapshot.
		const limit = task.readBeforeMarker ? (view.markerOffset ?? end) : end;
		const position = offset === undefined ? Math.min(task.readPosition, limit) : Math.min(offset, end);
		const page = selectPage(view, position, end, finished, latest);
		return {
			body: page.text,
			note: page.note,
			next: page.next,
			unread: end - page.next,
			beforeMarker: view.marker === undefined,
			status: stateText(task, view.marker?.code),
			state: stateData(task, view.marker?.code),
		};
	} finally {
		view.close();
	}
}

/** Nothing advances until selection, sanitization and any filtering succeeded. */
function complete(task: Task, page: Snapshot, positional: boolean, filtered: Filtered = { text: page.body }): Output {
	const parts = [`Task ${task.id}: ${page.status}.`];
	parts.push(filtered.text === "" ? (filtered.note ? "(no lines matched)" : "(no new output)") : filtered.text);
	if (filtered.note) parts.push(filtered.note);
	if (page.note) parts.push(page.note);
	if (positional)
		parts.push(`[Next offset: ${page.next} bytes. Pass it as offset to continue. Shared cursor unchanged.]`);
	else {
		task.readPosition = page.next;
		task.readBeforeMarker = page.beforeMarker;
	}
	return {
		text: parts.join("\n"),
		data: {
			task_id: task.id,
			...page.state,
			output: filtered.text,
			truncated: page.note !== undefined,
			unread_bytes: page.unread,
			next_offset: page.next,
		},
	};
}

/** Synchronous unfiltered reads for internal callers. */
export function readOutput(task: Task, options: ReadOptions): Output {
	return complete(task, snapshot(task, options), options.offset !== undefined);
}

async function performRead(task: Task, options: OutputOptions, signal?: AbortSignal): Promise<Output> {
	signal?.throwIfAborted();
	if (options.filter === undefined) return readOutput(task, options);
	const page = snapshot(task, options);
	const filtered = await filterLines(page.body, options.filter, signal);
	signal?.throwIfAborted();
	return complete(task, page, options.offset !== undefined, filtered);
}

/** Only calls advancing the same cursor need to queue behind a pending filter.
 * An explicit offset can be read immediately, even while that filter runs. */
export async function readToolOutput(task: Task, options: OutputOptions, signal?: AbortSignal): Promise<Output> {
	signal?.throwIfAborted();
	if (options.offset !== undefined || (!task.cursorQueue && options.filter === undefined))
		return performRead(task, options, signal);
	const previous = task.cursorQueue;
	// Allow cancellation while queued, without letting the next read skip
	// over any still-active predecessor. run() rechecks before selecting.
	const result = Promise.withResolvers<Output>();
	const abort = (): void => result.reject(signal?.reason);
	const run = async (): Promise<void> => {
		signal?.removeEventListener("abort", abort);
		try {
			result.resolve(await performRead(task, options, signal));
		} catch (error) {
			result.reject(error);
		} finally {
			if (task.cursorQueue === pending) task.cursorQueue = undefined;
		}
	};
	if (previous) signal?.addEventListener("abort", abort, { once: true });
	const pending = previous ? previous.then(run) : run();
	task.cursorQueue = pending;
	return result.promise;
}

type Page = { start: number; text: string; next: number; lf: boolean; note?: string };
export type LogPage = Page & { size: number };

/** Both the tool and /bg select a bounded page in marker-free byte coordinates. */
function selectPage(view: View, position: number, end: number, finished: boolean, latest = false): Page {
	const page = latest ? newest(view, position, end, finished) : oldest(view, position, end, finished);
	return { ...page, text: sanitize(page.text) };
}

/** A viewer can also see a partial last line. With no offset, page backwards
 * from the exclusive upper bound. A forward page starts exactly at offset. */
export function logPage(task: Task, offset?: number, before?: number): LogPage {
	const view = openView(task);
	try {
		const end = Math.min(view.size, before ?? view.size);
		const start = Math.min(offset ?? 0, end);
		return { ...selectPage(view, start, end, true, offset === undefined), size: view.size };
	} finally {
		view.close();
	}
}

/**
 * Whole lines from the start of `buffer`, at most `DEFAULT_MAX_LINES` of them and
 * `DEFAULT_MAX_BYTES` once decoded. `used` counts raw bytes: a byte that is not
 * valid UTF-8 decodes to three, so the text's length says nothing about how far
 * the read position may advance. A first line over the cap is cut at a character.
 */
function takeLines(buffer: Buffer): { text: string; used: number } {
	let used = 0;
	let lines = 0;
	let decoded = 0;
	const valid = isUtf8(buffer);
	while (used < buffer.length && lines < DEFAULT_MAX_LINES) {
		const newline = buffer.indexOf(NEWLINE, used);
		const lineEnd = newline < 0 ? buffer.length : newline + 1;
		const size = valid ? lineEnd - used : Buffer.byteLength(buffer.toString("utf8", used, lineEnd));
		if (decoded + size > DEFAULT_MAX_BYTES) {
			if (lines === 0) used = fitPrefix(buffer.subarray(0, lineEnd));
			break;
		}
		decoded += size;
		used = lineEnd;
		lines++;
	}
	const text = buffer.toString("utf8", 0, used);
	return { text: text.endsWith("\n") ? text.slice(0, -1) : text, used };
}

/** The longest whole-character prefix of `line` that decodes to at most `DEFAULT_MAX_BYTES`. */
function fitPrefix(line: Buffer): number {
	const text = line.toString("utf8");
	const encoded = Buffer.from(text);
	let end = DEFAULT_MAX_BYTES;
	while ((encoded[end] & 0xc0) === 0x80) end--;
	return rawOffset(line, text, encoded.toString("utf8", 0, end).length);
}

/** The oldest unread output: whole lines from `position`, capped by Pi's limits. */
function oldest(view: View, position: number, end: number, finished: boolean): Page {
	const windowEnd = Math.min(end, position + DEFAULT_MAX_BYTES + 1);
	const windowCut = windowEnd < end;
	let buffer = view.read(position, windowEnd);
	if (!(finished && !windowCut)) {
		// Only complete lines, unless a single line is longer than the cap.
		const lastNewline = buffer.lastIndexOf(NEWLINE);
		if (lastNewline >= 0) buffer = buffer.subarray(0, lastNewline + 1);
		else if (windowCut) buffer = wholeCharacters(buffer.subarray(0, DEFAULT_MAX_BYTES));
		else buffer = buffer.subarray(0, 0);
	}
	const taken = takeLines(buffer);
	const next = position + taken.used;
	const more = taken.used < buffer.length || windowCut;
	return {
		start: position,
		text: taken.text,
		lf: taken.used > 0 && buffer[taken.used - 1] === NEWLINE,
		next,
		note: more ? `[More remaining: ${end - next} bytes unread. Call bash_output again to continue.]` : undefined,
	};
}

/** Include the optional final LF and enough lookbehind for a four-byte character. */
const TAIL_WINDOW: number = DEFAULT_MAX_BYTES + 1 + 3;

/** Find the newest complete lines. A single oversized line still makes progress. */
function newest(view: View, position: number, end: number, finished: boolean): Page {
	let start = Math.max(position, end - TAIL_WINDOW);
	let buffer = view.read(start, end);
	if (!finished) {
		const complete = buffer.lastIndexOf(NEWLINE) + 1;
		if (buffer.length - complete > DEFAULT_MAX_BYTES + 1) buffer = wholeCharacters(buffer);
		else if (complete === 0) return { start: position, text: "", next: position, lf: false };
		else if (complete < buffer.length) {
			// A partial line can push complete lines out of the first window.
			const next = start + complete;
			if (start === position) buffer = buffer.subarray(0, complete);
			else {
				start = Math.max(position, next - TAIL_WINDOW);
				buffer = view.read(start, next);
			}
		}
	}
	const text = buffer.toString("utf8");
	const capped = truncateTail(text, { maxLines: DEFAULT_MAX_LINES, maxBytes: DEFAULT_MAX_BYTES });
	// Pi removes the final LF when it truncates. Drop exactly one LF in either case.
	const length = text.length - Number(text.endsWith("\n"));
	const content = capped.truncated ? capped.content : text.slice(0, length);
	const skipped = start - position + rawOffset(buffer, text, length - content.length);
	return {
		start: position + skipped,
		text: content,
		lf: buffer.at(-1) === NEWLINE,
		next: start + buffer.length,
		note: skipped > 0 ? `[Skipped ${skipped} bytes of earlier unread output.]` : undefined,
	};
}
