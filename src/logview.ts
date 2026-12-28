// The log as the agent sees it: the file without the exit marker. The marker
// carries a per-task nonce, so output that merely looks like one is never
// mistaken for it, and it is found wherever it sits: a grandchild that outlives
// the command keeps writing after it. Offsets in this view ("virtual" offsets)
// skip the marker's bytes, so read positions stay valid whether or not the
// marker has appeared yet.
import { closeSync, fstatSync, openSync, readSync } from "node:fs";

import { readGzip } from "./gzip.ts";
import type { Task } from "./registry.ts";

/** Where the marker sits in the file, and the exit code it carries. */
export type Marker = { start: number; end: number; code: number };

const CHUNK = 64 * 1024;
/** Longest marker after its needle: digits and the newline. */
const TAIL = 16;

/** The prefix every marker line starts with, including the separating newline. */
export function markerNeedle(nonce: string): Buffer {
	return Buffer.from(`\n__PI_BG_EXIT__:${nonce}:`);
}

/** Find the task's marker in the log, scanning only what earlier calls had not. Throws when the log cannot be read. */
export function locateMarker(task: Task, onMore?: (size: number) => void, through = Infinity): Marker | undefined {
	if (task.marker !== undefined) return task.marker;
	// A gzipped log cannot be scanned as a plain one. The state is deliberately not
	// consulted: a settled task may still gain an exit marker written during the
	// kill's grace period, and that marker must be cut out of the view too.
	if (task.logPath.endsWith(".gz")) return undefined;
	const fd = openSync(task.logPath, "r");
	try {
		const size = Math.min(fstatSync(fd).size, through);
		const end = onMore ? Math.min(size, task.scanFrom + CHUNK + markerNeedle(task.nonce).length + TAIL) : size;
		const marker = scanMarker(task, fd, end);
		if (!marker && end < size) onMore?.(size);
		return marker;
	} finally {
		closeSync(fd);
	}
}

/** Use the same file and size for marker discovery and the view containing it. */
function scanMarker(task: Task, fd: number, size: number): Marker | undefined {
	const needle = markerNeedle(task.nonce);
	const overlap = needle.length + TAIL;
	let pos = task.scanFrom;
	while (pos < size) {
		const length = Math.min(CHUNK + overlap, size - pos);
		const buffer = readRange(fd, pos, pos + length);
		const index = buffer.indexOf(needle);
		if (index >= 0) {
			const rest = /^(\d+)\n/.exec(buffer.toString("latin1", index + needle.length, index + needle.length + TAIL));
			if (rest !== null) {
				const start = pos + index;
				task.marker = { start, end: start + needle.length + rest[0].length, code: Number(rest[1]) };
				return task.marker;
			}
			if (pos + length >= size) {
				task.scanFrom = pos + index; // written but not finished: look again from here
				return undefined;
			}
			// The window ends inside the marker: the next window starts before it and holds all of it.
		}
		if (pos + CHUNK >= size) break;
		pos += CHUNK;
	}
	task.scanFrom = Math.max(task.scanFrom, size - overlap, 0);
	return undefined;
}

/** Deliver at most this many log bytes before yielding to the event loop. */
export const FOREGROUND_BYTES = 128 * 1024;

export type ForegroundSlice = {
	data: Buffer;
	marker?: Marker;
	/** Physical snapshot boundary, fixed across successive chunks of a burst. */
	end: number;
	more: boolean;
	newer: boolean;
};

/** A live foreground log is plain. Scan only to the next chunk boundary
 * plus one marker of lookahead. In particular, discovering whether a
 * command exited must not read the entire backlog before the first yield. */
export function foregroundSlice(task: Task, position: number, through = Number.POSITIVE_INFINITY): ForegroundSlice {
	const fd = openSync(task.logPath, "r");
	try {
		const size = fstatSync(fd).size;
		const end = Math.min(size, through);
		const next = position + FOREGROUND_BYTES;
		if (!task.marker) {
			const scanEnd = Math.min(end, next + markerNeedle(task.nonce).length + TAIL);
			scanMarker(task, fd, scanEnd);
		}
		const view = viewFor(
			task,
			end,
			(a, b) => readRange(fd, a, b),
			() => {},
		);
		return {
			data: view.read(position, Math.min(view.size, next)),
			marker: view.marker,
			end,
			more: view.size > next,
			newer: size > end,
		};
	} finally {
		closeSync(fd);
	}
}

