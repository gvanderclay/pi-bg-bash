// The log reader behind `bash_output`: pages forward from a task's read
// position, never returns the exit marker (the log is read through `logview`,
// which cuts it out wherever it sits), and moves the position only past what it
// returned. A running task's half-written last line is withheld until
// its newline arrives.
import { isUtf8 } from "node:buffer";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateTail } from "@earendil-works/pi-coding-agent";

import { openView, type View } from "./logview.ts";
import { type StateData, stateData, stateText } from "./notify.ts";
import type { Task } from "./registry.ts";
import { sanitize } from "./sanitize.ts";

const NEWLINE = 0x0a;

export type OutputOptions = { latest?: boolean; filter?: string };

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

/** Keep the lines of `text` that match `filter`; reports how many were kept of how many. */
function applyFilter(text: string, filter: RegExp | undefined): { text: string; note?: string } {
	if (filter === undefined || text === "") return { text };
	const all = text.split("\n");
	const kept = all.filter((line) => filter.test(line));
	return { text: kept.join("\n"), note: `[filter: ${kept.length} of ${all.length} lines matched]` };
}

/**
 * One `bash_output` call: the text for the model and the same read as data, with
 * `task.readPosition` already advanced. `truncated` means the page left unread output
 * behind (more remains, or `latest` skipped some); `unread_bytes` counts raw log bytes.
 */
export function readOutput(
	task: Task,
	options: OutputOptions,
): { text: string; data: StateData & { task_id: string; output: string; truncated: boolean; unread_bytes: number } } {
	let filter: RegExp | undefined;
	try {
		filter = options.filter === undefined ? undefined : new RegExp(options.filter);
	} catch {
		throw new Error(`filter is not a valid regular expression: ${options.filter}`);
	}
	const view = openView(task);
	let body = "";
	let note: string | undefined;
	let unread = 0;
	const code = view.marker?.code;
	try {
		const end = view.size;
		const finished = view.marker !== undefined || task.state !== "running";
		// A previous read may have consumed the LF starting a then-incomplete marker.
		// Reconcile once, without rewinding later reads of a child's output.
		const limit = task.readBeforeMarker ? (view.markerOffset ?? end) : end;
		const position = Math.min(task.readPosition, limit);
		const page = options.latest ? newest(view, position, end, finished) : oldest(view, position, end, finished);
		// Positions count raw log bytes; the agent reads, and `filter` matches, the stripped text.
		body = sanitize(page.text);
		note = page.note;
		task.readPosition = page.next;
		task.readBeforeMarker = view.marker === undefined;
		unread = end - page.next;
	} finally {
		view.close();
	}
	const filtered = applyFilter(body, filter);
	const parts = [`Task ${task.id}: ${stateText(task, code)}.`];
	parts.push(filtered.text === "" ? (filtered.note ? "(no lines matched)" : "(no new output)") : filtered.text);
	for (const extra of [filtered.note, note]) if (extra) parts.push(extra);
	return {
		text: parts.join("\n"),
		data: {
			task_id: task.id,
			...stateData(task, code),
			output: filtered.text,
			truncated: note !== undefined,
			unread_bytes: unread,
		},
	};
}

type Page = { text: string; next: number; note?: string };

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
		text: taken.text,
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
		else if (complete === 0) return { text: "", next: position };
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
		text: content,
		next: start + buffer.length,
		note: skipped > 0 ? `[Skipped ${skipped} bytes of earlier unread output.]` : undefined,
	};
}