/** An open log with the marker cut out. */
export type View = {
	/** Size of the log without the marker. */
	size: number;
	marker: Marker | undefined;
	/** Exit marker position in the view, accounting for an earlier limit marker. */
	markerOffset: number | undefined;
	/** Whether a marker was removed at this virtual offset. */
	cutAt(offset: number): boolean;
	/** Bytes `[start, end)` of the view. */
	read(start: number, end: number): Buffer;
	close(): void;
};

export function openView(task: Task, scanThrough = Infinity): View {
	const index = task.gzipIndex;
	if (index === undefined && task.logPath.endsWith(".gz")) throw new Error("Compressed task log has no index");
	const fd = openSync(task.logPath, "r");
	try {
		const size = fstatSync(fd).size;
		const read = (start: number, end: number) => readRange(fd, start, end);
		const close = () => closeSync(fd);
		if (index === undefined) {
			if (task.marker === undefined)
				scanMarker(task, fd, Math.min(size, scanThrough + markerNeedle(task.nonce).length + TAIL));
			return viewFor(task, size, read, close);
		}
		if (size !== index.offsets.at(-1)) throw new Error("Compressed task log changed size");
		return viewFor(task, index.size, (start, end) => readGzip(index, read, start, end), close);
	} catch (error) {
		closeSync(fd);
		throw error;
	}
}

/** A short read must never turn into zero padding in a page or compressed member. */
function readRange(fd: number, start: number, end: number): Buffer {
	const bytes = Buffer.alloc(end - start);
	let used = 0;
	while (used < bytes.length) {
		const count = readSync(fd, bytes, used, bytes.length - used, start + used);
		if (count === 0) throw new Error("Unexpected end of task log");
		used += count;
	}
	return bytes;
}

/** A region of the physical log the view removes. */
type Region = { start: number; end: number };

/** The regions the view cuts out, in file order: the exit marker and the log-limit marker. Both can be present. */
function cutRegions(task: Task): Region[] {
	const regions: Region[] = [];
	if (task.marker !== undefined) regions.push(task.marker);
	if (task.limitMarker !== undefined) regions.push(task.limitMarker);
	return regions.sort((a, b) => a.start - b.start);
}

/**
 * A view over kept segments of the physical log. Offsets the reader sees skip
 * every cut region, so read positions stay valid whether or not a marker has
 * appeared yet; two markers (a command that exited during the limit kill) are
 * both cut.
 */
function viewFor(
	task: Task,
	physicalSize: number,
	read: (start: number, end: number) => Buffer,
	close: () => void,
): View {
	const segments: { virtual: number; physical: number; length: number }[] = [];
	let limitOffset: number | undefined;
	let markerOffset: number | undefined;
	let physical = 0;
	let virtual = 0;
	for (const cut of cutRegions(task)) {
		if (cut.start > physical) {
			const length = cut.start - physical;
			segments.push({ virtual, physical, length });
			virtual += length;
		}
		if (cut === task.marker) markerOffset = virtual;
		else limitOffset = virtual;
		physical = Math.max(physical, cut.end);
	}
	if (physicalSize > physical) segments.push({ virtual, physical, length: physicalSize - physical });
	return {
		size: virtual + Math.max(physicalSize - physical, 0),
		marker: task.marker,
		markerOffset,
		cutAt: (offset) => offset === markerOffset || offset === limitOffset,
		read(start, end) {
			const parts: Buffer[] = [];
			for (const segment of segments) {
				const from = Math.max(start, segment.virtual);
				const to = Math.min(end, segment.virtual + segment.length);
				if (to > from)
					parts.push(read(segment.physical + (from - segment.virtual), segment.physical + (to - segment.virtual)));
			}
			return parts.length === 1 ? parts[0] : Buffer.concat(parts);
		},
		close,
	};
}
